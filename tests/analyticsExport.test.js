import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/constants/rbac.js';
import { Deal, Lead, RolePermission, SalesTarget, User } from '../src/models/index.js';
import { hashPassword, signAccessToken } from '../src/utils/jwt.js';

const app = createApp();
let mongoServer;
const users = {};
const tokens = {};

describe('Sales Analytics CSV Export API', () => {
  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([User.syncIndexes(), Lead.syncIndexes(), Deal.syncIndexes()]);

    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.findOneAndUpdate(
        { role },
        { role, permissions },
        { upsert: true, new: true }
      );
    }

    const pw = await hashPassword('AnalyticsExport#2026');
    users.admin = await User.create({
      first_name: 'Neha',
      last_name: 'Kapoor',
      username: 'neha.analytics.admin',
      email: 'neha.analytics@sosapient.test',
      password_hash: pw,
      role: 'Admin',
      status: 'active',
      must_change_password: false,
      department: 'Executive',
      designation: 'VP Sales',
    });

    users.execA = await User.create({
      first_name: 'Karan',
      last_name: 'Verma',
      username: 'karan.analytics.exec',
      email: 'karan.analytics@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Account Executive',
    });

    users.execB = await User.create({
      first_name: 'Sonia',
      last_name: 'Rao',
      username: 'sonia.analytics.exec',
      email: 'sonia.analytics@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Enterprise AE',
    });

    tokens.admin = signAccessToken(users.admin);
    tokens.execA = signAccessToken(users.execA);

    await Lead.create([
      {
        lead_code: 'LD-AN-01',
        first_name: 'Alpha',
        last_name: 'Lead',
        company_name: 'Alpha Corp',
        email: 'alpha@corp.test',
        lead_source: 'Website',
        lead_status: 'Converted',
        assigned_to: users.execA._id,
      },
      {
        lead_code: 'LD-AN-02',
        first_name: 'Beta',
        last_name: 'Lead',
        company_name: 'Beta Corp',
        email: 'beta@corp.test',
        lead_source: 'Referral',
        lead_status: 'Qualified',
        assigned_to: users.execB._id,
      },
    ]);

    const now = new Date();
    await Deal.create([
      {
        deal_code: 'DL-AN-01',
        deal_title: 'Alpha Cloud Suite',
        company_name: 'Alpha Corp',
        contact_person: 'Alpha Lead',
        deal_value: 220000,
        pipeline_stage: 'Closed Won',
        deal_status: 'Won',
        probability: 100,
        assigned_to: users.execA._id,
        closed_at: now,
      },
      {
        deal_code: 'DL-AN-02',
        deal_title: 'Beta Enterprise Expansion',
        company_name: 'Beta Corp',
        contact_person: 'Beta Lead',
        deal_value: 540000,
        pipeline_stage: 'Closed Won',
        deal_status: 'Won',
        probability: 100,
        assigned_to: users.execB._id,
        closed_at: now,
      },
    ]);

    await SalesTarget.create({
      title: `FY ${now.getFullYear()} Company Revenue Target`,
      scope: 'Company',
      period: 'Yearly',
      period_label: `FY ${now.getFullYear()}`,
      target_amount: 1200000,
      start_date: `${now.getFullYear()}-01-01`,
      end_date: `${now.getFullYear()}-12-31`,
      created_by: users.admin._id,
    });
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  it('rejects invalid export range or scope query values with 400', async () => {
    const badRange = await request(app)
      .get('/api/v1/dashboard/export?range=invalid_window')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(badRange.status, 400);

    const badScope = await request(app)
      .get('/api/v1/dashboard/export?scope=evil_scope')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(badScope.status, 400);
  });

  it('exports company-wide sales analytics report and rep metrics as CSV for Admin', async () => {
    const res = await request(app)
      .get('/api/v1/dashboard/export?scope=company&range=all')
      .set('Authorization', `Bearer ${tokens.admin}`);

    assert.equal(res.status, 200);
    assert.match(res.headers['content-type'], /text\/csv/i);
    assert.match(
      res.headers['content-disposition'],
      /Sosapient_analytics_report_company_all\.csv/
    );
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.match(res.text, /"Report Scope","Company-Wide"/);
    assert.match(res.text, /"Total Closed Won Revenue \(INR\)","760000"/);
    assert.match(res.text, /"Karan Verma"/);
    assert.match(res.text, /"Sonia Rao"/);
  });

  it('clamps Sales Executive analytics CSV export strictly to personal scope', async () => {
    const res = await request(app)
      .get('/api/v1/dashboard/export?scope=company&range=1y')
      .set('Authorization', `Bearer ${tokens.execA}`);

    assert.equal(res.status, 200);
    assert.match(
      res.headers['content-disposition'],
      /Sosapient_analytics_report_personal_1y\.csv/
    );
    assert.match(res.text, /"Report Scope","Personal"/);
    assert.match(res.text, /"Total Closed Won Revenue \(INR\)","220000"/);
    assert.match(res.text, /"Karan Verma"/);
    assert.doesNotMatch(res.text, /"Sonia Rao"/);
  });
});
