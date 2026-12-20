import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { io as createSocketClient } from 'socket.io-client';
import { createApp } from '../src/app.js';
import { resetMailerTransporter, setMailerTransporterOverride } from '../src/config/mailer.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/constants/rbac.js';
import {
  Activity,
  ContractRenewal,
  Customer,
  Deal,
  DealQuote,
  EmailLog,
  Invoice,
  Notification,
  RolePermission,
  User,
} from '../src/models/index.js';
import { closeSocketServer, initSocketServer } from '../src/realtime/socket.js';
import { processBillingAndRenewalReminders } from '../src/services/invoiceBilling.service.js';
import { hashPassword, signAccessToken } from '../src/utils/jwt.js';

const app = createApp();
let mongoServer;
let httpServer;
let socketBaseUrl;

const sentMails = [];
const users = {};
const tokens = {};
let accountDoc;
let dealDoc;
let overdueDealDoc;

function dateOffset(days) {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}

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

function waitForMatchingEvent(socket, eventName, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(eventName, handler);
      reject(new Error(`Timed out waiting for socket event: ${eventName}`));
    }, timeoutMs);
    function handler(payload) {
      if (predicate(payload)) {
        clearTimeout(timer);
        socket.off(eventName, handler);
        resolve(payload);
      }
    }
    socket.on(eventName, handler);
  });
}

describe('Quote-to-Invoice Billing, Payment Tracking & Contract Renewals', () => {
  before(async () => {
    setMailerTransporterOverride({
      sendMail: async (mail) => {
        sentMails.push(mail);
        return { messageId: `mock-inv-${sentMails.length}`, envelope: mail };
      },
    });

    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([
      User.syncIndexes(),
      Customer.syncIndexes(),
      Deal.syncIndexes(),
      DealQuote.syncIndexes(),
      Invoice.syncIndexes(),
      ContractRenewal.syncIndexes(),
    ]);

    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.findOneAndUpdate(
        { role },
        { role, permissions },
        { upsert: true, new: true }
      );
    }

    const pw = await hashPassword('Billing#2026');
    users.manager = await User.create({
      first_name: 'Kiran',
      last_name: 'Desai',
      username: 'kiran.bill.mgr',
      email: 'kiran.bill@sosapient.test',
      password_hash: pw,
      role: 'Manager',
      status: 'active',
      must_change_password: false,
      department: 'Finance',
      designation: 'Revenue Manager',
    });

    users.repA = await User.create({
      first_name: 'Arjun',
      last_name: 'Mehta',
      username: 'arjun.bill.rep',
      email: 'arjun.bill@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      manager_id: users.manager._id,
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Account Executive',
    });

    users.repB = await User.create({
      first_name: 'Sonia',
      last_name: 'Rao',
      username: 'sonia.bill.rep',
      email: 'sonia.bill@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      manager_id: users.manager._id,
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Account Executive',
    });

    tokens.manager = signAccessToken(users.manager);
    tokens.repA = signAccessToken(users.repA);
    tokens.repB = signAccessToken(users.repB);

    accountDoc = await Customer.create({
      customer_code: 'ACC-BL-01',
      company_name: 'Horizon Cloud Corp',
      normalized_company: 'horizon cloud corp',
      primary_contact_name: 'Vikram Shah',
      primary_email: 'vikram@horizoncloud.example',
      owner_id: users.repA._id,
      assigned_manager: users.manager._id,
      account_tier: 'Enterprise',
      account_status: 'Active',
    });

    dealDoc = await Deal.create({
      deal_code: 'DEAL-BL-01',
      deal_title: 'Horizon Annual Platform License',
      customer_id: accountDoc._id,
      company_name: 'Horizon Cloud Corp',
      contact_person: 'Vikram Shah',
      deal_value: 100000,
      currency: 'INR',
      pipeline_stage: 'Contract Sent',
      deal_status: 'Open',
      probability: 90,
      assigned_to: users.repA._id,
      assigned_manager: users.manager._id,
      created_by: users.repA._id,
    });

    overdueDealDoc = await Deal.create({
      deal_code: 'DEAL-BL-02',
      deal_title: 'Horizon Legacy Renewal',
      customer_id: accountDoc._id,
      company_name: 'Horizon Cloud Corp',
      contact_person: 'Vikram Shah',
      deal_value: 50000,
      currency: 'INR',
      pipeline_stage: 'Contract Sent',
      deal_status: 'Open',
      probability: 80,
      assigned_to: users.repA._id,
      assigned_manager: users.manager._id,
      created_by: users.repA._id,
    });

    httpServer = http.createServer(app);
    initSocketServer(httpServer);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    socketBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    resetMailerTransporter();
    await closeSocketServer();
    if (httpServer?.listening) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  it('auto-creates a Draft Invoice upon client proposal approval and supports manual quote-to-invoice conversion', async () => {
    const createQuoteRes = await request(app)
      .post('/api/v1/quotes')
      .set('Authorization', `Bearer ${tokens.repA}`)
      .send({
        deal_id: String(dealDoc._id),
        title: 'Horizon Master Proposal',
        recipient_name: 'Vikram Shah',
        recipient_email: 'vikram@horizoncloud.example',
        currency: 'INR',
        valid_until: dateOffset(14),
        discount_type: 'percent',
        discount_value: 0,
        tax_rate_pct: 18,
        line_items: [{ name: 'Platform Suite', quantity: 1, unit_price: 100000, discount_pct: 0 }],
      });
    assert.equal(createQuoteRes.status, 201);
    const quote = createQuoteRes.body.data.quote;
    assert.equal(quote.total_amount, 118000);

    // Client approves proposal -> triggers auto-draft Invoice creation
    const approveRes = await request(app)
      .post(`/api/v1/public/proposals/${quote.share_token}/decision`)
      .send({
        decision: 'approve',
        signer_name: 'Vikram Shah',
        signer_email: 'vikram@horizoncloud.example',
        note: 'Approved for Q4 billing',
      });
    assert.equal(approveRes.status, 200);
    assert.equal(approveRes.body.data.status, 'Approved');

    const autoDraft = await Invoice.findOne({ quote_id: quote.id }).lean();
    assert.ok(autoDraft, 'Expected a Draft invoice to be auto-created upon quote approval');
    assert.equal(autoDraft.status, 'Draft');
    assert.equal(autoDraft.total_amount, 118000);
    assert.equal(autoDraft.balance_due, 118000);

    // RBAC check: repB cannot view repA's invoice
    const denied = await request(app)
      .get(`/api/v1/billing/invoices/${autoDraft._id}`)
      .set('Authorization', `Bearer ${tokens.repB}`);
    assert.equal(denied.status, 403);

    // Manual conversion endpoint also works cleanly
    const manualRes = await request(app)
      .post(`/api/v1/billing/invoices/from-quote/${quote.id}`)
      .set('Authorization', `Bearer ${tokens.repA}`)
      .send({ payment_terms: 'Net 30' });
    assert.equal(manualRes.status, 201);
    assert.equal(manualRes.body.data.invoice.payment_terms, 'Net 30');
    assert.equal(manualRes.body.data.invoice.total_amount, 118000);
  });

  it('dispatches invoice email, tracks public view, records partial & final payments, marks Deal Closed Won, and creates ContractRenewal', async () => {
    const sock = await connectClient(tokens.repA);
    try {
      const createRes = await request(app)
        .post('/api/v1/billing/invoices')
        .set('Authorization', `Bearer ${tokens.repA}`)
        .send({
          deal_id: String(dealDoc._id),
          title: 'Horizon Enterprise Settlement Invoice',
          recipient_name: 'Vikram Shah',
          recipient_email: 'vikram@horizoncloud.example',
          currency: 'INR',
          payment_terms: 'Net 15',
          tax_rate_pct: 18,
          line_items: [{ name: 'Annual Enterprise Seat Pack', quantity: 1, unit_price: 100000, discount_pct: 0 }],
        });
      assert.equal(createRes.status, 201);
      const invoice = createRes.body.data.invoice;
      assert.equal(invoice.total_amount, 118000);

      // Dispatch invoice link email
      const sendRes = await request(app)
        .post(`/api/v1/billing/invoices/${invoice.id}/send`)
        .set('Authorization', `Bearer ${tokens.repA}`)
        .send({ custom_message: 'Please remit via NEFT/RTGS.' });
      assert.equal(sendRes.status, 200);
      assert.equal(sendRes.body.data.invoice.status, 'Sent');
      assert.match(sentMails[sentMails.length - 1].html, new RegExp(invoice.share_token));

      // Public invoice view tracking
      const viewEvt = waitForMatchingEvent(
        sock,
        'invoice:sync',
        (p) => p.invoiceId === invoice.id && p.action === 'viewed'
      );
      const pubRes = await request(app).get(`/api/v1/public/invoices/${invoice.share_token}`);
      assert.equal(pubRes.status, 200);
      assert.equal(pubRes.body.data.status, 'Viewed');
      assert.equal(pubRes.body.data.share_token, undefined);
      await viewEvt;

      const viewNotif = await Notification.findOne({
        user_id: users.repA._id,
        event_type: 'INVOICE_VIEWED',
        'metadata.invoiceId': invoice.id,
      }).lean();
      assert.ok(viewNotif);

      // Overpayment must be rejected with 400
      const overpayRes = await request(app)
        .post(`/api/v1/billing/invoices/${invoice.id}/payments`)
        .set('Authorization', `Bearer ${tokens.repA}`)
        .send({ amount: 200000, method: 'Bank Transfer' });
      assert.equal(overpayRes.status, 400);

      // Partial payment
      const partialRes = await request(app)
        .post(`/api/v1/billing/invoices/${invoice.id}/payments`)
        .set('Authorization', `Bearer ${tokens.repA}`)
        .send({
          amount: 50000,
          method: 'UPI',
          reference: 'UPI-1001',
          send_receipt: true,
        });
      assert.equal(partialRes.status, 200);
      assert.equal(partialRes.body.data.invoice.status, 'Partially Paid');
      assert.equal(partialRes.body.data.invoice.amount_paid, 50000);
      assert.equal(partialRes.body.data.invoice.balance_due, 68000);

      // Verify receipt EmailLog was recorded
      const partialReceiptLog = await EmailLog.findOne({
        customer_id: accountDoc._id,
        template_name: 'Partial Payment Receipt',
      }).lean();
      assert.ok(partialReceiptLog);

      // Final settlement -> Deal Closed Won + ContractRenewal created
      const paidEvt = waitForMatchingEvent(
        sock,
        'invoice:sync',
        (p) => p.invoiceId === invoice.id && p.action === 'paid'
      );
      const finalRes = await request(app)
        .post(`/api/v1/billing/invoices/${invoice.id}/payments`)
        .set('Authorization', `Bearer ${tokens.repA}`)
        .send({
          amount: 68000,
          method: 'Bank Transfer',
          reference: 'UTR-9988',
          send_receipt: true,
          create_renewal: true,
          billing_cycle: 'Annual',
        });
      assert.equal(finalRes.status, 200);
      assert.equal(finalRes.body.data.invoice.status, 'Paid');
      assert.equal(finalRes.body.data.invoice.balance_due, 0);
      assert.ok(finalRes.body.data.contract, 'Expected ContractRenewal to be auto-created');
      await paidEvt;

      // Deal auto-advanced to Closed Won
      const wonDeal = await Deal.findById(dealDoc._id).lean();
      assert.equal(wonDeal.pipeline_stage, 'Closed Won');
      assert.equal(wonDeal.deal_status, 'Won');

      // Paid invoice cannot be edited or voided
      const lockedEdit = await request(app)
        .patch(`/api/v1/billing/invoices/${invoice.id}`)
        .set('Authorization', `Bearer ${tokens.repA}`)
        .send({ title: 'Attempted Tamper' });
      assert.equal(lockedEdit.status, 400);

      const lockedVoid = await request(app)
        .post(`/api/v1/billing/invoices/${invoice.id}/void`)
        .set('Authorization', `Bearer ${tokens.repA}`)
        .send({ reason: 'Should fail' });
      assert.equal(lockedVoid.status, 400);
    } finally {
      sock.close();
    }
  });

  it('runs idempotent overdue invoice & contract renewal reminder sweeps and spawns linked renewal deals', async () => {
    // Seed an overdue sent invoice
    const overdueInv = await Invoice.create({
      invoice_number: 'INV-OVERDUE-77',
      title: 'Overdue Q3 Maintenance',
      deal_id: overdueDealDoc._id,
      customer_id: accountDoc._id,
      owner_id: users.repA._id,
      assigned_manager: users.manager._id,
      company_name: 'Horizon Cloud Corp',
      recipient_name: 'Vikram Shah',
      recipient_email: 'vikram@horizoncloud.example',
      issue_date: '2025-01-01',
      due_date: '2025-01-16',
      status: 'Sent',
      line_items: [{ name: 'Maintenance', quantity: 1, unit_price: 50000, discount_pct: 0, line_total: 50000 }],
      subtotal_amount: 50000,
      total_amount: 50000,
      amount_paid: 0,
      balance_due: 50000,
      share_token: 'overdue_invoice_share_token_check_77',
      share_enabled: true,
    });

    // Seed an upcoming renewal contract due within 12 days
    const upcomingCtr = await ContractRenewal.create({
      contract_number: 'CTR-UPCOMING-55',
      title: 'Horizon Legacy SLA',
      customer_id: accountDoc._id,
      deal_id: overdueDealDoc._id,
      owner_id: users.repA._id,
      assigned_manager: users.manager._id,
      company_name: 'Horizon Cloud Corp',
      contact_name: 'Vikram Shah',
      contact_email: 'vikram@horizoncloud.example',
      contract_value: 50000,
      billing_cycle: 'Annual',
      start_date: dateOffset(-353),
      end_date: dateOffset(12),
      renewal_date: dateOffset(12),
      status: 'Active',
      reminder_stage: 'none',
    });

    const firstSweep = await processBillingAndRenewalReminders({ limit: 25 });
    assert.equal(firstSweep.overdueProcessed, 1);
    assert.equal(firstSweep.renewalsProcessed, 1);

    const refreshedInv = await Invoice.findById(overdueInv._id).lean();
    assert.equal(refreshedInv.status, 'Overdue');
    assert.ok(refreshedInv.auto_overdue_notified_at);

    const refreshedCtr = await ContractRenewal.findById(upcomingCtr._id).lean();
    assert.equal(refreshedCtr.status, 'Upcoming Renewal');
    assert.equal(refreshedCtr.reminder_stage, '14d');

    // Second sweep must be idempotent
    const secondSweep = await processBillingAndRenewalReminders({ limit: 25 });
    assert.equal(secondSweep.overdueProcessed, 0);
    assert.equal(secondSweep.renewalsProcessed, 0);

    // 1-click spawn renewal deal
    const spawnRes = await request(app)
      .post(`/api/v1/billing/contracts/${upcomingCtr._id}/spawn-renewal`)
      .set('Authorization', `Bearer ${tokens.repA}`);
    assert.equal(spawnRes.status, 200);
    assert.equal(spawnRes.body.data.contract.status, 'Renewal In Progress');
    assert.equal(spawnRes.body.data.alreadyExisted, false);
    assert.ok(spawnRes.body.data.deal.id);

    const activity = await Activity.findOne({
      deal_id: spawnRes.body.data.deal.id,
      title: new RegExp(upcomingCtr.contract_number),
    }).lean();
    assert.ok(activity);
  });
});
