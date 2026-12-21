import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import {
  resetMailerTransporter,
  setMailerTransporterOverride,
} from '../src/config/mailer.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/constants/rbac.js';
import { RefreshToken, RolePermission, User } from '../src/models/index.js';
import { bootstrapInitialAdmin } from '../src/services/adminBootstrap.service.js';
import { hashToken, hashPassword } from '../src/utils/jwt.js';

const app = createApp();
let mongoServer;
let admin;
let sales;
const ADMIN_PW = 'AdminPass#2026!';
const SALES_PW = 'SalesPass#2026!';
const CSRF = { 'X-Requested-With': 'SosapientCRM' };
let sentMail = [];
let mailerShouldFail = false;
let currentSalesPw = SALES_PW;

async function storedHash(userId) {
  const doc = await User.findById(userId).select('+password_hash').lean();
  return doc.password_hash;
}

function refreshCookieFrom(res) {
  const cookies = res.headers['set-cookie'] || [];
  const found = cookies.find((c) => c.startsWith('Sosapient_refresh='));
  assert.ok(found, 'login/refresh response must set Sosapient_refresh cookie');
  return found.split(';')[0];
}

async function login(email, password) {
  return request(app).post('/api/v1/auth/login').send({ email, password });
}

describe('Authentication lifecycle (refresh persistence, password stability, reset)', () => {
  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await User.syncIndexes();
    await RefreshToken.syncIndexes();
    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.findOneAndUpdate({ role }, { role, permissions }, { upsert: true });
    }
    setMailerTransporterOverride({
      sendMail: async (payload) => {
        if (mailerShouldFail) throw new Error('Simulated SMTP failure');
        sentMail.push(payload);
        return { messageId: `test-${sentMail.length}` };
      },
    });

    admin = await User.create({
      first_name: 'Auth',
      last_name: 'Admin',
      username: 'auth.admin',
      email: 'auth.admin@sosapient.test',
      password_hash: await hashPassword(ADMIN_PW),
      role: 'Admin',
      status: 'active',
      must_change_password: false,
    });
    sales = await User.create({
      first_name: 'Auth',
      last_name: 'Sales',
      username: 'auth.sales',
      email: 'auth.sales@sosapient.test',
      password_hash: await hashPassword(SALES_PW),
      role: 'Sales Executive',
      status: 'active',
      must_change_password: false,
    });
  });

  after(async () => {
    resetMailerTransporter();
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  it('logs in twice with same credentials and never modifies the password hash', async () => {
    const before = await storedHash(sales._id);
    const first = await login(sales.email, SALES_PW);
    assert.equal(first.status, 200);
    const second = await login(sales.email, SALES_PW);
    assert.equal(second.status, 200);
    assert.equal(await storedHash(sales._id), before);
  });

  it('rejects wrong password but keeps envelope generic', async () => {
    const res = await login(sales.email, 'WrongPass#2026!');
    assert.equal(res.status, 401);
    assert.match(res.body.error || res.body.message || '', /Invalid email or password/i);
  });

  it('restores session via refresh cookie and tolerates rotation race (old cookie reused within grace)', async () => {
    const loginRes = await login(sales.email, SALES_PW);
    assert.equal(loginRes.status, 200);
    const oldCookie = refreshCookieFrom(loginRes);

    const refreshed = await request(app)
      .post('/api/v1/auth/refresh')
      .set(CSRF)
      .set('Cookie', oldCookie);
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    const newAccess = refreshed.body.data.accessToken;
    assert.ok(newAccess);

    const me = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${newAccess}`);
    assert.equal(me.status, 200);
    assert.equal(me.body.data.user.email, sales.email);

    // Racing caller (second tab / socket refresh) presenting the just-rotated
    // cookie within the grace window must not destroy the session.
    const raced = await request(app)
      .post('/api/v1/auth/refresh')
      .set(CSRF)
      .set('Cookie', oldCookie);
    assert.equal(raced.status, 200, JSON.stringify(raced.body));

    // The ticket issued by the first refresh must still work afterwards.
    const stillValid = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${newAccess}`);
    assert.equal(stillValid.status, 200);
  });

  it('rejects a rotated refresh token reused long after rotation (theft detection)', async () => {
    const loginRes = await login(sales.email, SALES_PW);
    assert.equal(loginRes.status, 200);
    const oldCookie = refreshCookieFrom(loginRes);
    const rawOld = oldCookie.split('=')[1];
    const rotated = await request(app)
      .post('/api/v1/auth/refresh')
      .set(CSRF)
      .set('Cookie', oldCookie);
    assert.equal(rotated.status, 200);

    // Backdate the rotation revocation beyond the grace window.
    await RefreshToken.updateOne(
      { token_hash: hashToken(decodeURIComponent(rawOld)) },
      { $set: { revoked_at: new Date(Date.now() - 10 * 60 * 1000) } }
    );
    const replay = await request(app)
      .post('/api/v1/auth/refresh')
      .set(CSRF)
      .set('Cookie', oldCookie);
    assert.equal(replay.status, 401);
  });

  it('admin bootstrap is idempotent and never overwrites an existing password', async () => {
    const adminHashBefore = await storedHash(admin._id);
    const firstRun = await bootstrapInitialAdmin();
    const secondRun = await bootstrapInitialAdmin();
    assert.equal(await storedHash(admin._id), adminHashBefore);

    if (firstRun.created) {
      assert.equal(secondRun.created, false);
      const bootAdmin = await User.findOne({ email: env.admin.email })
        .select('+password_hash')
        .lean();
      assert.ok(bootAdmin);
      const hashAfterFirst = bootAdmin.password_hash;
      await bootstrapInitialAdmin();
      const hashAfterSecond = (await User.findById(bootAdmin._id).select('+password_hash').lean())
        .password_hash;
      assert.equal(hashAfterSecond, hashAfterFirst);
      const bootLogin = await login(env.admin.email, env.admin.password);
      assert.equal(bootLogin.status, 200);
    }
  });

  it('admin profile update does not modify the password hash', async () => {
    const loginRes = await login(admin.email, ADMIN_PW);
    assert.equal(loginRes.status, 200);
    const token = loginRes.body.data.accessToken;
    const before = await storedHash(sales._id);
    const patch = await request(app)
      .patch(`/api/v1/admin/users/${sales._id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ department: 'Enterprise Sales', designation: 'Senior Executive' });
    assert.equal(patch.status, 200, JSON.stringify(patch.body));
    assert.equal(await storedHash(sales._id), before);
  });

  it('a 403 from a permission check does not invalidate the session', async () => {
    const loginRes = await login(sales.email, SALES_PW);
    const token = loginRes.body.data.accessToken;
    const forbidden = await request(app)
      .get('/api/v1/admin/users')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(forbidden.status, 403);
    const me = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(me.status, 200);
  });

  it('resend-welcome with failing mail delivery leaves the existing password untouched', async () => {
    const loginRes = await login(admin.email, ADMIN_PW);
    const token = loginRes.body.data.accessToken;
    const before = await storedHash(sales._id);
    mailerShouldFail = true;
    try {
      const res = await request(app)
        .post(`/api/v1/admin/users/${sales._id}/resend-welcome`)
        .set('Authorization', `Bearer ${token}`)
        .send({});
      assert.equal(res.status, 200);
      assert.notEqual(res.body.data.welcomeEmail.status, 'sent');
    } finally {
      mailerShouldFail = false;
    }
    assert.equal(await storedHash(sales._id), before, 'password must not rotate when email was not delivered');
    const relogin = await login(sales.email, SALES_PW);
    assert.equal(relogin.status, 200);
  });

  it('resend-welcome with successful delivery rotates password and emails the temporary one', async () => {
    const loginRes = await login(admin.email, ADMIN_PW);
    const token = loginRes.body.data.accessToken;
    const before = await storedHash(sales._id);
    sentMail = [];
    const res = await request(app)
      .post(`/api/v1/admin/users/${sales._id}/resend-welcome`)
      .set('Authorization', `Bearer ${token}`)
      .send({});
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.data.welcomeEmail.status, 'sent');
    assert.notEqual(await storedHash(sales._id), before);
    const payload = sentMail[sentMail.length - 1];
    assert.ok(payload, 'welcome email must be dispatched');
    const match = String(payload.text || '').match(/Temporary Password:\s*(\S+)/);
    assert.ok(match, 'welcome email text must contain the temporary password');
    const tempLogin = await login(sales.email, match[1]);
    assert.equal(tempLogin.status, 200);
    currentSalesPw = match[1];
  });

  it('forgot-password sends a hashed single-use reset token via email and reset works end-to-end', async () => {
    // Sales password is currently the random temp from previous test; use admin account here.
    const target = admin;
    sentMail = [];
    const preResetLogin = await login(target.email, ADMIN_PW);
    assert.equal(preResetLogin.status, 200);
    const preResetCookie = refreshCookieFrom(preResetLogin);

    const forgot = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: target.email });
    assert.equal(forgot.status, 200);
    assert.match(forgot.body.data.message, /If an active internal account exists/i);

    assert.ok(sentMail.length >= 1, 'reset email must be dispatched via mailer');
    const payload = sentMail[sentMail.length - 1];
    const combined = `${payload.text || ''}\n${payload.html || ''}`;
    const tokenMatch = combined.match(/reset-password\?token=([a-f0-9]{32,})/);
    assert.ok(tokenMatch, 'reset email must contain a reset link with token');
    const rawToken = tokenMatch[1];

    const stored = await User.findById(target._id)
      .select('+password_reset_token_hash +password_reset_expires_at')
      .lean();
    assert.ok(stored.password_reset_token_hash, 'reset token hash must be stored');
    assert.notEqual(stored.password_reset_token_hash, rawToken, 'raw token must never be stored');
    assert.equal(stored.password_reset_token_hash, hashToken(rawToken));
    assert.ok(new Date(stored.password_reset_expires_at).getTime() > Date.now());

    const unknown = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: 'nobody@sosapient.test' });
    assert.equal(unknown.status, 200);
    assert.equal(unknown.body.data.message, forgot.body.data.message);

    const validate = await request(app)
      .post('/api/v1/auth/validate-reset-token')
      .send({ token: rawToken });
    assert.equal(validate.status, 200, JSON.stringify(validate.body));

    const NEW_PW = 'ResetPass#2026!';
    const reset = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: rawToken, newPassword: NEW_PW, confirmPassword: NEW_PW });
    assert.equal(reset.status, 200, JSON.stringify(reset.body));
    assert.equal(reset.body.data.accessToken, undefined, 'reset must not auto-login');

    const afterReset = await User.findById(target._id)
      .select('+password_reset_token_hash')
      .lean();
    assert.ok(!afterReset.password_reset_token_hash, 'reset token must be cleared after use');

    const reuse = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({ token: rawToken, newPassword: 'AnotherPass#2026!', confirmPassword: 'AnotherPass#2026!' });
    assert.equal(reuse.status, 400);

    const oldLogin = await login(target.email, ADMIN_PW);
    assert.equal(oldLogin.status, 401);
    const newLogin = await login(target.email, NEW_PW);
    assert.equal(newLogin.status, 200);

    const staleRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set(CSRF)
      .set('Cookie', preResetCookie);
    assert.equal(staleRefresh.status, 401, 'pre-reset refresh sessions must be revoked');
  });

  it('expired reset tokens are rejected', async () => {
    sentMail = [];
    const forgot = await request(app)
      .post('/api/v1/auth/forgot-password')
      .send({ email: admin.email });
    assert.equal(forgot.status, 200);
    const payload = sentMail[sentMail.length - 1];
    const tokenMatch = `${payload.text || ''}\n${payload.html || ''}`.match(
      /reset-password\?token=([a-f0-9]{32,})/
    );
    assert.ok(tokenMatch);
    await User.updateOne(
      { _id: admin._id },
      { $set: { password_reset_expires_at: new Date(Date.now() - 1000) } }
    );
    const reset = await request(app)
      .post('/api/v1/auth/reset-password')
      .send({
        token: tokenMatch[1],
        newPassword: 'ExpiredTry#2026!',
        confirmPassword: 'ExpiredTry#2026!',
      });
    assert.equal(reset.status, 400);
  });

  it('logout revokes the refresh token (no grace resurrection)', async () => {
    const loginRes = await login(sales.email, currentSalesPw);
    assert.equal(loginRes.status, 200);
    const cookie = refreshCookieFrom(loginRes);
    const logout = await request(app)
      .post('/api/v1/auth/logout')
      .set(CSRF)
      .set('Cookie', cookie);
    assert.equal(logout.status, 200);
    const refresh = await request(app)
      .post('/api/v1/auth/refresh')
      .set(CSRF)
      .set('Cookie', cookie);
    assert.equal(refresh.status, 401);
  });

  it('stale revoked cookie gets 401 without clearing the successor cookie', async () => {
    const first = await login(sales.email, currentSalesPw);
    assert.equal(first.status, 200);
    const staleCookie = refreshCookieFrom(first);
    const logout = await request(app)
      .post('/api/v1/auth/logout')
      .set(CSRF)
      .set('Cookie', staleCookie);
    assert.equal(logout.status, 200);

    const second = await login(sales.email, currentSalesPw);
    assert.equal(second.status, 200);
    const successorCookie = refreshCookieFrom(second);

    // Stale tab / in-flight request presenting the revoked cookie:
    const stale = await request(app)
      .post('/api/v1/auth/refresh')
      .set(CSRF)
      .set('Cookie', staleCookie);
    assert.equal(stale.status, 401);
    const clearing = (stale.headers['set-cookie'] || []).filter((c) =>
      /_refresh=;|_refresh=""|Expires=Thu, 01 Jan 1970/i.test(c)
    );
    assert.equal(clearing.length, 0, 'revoked-token rejection must not clear the cookie jar');

    // The successor session must still refresh fine.
    const ok = await request(app)
      .post('/api/v1/auth/refresh')
      .set(CSRF)
      .set('Cookie', successorCookie);
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  });
});
