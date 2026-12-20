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
  ClientMeeting,
  Customer,
  Deal,
  EmailLog,
  Lead,
  Notification,
  RolePermission,
  User,
} from '../src/models/index.js';
import { closeSocketServer, initSocketServer } from '../src/realtime/socket.js';
import { processDueMeetingReminders } from '../src/services/meetingScheduler.service.js';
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
let leadDoc;

function futureDateStr(daysAhead = 2) {
  const d = new Date(Date.now() + daysAhead * 86400000);
  return d.toISOString().slice(0, 10);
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

describe('Client Meeting Scheduler, Calendar Sync & Email Reminders', () => {
  before(async () => {
    setMailerTransporterOverride({
      sendMail: async (mail) => {
        sentMails.push(mail);
        return { messageId: `mock-${sentMails.length}`, envelope: mail };
      },
    });

    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([
      User.syncIndexes(),
      Customer.syncIndexes(),
      Deal.syncIndexes(),
      Lead.syncIndexes(),
      ClientMeeting.syncIndexes(),
    ]);

    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.findOneAndUpdate(
        { role },
        { role, permissions },
        { upsert: true, new: true }
      );
    }

    const pw = await hashPassword('Meeting#2026');
    users.manager = await User.create({
      first_name: 'Neha',
      last_name: 'Kapoor',
      username: 'neha.ms.mgr',
      email: 'neha.ms@sosapient.test',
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
      username: 'rohan.ms.rep',
      email: 'rohan.ms@sosapient.test',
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
      username: 'meera.ms.rep',
      email: 'meera.ms@sosapient.test',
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
      customer_code: 'ACC-MS-01',
      company_name: 'Nimbus Cloud Labs',
      normalized_company: 'nimbus cloud labs',
      primary_contact_name: 'Devon Brooks',
      primary_email: 'devon@nimbuslabs.example',
      owner_id: users.repA._id,
      assigned_manager: users.manager._id,
      account_tier: 'Enterprise',
      account_status: 'Active',
    });

    leadDoc = await Lead.create({
      lead_code: 'LD-MS-01',
      first_name: 'Devon',
      last_name: 'Brooks',
      company_name: 'Nimbus Cloud Labs',
      email: 'devon@nimbuslabs.example',
      lead_source: 'Website',
      lead_status: 'Qualified',
      assigned_to: users.repA._id,
      assigned_manager: users.manager._id,
      customer_id: accountDoc._id,
    });

    dealDoc = await Deal.create({
      deal_code: 'DL-MS-01',
      deal_title: 'Nimbus Enterprise Seat Expansion',
      customer_id: accountDoc._id,
      lead_id: leadDoc._id,
      company_name: 'Nimbus Cloud Labs',
      contact_person: 'Devon Brooks',
      deal_value: 92000,
      pipeline_stage: 'Proposal',
      deal_status: 'Open',
      assigned_to: users.repA._id,
      assigned_manager: users.manager._id,
    });

    httpServer = http.createServer(app);
    initSocketServer(httpServer);
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const addr = httpServer.address();
    socketBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    resetMailerTransporter();
    await closeSocketServer().catch(() => {});
    if (httpServer) {
      await new Promise((resolve) => httpServer.close(resolve));
    }
    await mongoose.disconnect();
    if (mongoServer) {
      await mongoServer.stop();
    }
  });

  let createdMeetingId = null;
  let bookedSlotStartAt = null;
  const targetDate = futureDateStr(3);

  it('rejects unsafe meeting URLs and XSS vectors during validation', async () => {
    const startAt = `${targetDate}T10:00:00.000Z`;
    const res = await request(app)
      .post('/api/v1/meetings')
      .set('Authorization', `Bearer ${tokens.repA}`)
      .send({
        title: 'Security Check Call',
        start_at: startAt,
        duration_minutes: 30,
        timezone: 'UTC',
        meeting_url: 'javascript:alert(1)',
        attendee_name: 'Devon Brooks',
        attendee_email: 'devon@nimbuslabs.example',
      });

    assert.equal(res.status, 400);
    assert.equal(res.body.success, false);
  });

  it('books a client meeting, sends .ics confirmation email, syncs Activity & Account Timeline, and emits Socket.IO events', async () => {
    sentMails.length = 0;

    // Fetch open slots for future date
    const availRes = await request(app)
      .get(`/api/v1/meetings/availability?date=${targetDate}&duration_minutes=30&timezone=UTC`)
      .set('Authorization', `Bearer ${tokens.repA}`);
    assert.equal(availRes.status, 200);
    const openSlot = availRes.body.data.slots.find((s) => s.available && s.label === '10:00');
    assert.ok(openSlot, 'Expected 10:00 UTC slot to be available');
    bookedSlotStartAt = openSlot.startAt;

    const repSocket = await connectClient(tokens.repA);
    const meetingSyncPromise = waitForMatchingEvent(
      repSocket,
      'meeting:sync',
      (p) => p.action === 'synced'
    );
    const timelineSyncPromise = waitForMatchingEvent(
      repSocket,
      'timeline:sync',
      (p) => p.customerId === String(accountDoc._id)
    );

    const createRes = await request(app)
      .post('/api/v1/meetings')
      .set('Authorization', `Bearer ${tokens.repA}`)
      .send({
        title: 'Nimbus <Architecture> Review',
        meeting_type: 'Product Demo',
        meeting_mode: 'Video Call',
        meeting_url: 'https://meet.example.com/nimbus-demo',
        agenda: 'Walk through SSO & SLA milestones',
        start_at: bookedSlotStartAt,
        duration_minutes: 30,
        timezone: 'UTC',
        customer_id: String(accountDoc._id),
        deal_id: String(dealDoc._id),
        lead_id: String(leadDoc._id),
        attendee_name: 'Devon Brooks',
        attendee_email: 'devon@nimbuslabs.example',
        reminder_minutes_before: 60,
        send_confirmation: true,
      });

    assert.equal(createRes.status, 201);
    const meeting = createRes.body.data.meeting;
    createdMeetingId = meeting.id;
    assert.equal(meeting.status, 'Confirmed');
    assert.equal(createRes.body.data.emailDelivery.delivered, true);
    assert.ok(meeting.activity_id, 'Expected linked Activity to be created automatically');
    assert.ok(meeting.confirmation_sent_at, 'Expected confirmation_sent_at timestamp');

    // Verify confirmation email + .ics invite attachment & HTML escaping
    assert.equal(sentMails.length, 1);
    const confMail = sentMails[0];
    assert.equal(confMail.to, 'devon@nimbuslabs.example');
    assert.ok(confMail.html.includes('Nimbus &lt;Architecture&gt; Review'));
    assert.equal(confMail.attachments?.length, 1);
    assert.equal(confMail.attachments[0].filename, 'meeting-invite.ics');
    assert.ok(confMail.attachments[0].content.includes('METHOD:REQUEST'));
    assert.ok(confMail.attachments[0].content.includes('BEGIN:VALARM'));
    assert.ok(confMail.attachments[0].content.includes('TRIGGER:-PT60M'));

    // Verify Activity and EmailLog created in DB
    const syncedAct = await Activity.findById(meeting.activity_id).lean();
    assert.equal(syncedAct.activity_type, 'Demo');
    assert.equal(syncedAct.status, 'Scheduled');
    assert.equal(String(syncedAct.deal_id), String(dealDoc._id));

    const emailLogs = await EmailLog.find({ customer_id: accountDoc._id }).lean();
    assert.equal(emailLogs.length, 1);
    assert.equal(emailLogs[0].template_name, 'Meeting Calendar Invite');

    // Verify Account 360 timelineSync surfaces the synced meeting & email log
    const accRes = await request(app)
      .get(`/api/v1/customers/${accountDoc._id}`)
      .set('Authorization', `Bearer ${tokens.repA}`);
    assert.equal(accRes.status, 200);
    const tsItems = accRes.body.data.timelineSync.items;
    assert.ok(tsItems.some((i) => i.source_type === 'activity' && i.title.includes('Nimbus')));
    assert.ok(tsItems.some((i) => i.source_type === 'email_log' && i.recipient_email === 'devon@nimbuslabs.example'));

    const [meetingEvt, timelineEvt] = await Promise.all([
      meetingSyncPromise,
      timelineSyncPromise,
    ]);
    assert.equal(meetingEvt.meetingId, createdMeetingId);
    assert.equal(timelineEvt.customerId, String(accountDoc._id));
    repSocket.close();
  });

  it('prevents host double-booking via availability matrix and 409 Conflict check', async () => {
    const availRes = await request(app)
      .get(`/api/v1/meetings/availability?date=${targetDate}&duration_minutes=30&timezone=UTC`)
      .set('Authorization', `Bearer ${tokens.repA}`);
    assert.equal(availRes.status, 200);
    const slot1000 = availRes.body.data.slots.find((s) => s.label === '10:00');
    assert.equal(slot1000.available, false);
    assert.equal(slot1000.conflictTitle, 'Nimbus <Architecture> Review');

    const conflictRes = await request(app)
      .post('/api/v1/meetings')
      .set('Authorization', `Bearer ${tokens.repA}`)
      .send({
        title: 'Overlapping Client Call',
        start_at: bookedSlotStartAt,
        duration_minutes: 30,
        timezone: 'UTC',
        attendee_name: 'Other Prospect',
        attendee_email: 'other@prospect.example',
      });
    assert.equal(conflictRes.status, 409);
  });

  it('downloads RFC 5545 .ics calendar file and enforces RBAC isolation across reps', async () => {
    const icsRes = await request(app)
      .get(`/api/v1/meetings/${createdMeetingId}/ics`)
      .set('Authorization', `Bearer ${tokens.repA}`);
    assert.equal(icsRes.status, 200);
    assert.match(icsRes.headers['content-type'], /text\/calendar/);
    assert.ok(icsRes.text.includes('BEGIN:VCALENDAR'));
    assert.ok(icsRes.text.includes('SUMMARY:Nimbus <Architecture> Review'));

    // Rep B cannot access Rep A's meeting or check Rep A's availability
    const forbidIcs = await request(app)
      .get(`/api/v1/meetings/${createdMeetingId}/ics`)
      .set('Authorization', `Bearer ${tokens.repB}`);
    assert.equal(forbidIcs.status, 403);

    const forbidAvail = await request(app)
      .get(
        `/api/v1/meetings/availability?date=${targetDate}&host_user_id=${users.repA._id}&timezone=UTC`
      )
      .set('Authorization', `Bearer ${tokens.repB}`);
    assert.equal(forbidAvail.status, 403);
  });

  it('reschedules meeting, increments ics_sequence, and dispatches automated & idempotent reminders', async () => {
    sentMails.length = 0;
    const newStartIso = `${targetDate}T14:00:00.000Z`;

    const reschedRes = await request(app)
      .patch(`/api/v1/meetings/${createdMeetingId}`)
      .set('Authorization', `Bearer ${tokens.repA}`)
      .send({
        start_at: newStartIso,
        duration_minutes: 45,
        reminder_minutes_before: 30,
      });

    assert.equal(reschedRes.status, 200);
    const updated = reschedRes.body.data.meeting;
    assert.equal(updated.ics_sequence, 1);
    assert.equal(updated.duration_minutes, 45);
    assert.equal(sentMails.length, 1);
    assert.ok(sentMails[0].subject.startsWith('Rescheduled:'));
    assert.ok(sentMails[0].attachments[0].content.includes('SEQUENCE:1'));

    // Fast-forward clock to 20 minutes before 14:00 (after 30-min reminder_due_at)
    sentMails.length = 0;
    const reminderTriggerClock = new Date(new Date(newStartIso).getTime() - 20 * 60000);
    const firstPass = await processDueMeetingReminders({ nowOverride: reminderTriggerClock });
    assert.equal(firstPass.sent, 1);
    assert.equal(sentMails.length, 2); // client reminder + host reminder
    assert.ok(sentMails[0].subject.startsWith('Reminder:'));
    assert.ok(sentMails[1].subject.startsWith('Host Reminder:'));

    const notifs = await Notification.find({
      user_id: users.repA._id,
      event_type: 'MEETING_REMINDER_SENT',
    }).lean();
    assert.equal(notifs.length, 1);

    // Idempotency guard: running again does not resend
    sentMails.length = 0;
    const secondPass = await processDueMeetingReminders({ nowOverride: reminderTriggerClock });
    assert.equal(secondPass.sent, 0);
    assert.equal(sentMails.length, 0);

    // Manual "Send Reminder Now" endpoint works when explicitly triggered by rep
    const manualRes = await request(app)
      .post(`/api/v1/meetings/${createdMeetingId}/remind`)
      .set('Authorization', `Bearer ${tokens.repA}`);
    assert.equal(manualRes.status, 200);
    assert.ok(manualRes.body.data.meeting.reminder_sent_at);
    assert.equal(sentMails.length, 2);
  });

  it('cancels meeting, emails METHOD:CANCEL .ics notice, syncs Activity status, and frees the slot', async () => {
    sentMails.length = 0;
    const cancelRes = await request(app)
      .patch(`/api/v1/meetings/${createdMeetingId}`)
      .set('Authorization', `Bearer ${tokens.repA}`)
      .send({
        status: 'Cancelled',
        cancel_reason: 'Client requested next week instead',
      });

    assert.equal(cancelRes.status, 200);
    const cancelled = cancelRes.body.data.meeting;
    assert.equal(cancelled.status, 'Cancelled');
    assert.equal(cancelled.ics_sequence, 2);
    assert.equal(sentMails.length, 1);
    assert.ok(sentMails[0].subject.startsWith('Cancelled:'));
    assert.ok(sentMails[0].attachments[0].content.includes('METHOD:CANCEL'));

    const syncedAct = await Activity.findById(cancelled.activity_id).lean();
    assert.equal(syncedAct.status, 'Cancelled');

    // Original 14:00 slot is open again
    const availRes = await request(app)
      .get(`/api/v1/meetings/availability?date=${targetDate}&duration_minutes=30&timezone=UTC`)
      .set('Authorization', `Bearer ${tokens.repA}`);
    const slot1400 = availRes.body.data.slots.find((s) => s.label === '14:00');
    assert.equal(slot1400.available, true);
  });
});
