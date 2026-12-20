import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { setMailerTransporterOverride } from '../src/config/mailer.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/constants/rbac.js';
import {
  Activity,
  Customer,
  Deal,
  EmailLog,
  Lead,
  Notification,
  RolePermission,
  SalesTarget,
  User,
} from '../src/models/index.js';
import { hashPassword, signAccessToken } from '../src/utils/jwt.js';

const app = createApp();
let mongoServer;
const users = {};
const tokens = {};
let alphaAccount;
let betaAccount;

describe('Customer Accounts 360 API', () => {
  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([
      User.syncIndexes(),
      Customer.syncIndexes(),
      Deal.syncIndexes(),
      Lead.syncIndexes(),
    ]);

    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.findOneAndUpdate(
        { role },
        { role, permissions },
        { upsert: true, new: true }
      );
    }

    const pw = await hashPassword('Acct360#2026');
    users.admin = await User.create({
      first_name: 'Aria',
      last_name: 'Patel',
      username: 'aria.acct.admin',
      email: 'aria.acct@sosapient.test',
      password_hash: pw,
      role: 'Admin',
      status: 'active',
      must_change_password: false,
      department: 'Executive',
      designation: 'CRO',
    });

    users.manager = await User.create({
      first_name: 'Karan',
      last_name: 'Mehta',
      username: 'karan.acct.mgr',
      email: 'karan.acct@sosapient.test',
      password_hash: pw,
      role: 'Manager',
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Sales Manager',
    });

    users.exec1 = await User.create({
      first_name: 'Nia',
      last_name: 'Sharma',
      username: 'nia.acct.exec',
      email: 'nia.acct@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Account Executive',
      manager_id: users.manager._id,
    });

    users.exec2 = await User.create({
      first_name: 'Omar',
      last_name: 'Ali',
      username: 'omar.acct.exec',
      email: 'omar.acct@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Enterprise AE',
    });

    users.hr = await User.create({
      first_name: 'Sana',
      last_name: 'Iyer',
      username: 'sana.acct.hr',
      email: 'sana.acct@sosapient.test',
      password_hash: pw,
      role: 'HR',
      status: 'active',
      must_change_password: false,
      department: 'People',
      designation: 'HR Lead',
    });

    tokens.admin = signAccessToken(users.admin);
    tokens.manager = signAccessToken(users.manager);
    tokens.exec1 = signAccessToken(users.exec1);
    tokens.exec2 = signAccessToken(users.exec2);
    tokens.hr = signAccessToken(users.hr);

    alphaAccount = await Customer.create({
      customer_code: 'CUS-9001',
      company_name: 'Alpha Grid Systems',
      normalized_company: 'alpha grid systems',
      primary_contact_name: 'Maya Lin',
      primary_email: 'maya@alphagrid.io',
      phone: '+1 415-555-0101',
      industry: 'Energy',
      city: 'San Francisco',
      country: 'United States',
      account_tier: 'Enterprise',
      account_status: 'Expansion',
      annual_revenue: 52000000,
      employee_count: 850,
      owner_id: users.exec1._id,
      assigned_manager: users.manager._id,
      account_summary: 'Expanding across western grid operations.',
      contacts: [
        {
          id: 'ctc-alpha-1',
          name: 'Maya Lin',
          email: 'maya@alphagrid.io',
          phone: '+1 415-555-0101',
          role: 'VP Operations',
          is_primary: true,
        },
      ],
    });

    betaAccount = await Customer.create({
      customer_code: 'CUS-9002',
      company_name: 'Beta BioLabs',
      normalized_company: 'beta biolabs',
      primary_contact_name: 'Dr. Liam West',
      primary_email: 'l.west@betabiolabs.com',
      industry: 'Biotech',
      account_tier: 'Strategic',
      account_status: 'Active',
      owner_id: users.exec2._id,
    });

    const alphaLead = await Lead.create({
      lead_code: 'LD-9001',
      first_name: 'Devon',
      last_name: 'Brooks',
      company_name: 'Alpha Grid Systems',
      email: 'devon.brooks@alphagrid.io',
      phone: '+1 415-555-0199',
      designation: 'Director of IT',
      lead_source: 'Referral',
      lead_status: 'Qualified',
      priority: 'High',
      lead_score: 82,
      assigned_to: users.exec1._id,
      assigned_manager: users.manager._id,
      customer_id: alphaAccount._id,
      created_by: users.exec1._id,
    });

    const alphaDealWon = await Deal.create({
      deal_code: 'DL-9001',
      deal_title: 'Alpha Grid Core Deployment',
      customer_id: alphaAccount._id,
      lead_id: alphaLead._id,
      company_name: 'Alpha Grid Systems',
      contact_person: 'Maya Lin',
      deal_value: 180000,
      pipeline_stage: 'Closed Won',
      deal_status: 'Won',
      probability: 100,
      closed_at: new Date(),
      assigned_to: users.exec1._id,
      assigned_manager: users.manager._id,
      created_by: users.exec1._id,
    });

    await Deal.create({
      deal_code: 'DL-9002',
      deal_title: 'Beta BioLabs Lab Suite',
      customer_id: betaAccount._id,
      company_name: 'Beta BioLabs',
      contact_person: 'Dr. Liam West',
      deal_value: 95000,
      pipeline_stage: 'Proposal',
      deal_status: 'Open',
      probability: 60,
      assigned_to: users.exec2._id,
      created_by: users.exec2._id,
    });

    await EmailLog.create({
      customer_id: alphaAccount._id,
      lead_id: alphaLead._id,
      contact_name: 'Maya Lin',
      company_name: 'Alpha Grid Systems',
      recipient_email: 'maya@alphagrid.io',
      subject: 'Initial executive QBR deck',
      body: 'Sharing the QBR roadmap ahead of Thursday.',
      direction: 'Outbound',
      status: 'Sent',
      sent_by: users.exec1._id,
    });

    await Activity.create({
      activity_type: 'Meeting',
      title: 'Technical architecture sync',
      lead_id: alphaLead._id,
      deal_id: alphaDealWon._id,
      assigned_to: users.exec1._id,
      due_date: '2026-12-22',
      priority: 'High',
      status: 'Scheduled',
      created_by: users.exec1._id,
    });

    const year = new Date().getFullYear();
    await SalesTarget.create({
      title: `FY ${year} Company Quota`,
      scope: 'Company',
      period: 'Yearly',
      period_label: `FY ${year}`,
      start_date: `${year}-01-01`,
      end_date: `${year}-12-31`,
      target_amount: 400000,
      created_by: users.admin._id,
    });
  });

  after(async () => {
    setMailerTransporterOverride(null);
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  it('enforces RBAC scoping for Admin, Manager, Sales Executive, and HR on GET /customers', async () => {
    const adminRes = await request(app)
      .get('/api/v1/customers')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(adminRes.status, 200);
    assert.equal(adminRes.body.data.items.length, 2);
    assert.equal(adminRes.body.data.summary.totalWonRevenue, 180000);
    assert.equal(adminRes.body.data.summary.totalOpenPipeline, 95000);

    const mgrRes = await request(app)
      .get('/api/v1/customers')
      .set('Authorization', `Bearer ${tokens.manager}`);
    assert.equal(mgrRes.status, 200);
    assert.equal(mgrRes.body.data.items.length, 1);
    assert.equal(mgrRes.body.data.items[0].company_name, 'Alpha Grid Systems');

    const exec1Res = await request(app)
      .get('/api/v1/customers')
      .set('Authorization', `Bearer ${tokens.exec1}`);
    assert.equal(exec1Res.status, 200);
    assert.equal(exec1Res.body.data.items.length, 1);

    const forbiddenDetail = await request(app)
      .get(`/api/v1/customers/${betaAccount._id}`)
      .set('Authorization', `Bearer ${tokens.exec1}`);
    assert.equal(forbiddenDetail.status, 403);

    const hrRes = await request(app)
      .get('/api/v1/customers')
      .set('Authorization', `Bearer ${tokens.hr}`);
    assert.equal(hrRes.status, 403);
  });

  it('allows legacy role permission documents with deals:read to access Accounts 360', async () => {
    const legacyPerms = DEFAULT_ROLE_PERMISSIONS['Sales Executive'].filter(
      (p) => !p.startsWith('customers:')
    );
    await RolePermission.findOneAndUpdate(
      { role: 'Sales Executive' },
      { permissions: legacyPerms }
    );

    const res = await request(app)
      .get('/api/v1/customers')
      .set('Authorization', `Bearer ${tokens.exec1}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.items.length, 1);

    await RolePermission.findOneAndUpdate(
      { role: 'Sales Executive' },
      { permissions: DEFAULT_ROLE_PERMISSIONS['Sales Executive'] }
    );
  });

  it('aggregates full Account 360 detail (deals, merged contacts + leads, emails, activities)', async () => {
    const res = await request(app)
      .get(`/api/v1/customers/${alphaAccount._id}`)
      .set('Authorization', `Bearer ${tokens.exec1}`);

    assert.equal(res.status, 200);
    const data = res.body.data;
    assert.equal(data.account.company_name, 'Alpha Grid Systems');
    assert.equal(data.metrics.wonRevenue, 180000);
    assert.equal(data.metrics.dealsCount, 1);
    assert.equal(data.metrics.winRate, 100);
    assert.equal(data.deals.length, 1);
    assert.equal(data.contacts.length, 2); // Maya Lin + Devon Brooks lead contact
    assert.ok(data.contacts.some((c) => c.lead_code === 'LD-9001' && c.lead_score === 82));
    assert.equal(data.emails.length, 1);
    assert.equal(data.activities.length, 1);
  });

  it('supports adding/removing buying committee stakeholders and adding AE strategy notes', async () => {
    const addContact = await request(app)
      .post(`/api/v1/customers/${alphaAccount._id}/contacts`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .send({
        name: 'Elena Vance',
        email: 'elena.vance@alphagrid.io',
        phone: '+1 415-555-0155',
        role: 'Procurement Lead',
      });
    assert.equal(addContact.status, 201);
    const contactId = addContact.body.data.id;

    const dupContact = await request(app)
      .post(`/api/v1/customers/${alphaAccount._id}/contacts`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .send({
        name: 'Elena Duplicate',
        email: 'elena.vance@alphagrid.io',
      });
    assert.equal(dupContact.status, 409);

    const addNote = await request(app)
      .post(`/api/v1/customers/${alphaAccount._id}/notes`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .send({ text: 'Procurement confirmed multi-year MSA terms are ready.' });
    assert.equal(addNote.status, 201);

    const detailRes = await request(app)
      .get(`/api/v1/customers/${alphaAccount._id}`)
      .set('Authorization', `Bearer ${tokens.exec1}`);
    assert.equal(detailRes.status, 200);
    assert.ok(detailRes.body.data.contacts.some((c) => c.email === 'elena.vance@alphagrid.io'));
    assert.equal(detailRes.body.data.notes.length, 1);

    const rmRes = await request(app)
      .delete(`/api/v1/customers/${alphaAccount._id}/contacts/${contactId}`)
      .set('Authorization', `Bearer ${tokens.exec1}`);
    assert.equal(rmRes.status, 200);
  });

  it('creates expansion deals under an account and triggers milestone alerts on Closed Won', async () => {
    const sentMail = [];
    setMailerTransporterOverride({
      sendMail: async (mail) => {
        sentMail.push(mail);
        return { messageId: `msg-${sentMail.length}` };
      },
    });

    const openExp = await request(app)
      .post(`/api/v1/customers/${alphaAccount._id}/deals`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .send({
        deal_title: 'Alpha Grid APAC Seats',
        deal_value: 80000,
        pipeline_stage: 'Negotiation',
        product_service: 'APAC Expansion',
        priority: 'High',
      });
    assert.equal(openExp.status, 201);
    assert.equal(String(openExp.body.data.customer_id), String(alphaAccount._id));

    const wonExp = await request(app)
      .post(`/api/v1/customers/${alphaAccount._id}/deals`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .send({
        deal_title: 'Alpha Grid AI Add-on',
        deal_value: 140000,
        pipeline_stage: 'Closed Won',
        product_service: 'AI Forecasting',
      });
    assert.equal(wonExp.status, 201);
    assert.equal(wonExp.body.data.deal_status, 'Won');

    const detailRes = await request(app)
      .get(`/api/v1/customers/${alphaAccount._id}`)
      .set('Authorization', `Bearer ${tokens.exec1}`);
    assert.equal(detailRes.body.data.metrics.wonRevenue, 320000);
    assert.equal(detailRes.body.data.metrics.openPipeline, 80000);
    assert.equal(detailRes.body.data.metrics.dealsCount, 3);

    const milestoneNotif = await Notification.findOne({ event_type: 'TARGET_MILESTONE_REACHED' }).lean();
    assert.ok(milestoneNotif, 'Expected target milestone notification after expansion Closed Won');
  });

  it('dispatches outbound email from Account 360 and logs it to the account timeline', async () => {
    const dispatched = [];
    setMailerTransporterOverride({
      sendMail: async (mail) => {
        dispatched.push(mail);
        return { messageId: 'acct-email-1' };
      },
    });

    const emailRes = await request(app)
      .post(`/api/v1/customers/${alphaAccount._id}/emails`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .send({
        recipient_email: 'maya@alphagrid.io',
        contact_name: 'Maya Lin',
        subject: 'APAC Expansion Commercial Terms',
        body: 'Hi Maya, attached are the commercial terms for the APAC expansion.',
      });

    assert.equal(emailRes.status, 201);
    assert.equal(emailRes.body.data.status, 'Sent');
    assert.equal(dispatched.length, 1);

    const detailRes = await request(app)
      .get(`/api/v1/customers/${alphaAccount._id}`)
      .set('Authorization', `Bearer ${tokens.exec1}`);
    assert.equal(detailRes.body.data.emails.length, 2);
  });

  it('creates an account with auto-backlinked deals/leads, exports CSV, and soft-deletes accounts', async () => {
    const orphanLead = await Lead.create({
      lead_code: 'LD-9099',
      first_name: 'Nina',
      last_name: 'Cole',
      company_name: 'Nova Freight Corp',
      email: 'nina@novafreight.io',
      assigned_to: users.exec1._id,
      assigned_manager: users.manager._id,
      created_by: users.exec1._id,
    });

    const createRes = await request(app)
      .post('/api/v1/customers')
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .send({
        company_name: 'Nova Freight Corp',
        primary_contact_name: 'Nina Cole',
        primary_email: 'nina@novafreight.io',
        account_tier: 'Mid-Market',
        account_status: 'Prospect',
        industry: 'Logistics',
      });
    assert.equal(createRes.status, 201);
    const createdId = createRes.body.data.id;

    const refreshedLead = await Lead.findById(orphanLead._id).lean();
    assert.equal(String(refreshedLead.customer_id), createdId);

    const csvRes = await request(app)
      .get('/api/v1/customers/export')
      .set('Authorization', `Bearer ${tokens.exec1}`);
    assert.equal(csvRes.status, 200);
    assert.match(csvRes.headers['content-type'], /text\/csv/);
    assert.ok(csvRes.text.includes('"Account ID","Company","Industry"'));
    assert.ok(csvRes.text.includes('Nova Freight Corp'));

    const execDelRes = await request(app)
      .delete(`/api/v1/customers/${createdId}`)
      .set('Authorization', `Bearer ${tokens.exec1}`);
    assert.equal(execDelRes.status, 403);

    const delRes = await request(app)
      .delete(`/api/v1/customers/${createdId}`)
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(delRes.status, 200);

    const afterDel = await request(app)
      .get(`/api/v1/customers/${createdId}`)
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(afterDel.status, 404);
  });
});
