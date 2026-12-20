import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { resetMailerTransporter, setMailerTransporterOverride } from '../src/config/mailer.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/constants/rbac.js';
import {
  ContractRenewal,
  Customer,
  Deal,
  Invoice,
  RolePermission,
  User,
} from '../src/models/index.js';
import { hashPassword, signAccessToken } from '../src/utils/jwt.js';

const app = createApp();
let mongoServer;
const sentMails = [];
const users = {};
const tokens = {};
let accountA;
let accountB;
let dealA;
let dealB;
let invCurrent;
let invOver15;
let invOver75;
let invPaid;
let invUsd;
let ctrSoon;
let ctrLater;

function dateOffset(days) {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}

describe('Global Billing, AR Aging & Renewal Command Center', () => {
  before(async () => {
    setMailerTransporterOverride({
      sendMail: async (mail) => {
        sentMails.push(mail);
        return { messageId: `cc-${sentMails.length}`, envelope: mail };
      },
    });

    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());

    await Promise.all([
      User.syncIndexes(),
      Customer.syncIndexes(),
      Deal.syncIndexes(),
      Invoice.syncIndexes(),
      ContractRenewal.syncIndexes(),
    ]);

    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.findOneAndUpdate(
        { role },
        { role, permissions },
        { upsert: true, returnDocument: 'after' }
      );
    }

    const passwordHash = await hashPassword('StrongPass!2026');
    const defs = [
      ['admin', 'Admin', 'Riya', 'Admin', 'admin-cc@sosapient.test'],
      ['repA', 'Sales Executive', 'Aarav', 'RepA', 'repa-cc@sosapient.test'],
      ['repB', 'Sales Executive', 'Neha', 'RepB', 'repb-cc@sosapient.test'],
    ];
    for (const [key, role, first_name, last_name, email] of defs) {
      const doc = await User.create({
        first_name,
        last_name,
        email,
        password_hash: passwordHash,
        role,
        status: 'active',
        must_change_password: false,
      });
      users[key] = doc;
      tokens[key] = signAccessToken(doc);
    }

    accountA = await Customer.create({
      customer_code: 'CUS-CC-001',
      company_name: 'Meridian Logistics',
      normalized_company: 'meridian logistics',
      primary_contact_name: 'Karan Mehta',
      primary_email: 'finance@meridian.test',
      owner_id: users.repA._id,
    });
    accountB = await Customer.create({
      customer_code: 'CUS-CC-002',
      company_name: '=FormulaCorp',
      normalized_company: '=formulacorp',
      primary_contact_name: 'Priya Nair',
      primary_email: 'ap@formulacorp.test',
      owner_id: users.repB._id,
    });

    dealA = await Deal.create({
      deal_code: 'DL-CC-001',
      deal_title: 'Meridian Annual CRM',
      customer_id: accountA._id,
      company_name: accountA.company_name,
      contact_person: 'Karan Mehta',
      deal_value: 200000,
      currency: 'INR',
      pipeline_stage: 'Contract Sent',
      assigned_to: users.repA._id,
      created_by: users.repA._id,
    });

    dealB = await Deal.create({
      deal_code: 'DL-CC-002',
      deal_title: 'FormulaCorp USD Expansion',
      customer_id: accountB._id,
      company_name: accountB.company_name,
      contact_person: 'Priya Nair',
      deal_value: 12000,
      currency: 'USD',
      pipeline_stage: 'Negotiation',
      assigned_to: users.repB._id,
      created_by: users.repB._id,
    });

    invCurrent = await Invoice.create({
      invoice_number: 'INV-CC-1001',
      title: 'Current Retainer',
      deal_id: dealA._id,
      customer_id: accountA._id,
      owner_id: users.repA._id,
      company_name: accountA.company_name,
      recipient_name: 'Karan Mehta',
      recipient_email: 'finance@meridian.test',
      currency: 'INR',
      issue_date: dateOffset(-2),
      due_date: dateOffset(13),
      status: 'Sent',
      subtotal_amount: 100000,
      tax_rate_pct: 0,
      tax_amount: 0,
      total_amount: 100000,
      amount_paid: 0,
      balance_due: 100000,
      share_token: 'tok_cc_current_001',
      created_by: users.repA._id,
    });

    invOver15 = await Invoice.create({
      invoice_number: 'INV-CC-1002',
      title: 'Overdue 15 Days',
      deal_id: dealA._id,
      customer_id: accountA._id,
      owner_id: users.repA._id,
      company_name: accountA.company_name,
      recipient_name: 'Karan Mehta',
      recipient_email: 'finance@meridian.test',
      currency: 'INR',
      issue_date: dateOffset(-30),
      due_date: dateOffset(-15),
      status: 'Sent',
      subtotal_amount: 50000,
      tax_rate_pct: 0,
      tax_amount: 0,
      total_amount: 50000,
      amount_paid: 10000,
      balance_due: 40000,
      payments: [{ id: 'pay_cc_001', amount: 10000, paid_at: dateOffset(-10), method: 'Bank Transfer' }],
      share_token: 'tok_cc_over15_002',
      created_by: users.repA._id,
    });

    invOver75 = await Invoice.create({
      invoice_number: 'INV-CC-1003',
      title: 'Overdue 75 Days',
      deal_id: dealA._id,
      customer_id: accountA._id,
      owner_id: users.repA._id,
      company_name: accountA.company_name,
      recipient_name: 'Karan Mehta',
      recipient_email: 'finance@meridian.test',
      currency: 'INR',
      issue_date: dateOffset(-90),
      due_date: dateOffset(-75),
      status: 'Overdue',
      subtotal_amount: 30000,
      tax_rate_pct: 0,
      tax_amount: 0,
      total_amount: 30000,
      amount_paid: 0,
      balance_due: 30000,
      share_token: 'tok_cc_over75_003',
      created_by: users.repA._id,
    });

    invPaid = await Invoice.create({
      invoice_number: 'INV-CC-1004',
      title: 'Settled Implementation',
      deal_id: dealA._id,
      customer_id: accountA._id,
      owner_id: users.repA._id,
      company_name: accountA.company_name,
      recipient_name: 'Karan Mehta',
      recipient_email: 'finance@meridian.test',
      currency: 'INR',
      issue_date: dateOffset(-20),
      due_date: dateOffset(-5),
      paid_at: new Date(Date.now() - 10 * 86400000),
      status: 'Paid',
      subtotal_amount: 80000,
      tax_rate_pct: 0,
      tax_amount: 0,
      total_amount: 80000,
      amount_paid: 80000,
      balance_due: 0,
      payments: [{ id: 'pay_cc_002', amount: 80000, paid_at: dateOffset(-10), method: 'UPI' }],
      share_token: 'tok_cc_paid_004',
      created_by: users.repA._id,
    });

    invUsd = await Invoice.create({
      invoice_number: 'INV-CC-1005',
      title: '=SUM(A1:A2) Global Plan',
      deal_id: dealB._id,
      customer_id: accountB._id,
      owner_id: users.repB._id,
      company_name: accountB.company_name,
      recipient_name: 'Priya Nair',
      recipient_email: 'ap@formulacorp.test',
      currency: 'USD',
      issue_date: dateOffset(-40),
      due_date: dateOffset(-5),
      status: 'Overdue',
      subtotal_amount: 12000,
      tax_rate_pct: 0,
      tax_amount: 0,
      total_amount: 12000,
      amount_paid: 0,
      balance_due: 12000,
      share_token: 'tok_cc_usd_005',
      created_by: users.repB._id,
    });

    ctrSoon = await ContractRenewal.create({
      contract_number: 'CTR-CC-101',
      title: 'Meridian Platform License',
      deal_id: dealA._id,
      customer_id: accountA._id,
      owner_id: users.repA._id,
      company_name: accountA.company_name,
      currency: 'INR',
      contract_value: 200000,
      billing_cycle: 'Annual',
      start_date: dateOffset(-340),
      end_date: dateOffset(25),
      renewal_date: dateOffset(25),
      auto_renew: true,
      status: 'Active',
      created_by: users.repA._id,
    });

    ctrLater = await ContractRenewal.create({
      contract_number: 'CTR-CC-102',
      title: 'FormulaCorp USD License',
      deal_id: dealB._id,
      customer_id: accountB._id,
      owner_id: users.repB._id,
      company_name: accountB.company_name,
      currency: 'USD',
      contract_value: 15000,
      billing_cycle: 'Annual',
      start_date: dateOffset(-300),
      end_date: dateOffset(65),
      renewal_date: dateOffset(65),
      auto_renew: false,
      status: 'Active',
      created_by: users.repB._id,
    });
  });

  after(async () => {
    resetMailerTransporter();
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  it('computes accurate AR aging buckets, rollups, multi-currency totals, and renewal runway for Admin', async () => {
    const res = await request(app)
      .get('/api/v1/billing/overview?currency=INR')
      .set('Authorization', `Bearer ${tokens.admin}`);

    assert.equal(res.status, 200);
    const data = res.body.data;

    assert.deepEqual(data.currencies, ['INR', 'USD']);
    assert.equal(data.multiCurrencyTotals.length, 2);

    const byKey = Object.fromEntries(data.agingBuckets.map((b) => [b.key, b]));
    assert.equal(byKey.current.amount, 100000);
    assert.equal(byKey.days_1_30.amount, 40000);
    assert.equal(byKey.days_61_90.amount, 30000);

    assert.equal(data.summary.totalCollected, 90000);
    assert.equal(data.summary.totalOutstanding, 170000);
    assert.equal(data.summary.overdueAmount, 70000);
    assert.equal(data.summary.activeArr, 200000);
    assert.equal(data.summary.renewals30Count, 1);
    assert.equal(data.overdueAccounts.length, 1);
    assert.equal(data.overdueAccounts[0].overdueInvoiceIds.length, 2);
  });

  it('enforces RBAC ownership scoping on /overview for Sales Executives', async () => {
    const resA = await request(app)
      .get('/api/v1/billing/overview')
      .set('Authorization', `Bearer ${tokens.repA}`);
    assert.equal(resA.status, 200);
    assert.ok(resA.body.data.invoices.every((i) => i.currency === 'INR'));
    assert.equal(resA.body.data.contracts.length, 1);
    assert.equal(resA.body.data.contracts[0].contract_number, 'CTR-CC-101');
  });

  it('sends bulk payment reminders and skips paid/unauthorized invoices', async () => {
    const beforeMailCount = sentMails.length;
    const res = await request(app)
      .post('/api/v1/billing/invoices/bulk-remind')
      .set('Authorization', `Bearer ${tokens.repA}`)
      .send({
        invoice_ids: [String(invOver15._id), String(invPaid._id), String(invUsd._id)],
        custom_message: 'Friendly reminder regarding your open balance.',
      });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.succeeded.length, 1);
    assert.equal(res.body.data.skipped.length, 2);
    assert.ok(sentMails.length > beforeMailCount);
  });

  it('bulk voids open invoices while protecting paid invoices', async () => {
    const res = await request(app)
      .post('/api/v1/billing/invoices/bulk-void')
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({
        invoice_ids: [String(invCurrent._id), String(invPaid._id)],
        reason: 'Superseded by consolidated bill',
      });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.succeeded.length, 1);
    assert.equal(res.body.data.skipped.length, 1);

    const updatedCurrent = await Invoice.findById(invCurrent._id);
    assert.equal(updatedCurrent.status, 'Void');
    assert.equal(updatedCurrent.share_enabled, false);

    const stillPaid = await Invoice.findById(invPaid._id);
    assert.equal(stillPaid.status, 'Paid');
  });

  it('bulk spawns renewal deals and updates contract status in bulk', async () => {
    const spawnRes = await request(app)
      .post('/api/v1/billing/contracts/bulk-spawn-renewals')
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({ contract_ids: [String(ctrSoon._id), String(ctrLater._id)] });
    assert.equal(spawnRes.status, 200);
    assert.equal(spawnRes.body.data.succeeded.length, 2);

    const statusRes = await request(app)
      .post('/api/v1/billing/contracts/bulk-status')
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({ contract_ids: [String(ctrLater._id)], status: 'Upcoming Renewal' });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.body.data.succeeded[0].status, 'Upcoming Renewal');
  });

  it('exports formula-safe CSV for invoices and contracts', async () => {
    const invCsv = await request(app)
      .get('/api/v1/billing/invoices/export')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(invCsv.status, 200);
    assert.match(invCsv.headers['content-type'], /text\/csv/);
    assert.ok(invCsv.text.includes(`"'=SUM(A1:A2) Global Plan"`));
    assert.ok(invCsv.text.includes(`"'=FormulaCorp"`));

    const ctrCsv = await request(app)
      .get('/api/v1/billing/contracts/export')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(ctrCsv.status, 200);
    assert.match(ctrCsv.headers['content-type'], /text\/csv/);
    assert.ok(ctrCsv.text.includes('CTR-CC-101'));
  });

  it('restricts manual billing alert sweep to Admin/Manager roles', async () => {
    const denied = await request(app)
      .post('/api/v1/billing/alerts/run')
      .set('Authorization', `Bearer ${tokens.repA}`);
    assert.equal(denied.status, 403);

    const allowed = await request(app)
      .post('/api/v1/billing/alerts/run')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(allowed.status, 200);
    assert.equal(typeof allowed.body.data.overdueProcessed, 'number');
    assert.equal(typeof allowed.body.data.renewalsProcessed, 'number');
  });
});
