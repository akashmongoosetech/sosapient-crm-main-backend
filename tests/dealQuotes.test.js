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
  Customer,
  Deal,
  DealQuote,
  EmailLog,
  Lead,
  Notification,
  RolePermission,
  User,
} from '../src/models/index.js';
import { closeSocketServer, initSocketServer } from '../src/realtime/socket.js';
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
let secondDealDoc;

function futureDateStr(daysAhead = 14) {
  return new Date(Date.now() + daysAhead * 86400000).toISOString().slice(0, 10);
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

describe('Deal Quotes, Proposals & Client Approval Links', () => {
  before(async () => {
    setMailerTransporterOverride({
      sendMail: async (mail) => {
        sentMails.push(mail);
        return { messageId: `mock-qt-${sentMails.length}`, envelope: mail };
      },
    });

    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([
      User.syncIndexes(),
      Customer.syncIndexes(),
      Deal.syncIndexes(),
      Lead.syncIndexes(),
      DealQuote.syncIndexes(),
    ]);

    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.findOneAndUpdate(
        { role },
        { role, permissions },
        { upsert: true, new: true }
      );
    }

    const pw = await hashPassword('Quote#2026');
    users.manager = await User.create({
      first_name: 'Neha',
      last_name: 'Kapoor',
      username: 'neha.qt.mgr',
      email: 'neha.qt@sosapient.test',
      password_hash: pw,
      role: 'Manager',
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Sales Manager',
    });

    users.repA = await User.create({
      first_name: 'Rohan',
      last_name: 'Verma',
      username: 'rohan.qt.rep',
      email: 'rohan.qt@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      manager_id: users.manager._id,
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Account Executive',
    });

    users.repB = await User.create({
      first_name: 'Meera',
      last_name: 'Nair',
      username: 'meera.qt.rep',
      email: 'meera.qt@sosapient.test',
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
      customer_code: 'ACC-QT-01',
      company_name: 'Apex Fintech Systems',
      normalized_company: 'apex fintech systems',
      primary_contact_name: 'Priya Nair',
      primary_email: 'priya@apexfintech.example',
      owner_id: users.repA._id,
      assigned_manager: users.manager._id,
      account_tier: 'Enterprise',
      account_status: 'Active',
    });

    dealDoc = await Deal.create({
      deal_code: 'DEAL-QT-01',
      deal_title: 'Apex Enterprise CRM Rollout',
      customer_id: accountDoc._id,
      company_name: 'Apex Fintech Systems',
      contact_person: 'Priya Nair',
      deal_value: 50000,
      currency: 'INR',
      pipeline_stage: 'Qualification',
      deal_status: 'Open',
      probability: 25,
      assigned_to: users.repA._id,
      assigned_manager: users.manager._id,
      created_by: users.repA._id,
    });

    secondDealDoc = await Deal.create({
      deal_code: 'DEAL-QT-02',
      deal_title: 'Apex AI Analytics Add-on',
      customer_id: accountDoc._id,
      company_name: 'Apex Fintech Systems',
      contact_person: 'Priya Nair',
      deal_value: 30000,
      currency: 'INR',
      pipeline_stage: 'Negotiation',
      deal_status: 'Open',
      probability: 75,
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

  it('computes authoritative server-side line totals, discounts, taxes, and enforces RBAC scoping', async () => {
    const createRes = await request(app)
      .post('/api/v1/quotes')
      .set('Authorization', `Bearer ${tokens.repA}`)
      .send({
        deal_id: String(dealDoc._id),
        title: 'Phase 1 Commercial Quote',
        recipient_name: 'Priya Nair',
        recipient_email: 'priya@apexfintech.example',
        currency: 'INR',
        valid_until: futureDateStr(14),
        discount_type: 'percent',
        discount_value: 10,
        tax_rate_pct: 18,
        sync_deal_value: true,
        line_items: [
          { name: 'CRM Licenses', quantity: 10, unit_price: 5000, discount_pct: 0 },
          { name: 'Onboarding Setup', quantity: 1, unit_price: 10000, discount_pct: 0 },
        ],
      });

    assert.equal(createRes.status, 201);
    const quote = createRes.body.data.quote;
    assert.equal(quote.status, 'Draft');
    // Subtotal = 60,000; 10% discount = 6,000; taxable = 54,000; 18% tax = 9,720; total = 63,720
    assert.equal(quote.subtotal_amount, 60000);
    assert.equal(quote.discount_amount, 6000);
    assert.equal(quote.tax_amount, 9720);
    assert.equal(quote.total_amount, 63720);
    assert.ok(quote.share_token.length >= 16);

    // Other rep (repB) should not access repA's quote
    const deniedRes = await request(app)
      .get(`/api/v1/quotes/${quote.id}`)
      .set('Authorization', `Bearer ${tokens.repB}`);
    assert.equal(deniedRes.status, 403);

    // Manager should see quote via team scope
    const mgrListRes = await request(app)
      .get(`/api/v1/quotes?customer_id=${accountDoc._id}`)
      .set('Authorization', `Bearer ${tokens.manager}`);
    assert.equal(mgrListRes.status, 200);
    assert.ok(mgrListRes.body.data.items.some((q) => q.id === quote.id));
  });

  it('dispatches proposal email link, syncs early-stage Deal value & stage, and logs public view + client approval automation', async () => {
    const clientSock = await connectClient(tokens.repA);
    try {
      const createRes = await request(app)
        .post('/api/v1/quotes')
        .set('Authorization', `Bearer ${tokens.repA}`)
        .send({
          deal_id: String(dealDoc._id),
          title: 'Apex Master Rollout Agreement',
          recipient_name: 'Priya Nair',
          recipient_email: 'priya@apexfintech.example',
          currency: 'INR',
          valid_until: futureDateStr(20),
          discount_type: 'flat',
          discount_value: 5000,
          tax_rate_pct: 18,
          sync_deal_value: true,
          line_items: [{ name: 'Enterprise Platform', quantity: 1, unit_price: 105000, discount_pct: 0 }],
        });
      assert.equal(createRes.status, 201);
      const quoteId = createRes.body.data.quote.id;
      const shareToken = createRes.body.data.quote.share_token;
      // Taxable = 100,000 + 18% = 118,000
      assert.equal(createRes.body.data.quote.total_amount, 118000);

      const mailCountBeforeSend = sentMails.length;
      const sendRes = await request(app)
        .post(`/api/v1/quotes/${quoteId}/send`)
        .set('Authorization', `Bearer ${tokens.repA}`)
        .send({ custom_message: 'Please review and sign by Friday.' });
      assert.equal(sendRes.status, 200);
      assert.equal(sendRes.body.data.quote.status, 'Sent');
      assert.equal(sentMails.length, mailCountBeforeSend + 1);
      assert.equal(sentMails[sentMails.length - 1].to, 'priya@apexfintech.example');
      assert.match(sentMails[sentMails.length - 1].html, new RegExp(shareToken));

      // Verify Deal updated to Proposal stage & 118,000 value
      const syncedDealAfterSend = await Deal.findById(dealDoc._id).lean();
      assert.equal(syncedDealAfterSend.pipeline_stage, 'Proposal');
      assert.equal(syncedDealAfterSend.deal_value, 118000);

      // Client opens public proposal link -> records first view + activity + owner email + notification
      const viewSocketPromise = waitForMatchingEvent(
        clientSock,
        'quote:sync',
        (p) => p.quoteId === quoteId && p.action === 'viewed'
      );
      const publicGetRes = await request(app).get(`/api/v1/public/proposals/${shareToken}`);
      assert.equal(publicGetRes.status, 200);
      assert.equal(publicGetRes.body.data.status, 'Viewed');
      assert.equal(publicGetRes.body.data.share_token, undefined); // Sensitive internal token not duplicated unnecessarily
      await viewSocketPromise;

      const viewNotif = await Notification.findOne({
        user_id: users.repA._id,
        event_type: 'PROPOSAL_VIEWED',
        'metadata.quoteId': quoteId,
      }).lean();
      assert.ok(viewNotif);

      // Client signs & approves proposal
      const approvedSocketPromise = waitForMatchingEvent(
        clientSock,
        'quote:sync',
        (p) => p.quoteId === quoteId && p.action === 'approved'
      );
      const approveRes = await request(app)
        .post(`/api/v1/public/proposals/${shareToken}/decision`)
        .send({
          decision: 'approve',
          signer_name: 'Priya Nair',
          signer_email: 'priya@apexfintech.example',
          note: 'PO-9921 approved by procurement',
        });
      assert.equal(approveRes.status, 200);
      assert.equal(approveRes.body.data.status, 'Approved');
      await approvedSocketPromise;

      // Verify Deal auto-advanced to Contract Sent and note synced to Deal & Account
      const dealAfterApprove = await Deal.findById(dealDoc._id).lean();
      assert.equal(dealAfterApprove.pipeline_stage, 'Contract Sent');
      assert.ok(dealAfterApprove.notes.some((n) => /PO-9921/.test(n.text)));

      const customerAfterApprove = await Customer.findById(accountDoc._id).lean();
      assert.ok(customerAfterApprove.notes.some((n) => /PO-9921/.test(n.text)));

      // Verify Activity & EmailLog & Owner Notification
      const approvedActivity = await Activity.findOne({
        deal_id: dealDoc._id,
        title: new RegExp(`Proposal Approved & Signed: ${createRes.body.data.quote.quote_number}`),
      }).lean();
      assert.ok(approvedActivity);

      const confirmationEmail = await EmailLog.findOne({
        customer_id: accountDoc._id,
        template_name: 'Proposal Approval Confirmation',
      }).lean();
      assert.ok(confirmationEmail);

      // Approved quote cannot be edited or double-signed
      const lockedPatchRes = await request(app)
        .patch(`/api/v1/quotes/${quoteId}`)
        .set('Authorization', `Bearer ${tokens.repA}`)
        .send({ title: 'Tampered Title' });
      assert.equal(lockedPatchRes.status, 400);

      const duplicateDecisionRes = await request(app)
        .post(`/api/v1/public/proposals/${shareToken}/decision`)
        .send({
          decision: 'decline',
          signer_name: 'Priya Nair',
          signer_email: 'priya@apexfintech.example',
          note: 'Duplicate click',
        });
      assert.equal(duplicateDecisionRes.status, 409);
    } finally {
      clientSock.close();
    }
  });

  it('handles client revision/decline feedback and blocks expired proposal actions', async () => {
    const createRes = await request(app)
      .post('/api/v1/quotes')
      .set('Authorization', `Bearer ${tokens.repA}`)
      .send({
        deal_id: String(secondDealDoc._id),
        title: 'AI Analytics Annual Add-on',
        recipient_name: 'Priya Nair',
        recipient_email: 'priya@apexfintech.example',
        valid_until: futureDateStr(7),
        line_items: [{ name: 'AI Pack', quantity: 1, unit_price: 25000, discount_pct: 0 }],
      });
    assert.equal(createRes.status, 201);
    const quoteId = createRes.body.data.quote.id;
    const token = createRes.body.data.quote.share_token;

    const declineRes = await request(app)
      .post(`/api/v1/public/proposals/${token}/decision`)
      .send({
        decision: 'decline',
        signer_name: 'Priya Nair',
        signer_email: 'priya@apexfintech.example',
        note: 'Need monthly billing option before signing',
      });
    assert.equal(declineRes.status, 200);
    assert.equal(declineRes.body.data.status, 'Declined');
    assert.equal(declineRes.body.data.decline_reason, 'Need monthly billing option before signing');

    // Test expired proposal blocking
    const expiredQuote = await DealQuote.create({
      quote_number: 'QT-EXPIRED-99',
      title: 'Expired Historical Quote',
      deal_id: secondDealDoc._id,
      customer_id: accountDoc._id,
      owner_id: users.repA._id,
      assigned_manager: users.manager._id,
      company_name: 'Apex Fintech Systems',
      recipient_name: 'Priya Nair',
      recipient_email: 'priya@apexfintech.example',
      valid_until: '2020-01-01',
      status: 'Sent',
      share_token: 'expired_proposal_token_check_123',
      share_enabled: true,
      line_items: [{ name: 'Legacy Pack', quantity: 1, unit_price: 10000, discount_pct: 0, line_total: 10000 }],
      subtotal_amount: 10000,
      discount_amount: 0,
      tax_rate_pct: 0,
      tax_amount: 0,
      total_amount: 10000,
    });

    const expiredDecision = await request(app)
      .post(`/api/v1/public/proposals/${expiredQuote.share_token}/decision`)
      .send({
        decision: 'approve',
        signer_name: 'Priya Nair',
        signer_email: 'priya@apexfintech.example',
      });
    assert.equal(expiredDecision.status, 400);
    assert.match(expiredDecision.body.error, /expired/i);

    // Cleanup quote check still lists under deal
    const listRes = await request(app)
      .get(`/api/v1/quotes?deal_id=${secondDealDoc._id}`)
      .set('Authorization', `Bearer ${tokens.repA}`);
    assert.equal(listRes.status, 200);
    assert.ok(listRes.body.data.items.some((q) => q.id === quoteId && q.status === 'Declined'));
  });
});
