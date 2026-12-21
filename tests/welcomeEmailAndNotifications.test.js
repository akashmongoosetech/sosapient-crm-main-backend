import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { io as createSocketClient } from 'socket.io-client';
import { createApp } from '../src/app.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/constants/rbac.js';
import {
  AuditLog,
  Deal,
  EmailLog,
  Lead,
  Notification,
  RolePermission,
  User,
} from '../src/models/index.js';
import {
  resetMailerTransporter,
  setMailerTransporterOverride,
} from '../src/config/mailer.js';
import { closeSocketServer, initSocketServer } from '../src/realtime/socket.js';
import { buildWelcomeEmailTemplate } from '../src/services/emailTemplate.service.js';
import { dispatchWelcomeEmailForUser } from '../src/services/welcomeEmail.service.js';
import { hashPassword, signAccessToken } from '../src/utils/jwt.js';

const app = createApp();
let httpServer;
let socketBaseUrl;
let mongoServer;

const users = {};
const tokens = {};

function connectClient(token) {
  return new Promise((resolve, reject) => {
    const client = createSocketClient(socketBaseUrl, {
      path: '/socket.io',
      auth: token ? { token } : undefined,
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });
    const timer = setTimeout(() => {
      client.close();
      reject(new Error('Socket connection timed out'));
    }, 5000);
    client.once('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once('connect_error', (err) => {
      clearTimeout(timer);
      client.close();
      reject(err);
    });
  });
}

function waitForEvent(socket, eventName, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for socket event: ${eventName}`));
    }, timeoutMs);
    socket.once(eventName, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

describe('Automated Welcome Email System & Real-Time Admin Notifications', () => {
  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([
      User.syncIndexes(),
      Notification.syncIndexes(),
      Deal.syncIndexes(),
    ]);

    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.findOneAndUpdate(
        { role },
        { role, permissions },
        { upsert: true, new: true }
      );
    }

    const pw = await hashPassword('AdminPass#2026');

    users.admin = await User.create({
      first_name: 'Aarav',
      last_name: 'Mehta',
      username: 'aarav.admin',
      email: 'admin.notify@sosapient.test',
      password_hash: pw,
      role: 'Admin',
      status: 'active',
      must_change_password: false,
      department: 'Executive',
      designation: 'CRM Administrator',
    });

    users.adminTwo = await User.create({
      first_name: 'Diya',
      last_name: 'Kapoor',
      username: 'diya.admin',
      email: 'admin2.notify@sosapient.test',
      password_hash: pw,
      role: 'Admin',
      status: 'active',
      must_change_password: false,
      department: 'Executive',
      designation: 'Operations Admin',
    });

    users.salesExec = await User.create({
      first_name: 'Rohan',
      last_name: 'Verma',
      username: 'rohan.exec',
      email: 'rohan.exec@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Senior Sales Executive',
    });

    tokens.admin = signAccessToken(users.admin);
    tokens.adminTwo = signAccessToken(users.adminTwo);
    tokens.salesExec = signAccessToken(users.salesExec);

    httpServer = http.createServer(app);
    initSocketServer(httpServer);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    socketBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    resetMailerTransporter();
    await closeSocketServer();
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    await mongoose.disconnect();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  describe('1. Welcome Email Template, Retry, Fallback & Duplicate Guards', () => {
    it('escapes HTML safely in template and builds responsive HTML + plain-text welcome email', () => {
      const tpl = buildWelcomeEmailTemplate({
        user: {
          first_name: '<script>alert(1)</script>',
          last_name: 'Verma',
          username: 'rohan.xss',
          email: 'xss@sosapient.test',
          mobile: '+91 9876543210',
          role: 'Sales Executive',
        },
        temporaryPassword: 'Temp#Pass<99>',
      });

      assert.ok(tpl.subject.includes('Welcome'));
      assert.equal(tpl.html.includes('<script>'), false);
      assert.ok(tpl.html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
      assert.ok(tpl.html.includes('Temp#Pass&lt;99&gt;'));
      assert.ok(tpl.html.includes('LOGIN TO YOUR ACCOUNT'));
      assert.ok(tpl.text.includes('Temp#Pass<99>'));
      assert.ok(tpl.text.includes('rohan.xss'));
    });

    it('creates user via Admin API, retries transient SMTP error, masks password in DB/logs/API, and prevents duplicates', async () => {
      let sendAttempts = 0;
      const sentMessages = [];

      setMailerTransporterOverride({
        sendMail: async (mail) => {
          sendAttempts += 1;
          if (sendAttempts === 1) {
            const err = new Error('Temporary socket timeout');
            err.code = 'ETIMEDOUT';
            throw err;
          }
          sentMessages.push(mail);
          return { messageId: 'msg-welcome-retry-001' };
        },
      });

      const res = await request(app)
        .post('/api/v1/admin/users')
        .set('Authorization', `Bearer ${tokens.admin}`)
        .send({
          first_name: 'Kiran',
          last_name: 'Joshi',
          email: 'kiran.joshi@sosapient.test',
          mobile: '+91 98220 11223',
          role: 'Sales Executive',
          department: 'Enterprise Sales',
        });

      assert.equal(res.status, 201);
      const created = res.body.data;
      assert.equal(created.email, 'kiran.joshi@sosapient.test');
      assert.ok(created.username);
      assert.equal(created.must_change_password, true);
      assert.equal(created.password_hash, undefined);
      assert.equal(created.temporaryPassword, undefined);
      assert.equal(created.welcomeEmail.status, 'sent');
      assert.equal(created.welcomeEmail.attempts, 2);
      assert.equal(sendAttempts, 2);
      assert.equal(sentMessages.length, 1);
      assert.ok(sentMessages[0].text.includes('Temporary Password:'));

      // Extract generated temp password from the sent email text for first-login verification
      const match = sentMessages[0].text.match(/Temporary Password:\s*(.+)/);
      assert.ok(match && match[1]);
      const generatedTempPassword = match[1].trim();
      assert.ok(generatedTempPassword.length >= 10);

      // Verify password is NEVER stored in plaintext in EmailLog or AuditLog
      const emailLogs = await EmailLog.find({ user_id: created.id }).lean();
      assert.equal(emailLogs.length, 1);
      assert.equal(emailLogs[0].email_type, 'welcome');
      assert.equal(emailLogs[0].status, 'Sent');
      assert.equal(emailLogs[0].body.includes(generatedTempPassword), false);

      const audits = await AuditLog.find({ record_id: created.id }).lean();
      assert.ok(audits.length >= 1);
      assert.equal(JSON.stringify(audits).includes(generatedTempPassword), false);

      // Duplicate welcome email send guard without forceResend
      const savedUser = await User.findById(created.id);
      const dupGuardResult = await dispatchWelcomeEmailForUser({
        user: savedUser,
        temporaryPassword: 'IgnoredPassword#1',
        createdBy: users.admin,
      });
      assert.equal(dupGuardResult.mode, 'already_sent');
      assert.equal(dupGuardResult.skipped, true);
      assert.equal(sentMessages.length, 1);

      // Duplicate user creation must fail with 409 and send ZERO emails
      const dupCreate = await request(app)
        .post('/api/v1/admin/users')
        .set('Authorization', `Bearer ${tokens.admin}`)
        .send({
          first_name: 'Kiran',
          last_name: 'Duplicate',
          email: 'kiran.joshi@sosapient.test',
          role: 'Sales Executive',
        });
      assert.equal(dupCreate.status, 409);
      assert.equal(sentMessages.length, 1);

      // Invalid user payload fails with 400 and sends ZERO emails
      const invalidCreate = await request(app)
        .post('/api/v1/admin/users')
        .set('Authorization', `Bearer ${tokens.admin}`)
        .send({
          first_name: 'Invalid',
          last_name: 'User',
          email: 'not-an-email',
        });
      assert.equal(invalidCreate.status, 400);
      assert.equal(sentMessages.length, 1);

      // Store for next security test
      users.kiran = savedUser;
      users.kiranTempPw = generatedTempPassword;
    });

    it('gracefully handles unconfigured SMTP and permanent SMTP failure without breaking user creation', async () => {
      // Case A: No transporter override — uses Brevo API (configured in .env)
      setMailerTransporterOverride(null);
      const skipRes = await request(app)
        .post('/api/v1/admin/users')
        .set('Authorization', `Bearer ${tokens.admin}`)
        .send({
          first_name: 'Sana',
          last_name: 'Patel',
          email: 'sana.nosmtp@sosapient.test',
          role: 'Sales Executive',
        });
      assert.equal(skipRes.status, 201);
      assert.equal(skipRes.body.data.welcomeEmail.status, 'sent');

      // Case B: SMTP rejects permanently (550 auth error)
      setMailerTransporterOverride({
        sendMail: async () => {
          const err = new Error('550 Invalid recipient mailbox');
          err.responseCode = 550;
          throw err;
        },
      });
      const failRes = await request(app)
        .post('/api/v1/admin/users')
        .set('Authorization', `Bearer ${tokens.admin}`)
        .send({
          first_name: 'Vikram',
          last_name: 'FailMail',
          email: 'vikram.fail@sosapient.test',
          role: 'Sales Executive',
        });
      assert.equal(failRes.status, 201);
      assert.equal(failRes.body.data.welcomeEmail.status, 'failed');
      assert.equal(failRes.body.data.welcomeEmail.attempts, 1);

      const failLog = await EmailLog.findOne({ user_id: failRes.body.data.id }).lean();
      assert.equal(failLog.status, 'Failed');
      assert.ok(failLog.error_message.includes('550'));
    });

    it('supports Admin resend-welcome endpoint with fresh temporary password', async () => {
      const sent = [];
      setMailerTransporterOverride({
        sendMail: async (mail) => {
          sent.push(mail);
          return { messageId: 'msg-resend-001' };
        },
      });

      const resendRes = await request(app)
        .post(`/api/v1/admin/users/${users.kiran._id}/resend-welcome`)
        .set('Authorization', `Bearer ${tokens.admin}`)
        .send();

      assert.equal(resendRes.status, 200);
      assert.equal(resendRes.body.data.welcomeEmail.status, 'sent');
      assert.equal(sent.length, 1);

      const newMatch = sent[0].text.match(/Temporary Password:\s*(.+)/);
      assert.ok(newMatch && newMatch[1]);
      const newTemp = newMatch[1].trim();
      assert.notEqual(newTemp, users.kiranTempPw);
      users.kiranTempPw = newTemp;
    });
  });

  describe('2. First-Login Password Gate & Security Enforcement', () => {
    it('enforces must_change_password on CRM APIs and Socket.IO until user sets a new password', async () => {
      // Login with temporary password
      const loginRes = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'kiran.joshi@sosapient.test', password: users.kiranTempPw });
      assert.equal(loginRes.status, 200);
      const tempToken = loginRes.body.data.accessToken;
      assert.equal(loginRes.body.data.user.must_change_password, true);

      // Exempt route /auth/me succeeds
      const meRes = await request(app)
        .get('/api/v1/auth/me')
        .set('Authorization', `Bearer ${tempToken}`);
      assert.equal(meRes.status, 200);

      // Protected CRM routes blocked with 403 PASSWORD_CHANGE_REQUIRED
      const blockedLeads = await request(app)
        .get('/api/v1/leads')
        .set('Authorization', `Bearer ${tempToken}`);
      assert.equal(blockedLeads.status, 403);
      assert.equal(blockedLeads.body.details.code, 'PASSWORD_CHANGE_REQUIRED');

      // Socket.IO rejects connection while must_change_password is true
      await assert.rejects(() => connectClient(tempToken), /Password change required/);

      // Reject reusing temporary password
      const reuseRes = await request(app)
        .post('/api/v1/auth/change-password')
        .set('Authorization', `Bearer ${tempToken}`)
        .send({
          currentPassword: users.kiranTempPw,
          newPassword: users.kiranTempPw,
        });
      assert.equal(reuseRes.status, 400);

      // Change to a private password
      const newPrivatePw = 'KiranPrivate#2026';
      const changeRes = await request(app)
        .post('/api/v1/auth/change-password')
        .set('Authorization', `Bearer ${tempToken}`)
        .send({
          currentPassword: users.kiranTempPw,
          newPassword: newPrivatePw,
        });
      assert.equal(changeRes.status, 200);
      assert.equal(changeRes.body.data.user.must_change_password, false);
      assert.ok(changeRes.body.data.accessToken);

      const unlockedToken = changeRes.body.data.accessToken;

      // Old temporary password no longer works
      const oldLoginRes = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'kiran.joshi@sosapient.test', password: users.kiranTempPw });
      assert.equal(oldLoginRes.status, 401);

      // CRM leads endpoint now succeeds with new token
      const allowedLeads = await request(app)
        .get('/api/v1/leads')
        .set('Authorization', `Bearer ${unlockedToken}`);
      assert.equal(allowedLeads.status, 200);
    });
  });

  describe('3. Real-Time Socket.IO & Persistent Admin Notifications for Lead Changes', () => {
    let leadOne;
    let leadTwo;

    before(async () => {
      leadOne = await Lead.create({
        lead_code: 'LD-NTF-101',
        first_name: 'Nikhil',
        last_name: 'Sharma',
        company_name: 'Apex Fintech Pvt Ltd',
        email: 'nikhil@apexfintech.test',
        phone: '+91 98111 22334',
        lead_source: 'Website',
        lead_status: 'New',
        priority: 'High',
        estimated_budget: 750000,
        currency: 'INR',
        assigned_to: users.salesExec._id,
        owner_name: 'Rohan Verma',
      });

      leadTwo = await Lead.create({
        lead_code: 'LD-NTF-102',
        first_name: 'Priya',
        last_name: 'Iyer',
        company_name: 'Nirmaan Cloud Systems',
        email: 'priya@nirmaancloud.test',
        phone: '+91 98999 44556',
        lead_source: 'Referral',
        lead_status: 'Negotiation',
        priority: 'Urgent',
        estimated_budget: 1450000,
        currency: 'INR',
        assigned_to: users.salesExec._id,
        owner_name: 'Rohan Verma',
      });
    });

    it('rejects unauthenticated Socket.IO connections and stale JWTs issued before password change', async () => {
      await assert.rejects(() => connectClient(null), /Authentication required/);

      // Simulate stale JWT issued 5 seconds before password_changed_at
      const stalePwUser = await User.create({
        first_name: 'Meera',
        last_name: 'StaleToken',
        username: 'meera.stale',
        email: 'meera.stale@sosapient.test',
        password_hash: await hashPassword('Pass#2026'),
        role: 'Admin',
        status: 'active',
        must_change_password: false,
        password_changed_at: new Date(Date.now() + 5000),
      });
      const staleToken = signAccessToken(stalePwUser);
      await assert.rejects(
        () => connectClient(staleToken),
        /Session invalidated after password update/
      );
    });

    it('disconnects active Admin socket immediately upon account deactivation', async () => {
      const tempAdmin = await User.create({
        first_name: 'Temp',
        last_name: 'AdminSock',
        username: 'temp.adminsock',
        email: 'temp.adminsock@sosapient.test',
        password_hash: await hashPassword('Pass#2026'),
        role: 'Admin',
        status: 'active',
        must_change_password: false,
      });
      const tempToken = signAccessToken(tempAdmin);
      const sock = await connectClient(tempToken);
      try {
        const disconnected = new Promise((resolve) => {
          sock.once('disconnect', (reason) => resolve(reason));
        });
        const deactivateRes = await request(app)
          .patch(`/api/v1/admin/users/${tempAdmin._id}`)
          .set('Authorization', `Bearer ${tokens.admin}`)
          .send({ status: 'inactive' });
        assert.equal(deactivateRes.status, 200);
        const reason = await disconnected;
        assert.ok(reason);
      } finally {
        sock.close();
      }
    });

    it('streams real-time notification:new and crm:activity to Admins when Sales Executive changes lead status and converts lead', async () => {
      const adminSocket = await connectClient(tokens.admin);
      const execSocket = await connectClient(tokens.salesExec);

      try {
        // 1. Sales Executive changes leadOne status from New -> Qualified
        const adminEventPromise = waitForEvent(adminSocket, 'notification:new');
        const crmActivityPromise = waitForEvent(adminSocket, 'crm:activity');

        const statusRes = await request(app)
          .patch(`/api/v1/leads/${leadOne._id}`)
          .set('Authorization', `Bearer ${tokens.salesExec}`)
          .send({ lead_status: 'Qualified' });
        assert.equal(statusRes.status, 200);

        const [socketPayload, activityPayload] = await Promise.all([
          adminEventPromise,
          crmActivityPromise,
        ]);
        assert.equal(socketPayload.notification.event_type, 'LEAD_STATUS_CHANGED');
        assert.equal(socketPayload.notification.entity_id, String(leadOne._id));
        assert.equal(socketPayload.notification.actor_name, 'Rohan Verma');
        assert.equal(socketPayload.notification.metadata.previousStatus, 'New');
        assert.equal(socketPayload.notification.metadata.newStatus, 'Qualified');
        assert.ok(socketPayload.unreadCount >= 1);
        assert.equal(activityPayload.eventType, 'LEAD_STATUS_CHANGED');
        assert.equal(activityPayload.entityId, String(leadOne._id));

        // Both Admin accounts receive persistent notifications
        const adminTwoNotif = await Notification.findOne({
          user_id: users.adminTwo._id,
          entity_id: String(leadOne._id),
          event_type: 'LEAD_STATUS_CHANGED',
        }).lean();
        assert.ok(adminTwoNotif);

        // 2. Sales Executive converts leadTwo -> high-priority LEAD_CONVERTED notification
        const convertEventPromise = waitForEvent(adminSocket, 'notification:new');

        const convRes = await request(app)
          .post(`/api/v1/leads/${leadTwo._id}/convert`)
          .set('Authorization', `Bearer ${tokens.salesExec}`)
          .send({
            deal_title: 'Nirmaan Enterprise CRM Rollout',
            deal_value: 1450000,
            pipeline_stage: 'Proposal',
          });
        assert.equal(convRes.status, 201);

        const convertPayload = await convertEventPromise;
        assert.equal(convertPayload.notification.event_type, 'LEAD_CONVERTED');
        assert.equal(convertPayload.notification.priority, 'high');
        assert.equal(convertPayload.notification.entity_id, String(leadTwo._id));
        assert.equal(convertPayload.notification.actor_name, 'Rohan Verma');

        // Duplicate conversion attempt fails with 409 and creates NO duplicate notification
        const beforeCount = await Notification.countDocuments({
          user_id: users.admin._id,
          entity_id: String(leadTwo._id),
          event_type: 'LEAD_CONVERTED',
        });
        assert.equal(beforeCount, 1);

        const dupConvRes = await request(app)
          .post(`/api/v1/leads/${leadTwo._id}/convert`)
          .set('Authorization', `Bearer ${tokens.salesExec}`)
          .send({ deal_title: 'Duplicate', deal_value: 100 });
        assert.equal(dupConvRes.status, 409);

        const afterCount = await Notification.countDocuments({
          user_id: users.admin._id,
          entity_id: String(leadTwo._id),
          event_type: 'LEAD_CONVERTED',
        });
        assert.equal(afterCount, 1);

        // 3. Failed status update (invalid status 400) creates zero notifications
        const notifTotalBeforeFail = await Notification.countDocuments({ user_id: users.admin._id });
        const badUpdate = await request(app)
          .patch(`/api/v1/leads/${leadOne._id}`)
          .set('Authorization', `Bearer ${tokens.salesExec}`)
          .send({ lead_status: 'NonExistentStage' });
        assert.equal(badUpdate.status, 400);
        const notifTotalAfterFail = await Notification.countDocuments({ user_id: users.admin._id });
        assert.equal(notifTotalAfterFail, notifTotalBeforeFail);
      } finally {
        adminSocket.close();
        execSocket.close();
      }
    });

    it('supports notification filtering, unread-count, mark-read, read-all, delete, and user authorization', async () => {
      // Filtered query for conversions
      const listRes = await request(app)
        .get('/api/v1/notifications?unreadOnly=true&eventType=LEAD_CONVERTED&limit=10')
        .set('Authorization', `Bearer ${tokens.admin}`);
      assert.equal(listRes.status, 200);
      assert.ok(listRes.body.data.items.length >= 1);
      assert.ok(listRes.body.data.items.every((n) => n.event_type === 'LEAD_CONVERTED'));

      const targetNotifId = listRes.body.data.items[0].id;

      // Cross-user access check: Sales Executive cannot mark read or delete Admin's notification
      const unauthPatch = await request(app)
        .patch(`/api/v1/notifications/${targetNotifId}/read`)
        .set('Authorization', `Bearer ${tokens.salesExec}`);
      assert.equal(unauthPatch.status, 404);

      const unauthDelete = await request(app)
        .delete(`/api/v1/notifications/${targetNotifId}`)
        .set('Authorization', `Bearer ${tokens.salesExec}`);
      assert.equal(unauthDelete.status, 404);

      // Admin unread count
      const unreadRes = await request(app)
        .get('/api/v1/notifications/unread-count')
        .set('Authorization', `Bearer ${tokens.admin}`);
      assert.equal(unreadRes.status, 200);
      const initialUnread = unreadRes.body.data.unreadCount;
      assert.ok(initialUnread >= 2);

      // Mark single notification read
      const readRes = await request(app)
        .patch(`/api/v1/notifications/${targetNotifId}/read`)
        .set('Authorization', `Bearer ${tokens.admin}`);
      assert.equal(readRes.status, 200);
      assert.equal(readRes.body.data.unreadCount, initialUnread - 1);

      // Delete notification
      const delRes = await request(app)
        .delete(`/api/v1/notifications/${targetNotifId}`)
        .set('Authorization', `Bearer ${tokens.admin}`);
      assert.equal(delRes.status, 200);

      // Mark all remaining read
      const readAllRes = await request(app)
        .patch('/api/v1/notifications/read-all')
        .set('Authorization', `Bearer ${tokens.admin}`);
      assert.equal(readAllRes.status, 200);
      assert.equal(readAllRes.body.data.unreadCount, 0);

      // Verify Admin dashboard overview includes recentCrmActivities
      const dashRes = await request(app)
        .get('/api/v1/dashboard/overview?scope=company')
        .set('Authorization', `Bearer ${tokens.admin}`);
      assert.equal(dashRes.status, 200);
      assert.ok(Array.isArray(dashRes.body.data.recentCrmActivities));
      assert.ok(dashRes.body.data.recentCrmActivities.length >= 1);
    });
  });
});
