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
  EmailLog,
  EmailTemplate,
  Lead,
  RolePermission,
  User,
} from '../src/models/index.js';
import { closeSocketServer, initSocketServer } from '../src/realtime/socket.js';
import { hashPassword, signAccessToken } from '../src/utils/jwt.js';

const app = createApp();
let mongoServer;
let httpServer;
let socketBaseUrl;

const users = {};
const tokens = {};
let accountDoc;
let leadDoc;
let dealDoc;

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

describe('Automated Timeline Sync API & Real-Time Events', () => {
  before(async () => {
    setMailerTransporterOverride({
      sendMail: async (mail) => ({ messageId: `mock-${Date.now()}`, envelope: mail }),
    });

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

    const pw = await hashPassword('Timeline#2026');
    users.admin = await User.create({
      first_name: 'Aria',
      last_name: 'Patel',
      username: 'aria.ts.admin',
      email: 'aria.ts@sosapient.test',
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
      username: 'karan.ts.mgr',
      email: 'karan.ts@sosapient.test',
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
      username: 'nia.ts.exec',
      email: 'nia.ts@sosapient.test',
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
      username: 'omar.ts.exec',
      email: 'omar.ts@sosapient.test',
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
      username: 'sana.ts.hr',
      email: 'sana.ts@sosapient.test',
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

    accountDoc = await Customer.create({
      customer_code: 'CUS-7701',
      company_name: 'Helios Orbital Corp',
      normalized_company: 'helios orbital corp',
      primary_contact_name: 'Elena Vance',
      primary_email: 'elena@heliosorbital.io',
      phone: '+1 415-800-9911',
      industry: 'Aerospace',
      account_tier: 'Enterprise',
      account_status: 'Expansion',
      owner_id: users.exec1._id,
      assigned_manager: users.manager._id,
      notes: [
        {
          id: 'cnote-initial-1',
          text: 'Initial account alignment call completed with VP Engineering.',
          author: 'Nia Sharma',
          author_id: users.exec1._id,
          created_at: new Date('2026-04-01T10:00:00.000Z').toISOString(),
        },
      ],
    });

    leadDoc = await Lead.create({
      lead_code: 'LD-7701',
      first_name: 'Elena',
      last_name: 'Vance',
      email: 'elena@heliosorbital.io',
      phone: '+1 415-800-9911',
      company_name: 'Helios Orbital Corp',
      customer_id: accountDoc._id,
      lead_status: 'Qualified',
      priority: 'High',
      assigned_to: users.exec1._id,
      assigned_manager: users.manager._id,
      created_by: users.exec1._id,
    });

    dealDoc = await Deal.create({
      deal_code: 'DL-7701',
      deal_title: 'Helios Telemetry Platform Expansion',
      lead_id: leadDoc._id,
      customer_id: accountDoc._id,
      company_name: 'Helios Orbital Corp',
      contact_person: 'Elena Vance',
      deal_value: 240000,
      pipeline_stage: 'Proposal',
      deal_status: 'Open',
      health_status: 'On Track',
      probability: 65,
      expected_closing_date: '2026-06-30',
      assigned_to: users.exec1._id,
      assigned_manager: users.manager._id,
      created_by: users.exec1._id,
      notes: [
        {
          id: 'dnote-initial-1',
          text: 'Security questionnaire approved by CISO; legal redlines pending.',
          author: 'Nia Sharma',
          created_at: new Date('2026-04-05T15:30:00.000Z').toISOString(),
        },
      ],
    });

    leadDoc.converted_deal_id = dealDoc._id;
    await leadDoc.save();

    // Seed EmailLog + duplicate Activity('Email') + Scheduled Phone Call + Completed Follow-up + Meeting Activity
    await EmailLog.create({
      lead_id: leadDoc._id,
      customer_id: accountDoc._id,
      contact_name: 'Elena Vance',
      company_name: 'Helios Orbital Corp',
      recipient_email: 'elena@heliosorbital.io',
      subject: 'Updated Multi-Year Proposal & SLA Schedule',
      body: 'Sharing the revised multi-year enterprise proposal ahead of Thursday review.',
      direction: 'Outbound',
      status: 'Sent',
      sent_by: users.exec1._id,
      sent_at: new Date('2026-04-06T09:15:00.000Z'),
    });

    await Activity.create([
      {
        activity_type: 'Email',
        title: 'Sent Email: Updated Multi-Year Proposal & SLA Schedule',
        description: 'Duplicate email activity mirror that must be excluded from timelineSync',
        lead_id: leadDoc._id,
        deal_id: dealDoc._id,
        assigned_to: users.exec1._id,
        due_date: '2026-04-06',
        status: 'Completed',
        priority: 'Medium',
        created_by: users.exec1._id,
      },
      {
        activity_type: 'Phone Call',
        title: 'Executive Pricing & Procurement Sync Call',
        description: 'Confirm procurement sign-off timeline with Elena.',
        deal_id: dealDoc._id,
        lead_id: leadDoc._id,
        assigned_to: users.exec1._id,
        due_date: '2026-04-20',
        status: 'Scheduled',
        priority: 'High',
        created_by: users.exec1._id,
      },
      {
        activity_type: 'Follow-up',
        title: 'Quick Follow-up on Procurement Portal Access',
        description: 'Verified vendor onboarding ticket.',
        deal_id: dealDoc._id,
        assigned_to: users.exec1._id,
        due_date: '2026-04-04',
        status: 'Completed',
        outcome: 'Vendor ticket issued',
        priority: 'Medium',
        created_by: users.exec1._id,
      },
      {
        activity_type: 'Meeting',
        title: 'Architecture Deep-Dive Review',
        description: 'Reviewed telemetry ingestion latency and SOC2 controls.',
        deal_id: dealDoc._id,
        assigned_to: users.exec1._id,
        due_date: '2026-04-03',
        status: 'Completed',
        outcome: 'Architecture approved',
        priority: 'High',
        created_by: users.exec1._id,
      },
    ]);

    httpServer = http.createServer(app);
    initSocketServer(httpServer);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    socketBaseUrl = `http://127.0.0.1:${httpServer.address().port}`;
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

  it('aggregates emails, scheduled calls, and meeting notes on Deal detail & /deals/:id/timeline without duplicating Email activities', async () => {
    const detailRes = await request(app)
      .get(`/api/v1/deals/${dealDoc._id}`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .expect(200);

    const sync = detailRes.body.data.timelineSync;
    assert.ok(sync);
    assert.equal(sync.syncMode, 'realtime');
    assert.equal(sync.counts.emails, 1);
    assert.equal(sync.counts.scheduledCalls, 2);
    assert.equal(sync.counts.upcomingCalls, 1);
    // 1 Meeting activity + 1 deal note + 1 customer note = 3 meetingNotes
    assert.equal(sync.counts.meetingNotes, 3);
    assert.equal(sync.counts.total, 6);

    // Ensure duplicate Activity('Email') was skipped
    assert.equal(
      sync.items.some((item) => item.source_type === 'activity' && item.subtype === 'Email'),
      false
    );

    // Verify newest-first chronological sort
    for (let i = 1; i < sync.items.length; i += 1) {
      assert.ok(
        new Date(sync.items[i - 1].timestamp).getTime() >=
          new Date(sync.items[i].timestamp).getTime()
      );
    }

    const endpointRes = await request(app)
      .get(`/api/v1/deals/${dealDoc._id}/timeline`)
      .set('Authorization', `Bearer ${tokens.manager}`)
      .expect(200);

    assert.equal(endpointRes.body.data.counts.total, 6);
  });

  it('aggregates timelineSync on Account detail & /customers/:id/timeline and enforces RBAC scoping', async () => {
    const res = await request(app)
      .get(`/api/v1/customers/${accountDoc._id}/timeline`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .expect(200);

    const sync = res.body.data;
    assert.equal(sync.counts.emails, 1);
    assert.equal(sync.counts.scheduledCalls, 2);
    assert.equal(sync.counts.upcomingCalls, 1);
    assert.equal(sync.counts.meetingNotes, 3);
    assert.equal(sync.counts.total, 6);

    // Account 360 detail endpoint also includes timelineSync
    const detailRes = await request(app)
      .get(`/api/v1/customers/${accountDoc._id}`)
      .set('Authorization', `Bearer ${tokens.admin}`)
      .expect(200);
    assert.equal(detailRes.body.data.timelineSync.counts.total, 6);

    // Unrelated Sales Executive & HR must be rejected
    await request(app)
      .get(`/api/v1/customers/${accountDoc._id}/timeline`)
      .set('Authorization', `Bearer ${tokens.exec2}`)
      .expect(403);

    await request(app)
      .get(`/api/v1/customers/${accountDoc._id}/timeline`)
      .set('Authorization', `Bearer ${tokens.hr}`)
      .expect(403);

    await request(app)
      .get(`/api/v1/deals/${dealDoc._id}/timeline`)
      .set('Authorization', `Bearer ${tokens.exec2}`)
      .expect(403);
  });

  it('validates and logs Deal meeting notes via POST /deals/:id/notes and reflects them on both Deal and Account timelines', async () => {
    await request(app)
      .post(`/api/v1/deals/${dealDoc._id}/notes`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .send({ text: 'a' })
      .expect(400);

    await request(app)
      .post(`/api/v1/deals/${dealDoc._id}/notes`)
      .set('Authorization', `Bearer ${tokens.exec2}`)
      .send({ text: 'Unauthorized note attempt on another executive deal.' })
      .expect(403);

    const createRes = await request(app)
      .post(`/api/v1/deals/${dealDoc._id}/notes`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .send({
        text: 'Confirmed MSA redlines with General Counsel; signature target Friday.',
      })
      .expect(201);

    assert.match(createRes.body.data.text, /MSA redlines/);

    const [dealTlRes, accountTlRes] = await Promise.all([
      request(app)
        .get(`/api/v1/deals/${dealDoc._id}/timeline`)
        .set('Authorization', `Bearer ${tokens.exec1}`)
        .expect(200),
      request(app)
        .get(`/api/v1/customers/${accountDoc._id}/timeline`)
        .set('Authorization', `Bearer ${tokens.exec1}`)
        .expect(200),
    ]);

    assert.equal(dealTlRes.body.data.counts.meetingNotes, 4);
    assert.equal(accountTlRes.body.data.counts.meetingNotes, 4);
    assert.ok(
      dealTlRes.body.data.items.some(
        (i) => i.category === 'meeting_note' && i.body.includes('MSA redlines')
      )
    );
    assert.ok(
      accountTlRes.body.data.items.some(
        (i) => i.category === 'meeting_note' && i.body.includes('MSA redlines')
      )
    );
  });

  it('emits real-time timeline:sync WebSocket events on deal notes, scheduled calls, and outbound emails', async () => {
    const socket = await connectClient(tokens.exec1);
    try {
      // 1. Deal Meeting Note triggers timeline:sync
      const notePromise = waitForMatchingEvent(
        socket,
        'timeline:sync',
        (p) => p.dealId === String(dealDoc._id) && p.action === 'note_added'
      );
      await request(app)
        .post(`/api/v1/deals/${dealDoc._id}/notes`)
        .set('Authorization', `Bearer ${tokens.exec1}`)
        .send({ text: 'Real-time note capture from executive sponsor call.' })
        .expect(201);
      const noteEvt = await notePromise;
      assert.equal(noteEvt.category, 'meeting_note');

      // 2. Scheduling a Phone Call activity triggers timeline:sync
      const callPromise = waitForMatchingEvent(
        socket,
        'timeline:sync',
        (p) => p.dealId === String(dealDoc._id) && p.action === 'activity_created'
      );
      await request(app)
        .post('/api/v1/activities')
        .set('Authorization', `Bearer ${tokens.exec1}`)
        .send({
          activity_type: 'Phone Call',
          title: 'Final Procurement Check-In Call',
          description: 'Walk through invoice PO instructions.',
          deal_id: String(dealDoc._id),
          due_date: '2026-04-24',
          priority: 'High',
          status: 'Scheduled',
        })
        .expect(201);
      const callEvt = await callPromise;
      assert.equal(callEvt.category, 'call');

      // 3. Sending an Email triggers timeline:sync & appears on timeline without duplicate Activity('Email')
      const emailPromise = waitForMatchingEvent(
        socket,
        'timeline:sync',
        (p) => p.leadId === String(leadDoc._id) && p.action === 'email_sent'
      );
      await request(app)
        .post('/api/v1/emails/send')
        .set('Authorization', `Bearer ${tokens.exec1}`)
        .send({
          lead_id: String(leadDoc._id),
          direction: 'Outbound',
          subject: 'Final MSA Signature Packet',
          body: 'Hi Elena, please find the execution packet attached.',
        })
        .expect(201);
      const emailEvt = await emailPromise;
      assert.equal(emailEvt.category, 'email');

      const afterSync = await request(app)
        .get(`/api/v1/deals/${dealDoc._id}/timeline`)
        .set('Authorization', `Bearer ${tokens.exec1}`)
        .expect(200);

      assert.equal(afterSync.body.data.counts.emails, 2);
      assert.equal(afterSync.body.data.counts.scheduledCalls, 3);
      assert.equal(afterSync.body.data.counts.upcomingCalls, 2);
    } finally {
      socket.close();
    }
  });

  it('sends templated Account emails with 1-click open & link tracking and syncs telemetry in real time', async () => {
    const capturedMails = [];
    setMailerTransporterOverride({
      sendMail: async (mail) => {
        capturedMails.push(mail);
        return { messageId: `tracked-${capturedMails.length}` };
      },
    });

    const tpl = await EmailTemplate.create({
      name: 'Enterprise Renewal Check-in',
      category: 'Follow-up',
      subject: '{{company_name}} ({{account_tier}}) Renewal Schedule',
      body: 'Hi {{first_name}},\n\nPlease review our updated portal at https://docs.heliosorbital.io/portal ahead of Friday.\n\nBest,\n{{sender_name}}',
      is_shared: true,
      created_by: users.exec1._id,
    });

    // Reject javascript: CTA URL
    await request(app)
      .post(`/api/v1/customers/${accountDoc._id}/emails`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .send({
        recipient_email: 'elena@heliosorbital.io',
        subject: 'Bad Link Check',
        body: 'Body text',
        cta_url: 'javascript:alert(1)',
      })
      .expect(400);

    const sendRes = await request(app)
      .post(`/api/v1/customers/${accountDoc._id}/emails`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .send({
        recipient_email: 'elena@heliosorbital.io',
        contact_name: 'Elena Vance',
        template_id: String(tpl._id),
        subject: tpl.subject,
        body: tpl.body,
        tracking_enabled: true,
        cta_url: 'https://docs.heliosorbital.io/proposal-2026',
        cta_label: 'Review 2026 Proposal',
      })
      .expect(201);

    const sentData = sendRes.body.data;
    assert.equal(sentData.subject, 'Helios Orbital Corp (Enterprise) Renewal Schedule');
    assert.match(sentData.body, /Hi Elena,/);
    assert.match(sentData.body, /Nia Sharma/);
    assert.equal(sentData.template_name, 'Enterprise Renewal Check-in');
    assert.equal(sentData.tracking_enabled, true);
    assert.ok(sentData.tracking_token);
    assert.ok(sentData.tracking_pixel_url.includes(`/api/v1/public/email-track/open/${sentData.tracking_token}.gif`));
    assert.equal(sentData.tracked_links.length, 2);

    assert.equal(capturedMails.length, 1);
    assert.match(capturedMails[0].html, /\/api\/v1\/public\/email-track\/open\//);
    assert.match(capturedMails[0].html, /\/api\/v1\/public\/email-track\/click\//);

    // Connect Socket.IO to verify open & click tracking emit real-time timeline:sync events
    const socket = await connectClient(tokens.exec1);
    try {
      const openEvtPromise = waitForMatchingEvent(
        socket,
        'timeline:sync',
        (p) => p.customerId === String(accountDoc._id) && p.action === 'email_opened'
      );
      const pixelRes = await request(app)
        .get(`/api/v1/public/email-track/open/${sentData.tracking_token}.gif`)
        .expect(200);
      assert.match(pixelRes.headers['content-type'], /image\/gif/);
      await openEvtPromise;

      const clickEvtPromise = waitForMatchingEvent(
        socket,
        'timeline:sync',
        (p) => p.customerId === String(accountDoc._id) && p.action === 'email_clicked'
      );
      const clickRes = await request(app)
        .get(`/api/v1/public/email-track/click/${sentData.tracking_token}?lid=lnk_2`)
        .expect(302);
      assert.equal(clickRes.headers.location, 'https://docs.heliosorbital.io/proposal-2026');
      await clickEvtPromise;

      // Invalid link ID returns 404 instead of open-redirecting
      await request(app)
        .get(`/api/v1/public/email-track/click/${sentData.tracking_token}?lid=lnk_999`)
        .expect(404);
    } finally {
      socket.close();
    }

    // Account timeline now shows template_name + open_count=1 + click_count=1
    const tlRes = await request(app)
      .get(`/api/v1/customers/${accountDoc._id}/timeline`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .expect(200);

    const trackedEntry = tlRes.body.data.items.find(
      (item) => item.source_id === sentData.id
    );
    assert.ok(trackedEntry);
    assert.equal(trackedEntry.template_name, 'Enterprise Renewal Check-in');
    assert.equal(trackedEntry.tracking_enabled, true);
    assert.equal(trackedEntry.open_count, 1);
    assert.equal(trackedEntry.click_count, 1);

    // Tracking disabled + save_as_template
    const plainRes = await request(app)
      .post(`/api/v1/customers/${accountDoc._id}/emails`)
      .set('Authorization', `Bearer ${tokens.exec1}`)
      .send({
        recipient_email: 'elena@heliosorbital.io',
        subject: 'Untracked Direct Note for {{company_name}}',
        body: 'Hi {{first_name}}, quick untracked check-in.',
        tracking_enabled: false,
        save_as_template: true,
        new_template_name: 'Quick Account Check-In',
        new_template_category: 'Onboarding',
      })
      .expect(201);

    assert.equal(plainRes.body.data.tracking_enabled, false);
    assert.equal(plainRes.body.data.tracking_pixel_url, null);
    assert.equal(plainRes.body.data.template_name, 'Quick Account Check-In');

    const savedTpl = await EmailTemplate.findOne({ name: 'Quick Account Check-In' }).lean();
    assert.ok(savedTpl);
  });
});
