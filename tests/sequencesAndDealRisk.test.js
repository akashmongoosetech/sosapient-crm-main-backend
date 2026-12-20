import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/constants/rbac.js';
import {
  Activity,
  Deal,
  DealStageHistory,
  EmailLog,
  Lead,
  RolePermission,
  User,
} from '../src/models/index.js';
import { EmailSequence } from '../src/models/EmailSequence.js';
import { EmailSequenceEnrollment } from '../src/models/EmailSequenceEnrollment.js';
import { processDueSequenceSteps } from '../src/services/emailSequence.service.js';
import { hashPassword, signAccessToken } from '../src/utils/jwt.js';

const app = createApp();
let mongoServer;
const users = {};
const tokens = {};

describe('Multi-Step Email Follow-Up Sequences & AI Deal Risk Telemetry', () => {
  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([
      User.syncIndexes(),
      Lead.syncIndexes(),
      Deal.syncIndexes(),
      EmailSequenceEnrollment.syncIndexes(),
    ]);

    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.findOneAndUpdate(
        { role },
        { role, permissions },
        { upsert: true, new: true }
      );
    }

    const pw = await hashPassword('SequencePass#2026');
    users.manager = await User.create({
      first_name: 'Maya',
      last_name: 'Nair',
      username: 'maya.manager',
      email: 'maya.manager@sosapient.test',
      password_hash: pw,
      role: 'Manager',
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Sales Manager',
    });

    users.execA = await User.create({
      first_name: 'Karan',
      last_name: 'Verma',
      username: 'karan.exec',
      email: 'karan.exec@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      manager_id: users.manager._id,
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Account Executive',
    });

    users.execB = await User.create({
      first_name: 'Neha',
      last_name: 'Joshi',
      username: 'neha.exec',
      email: 'neha.exec@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      manager_id: users.manager._id,
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Account Executive',
    });

    tokens.manager = signAccessToken(users.manager);
    tokens.execA = signAccessToken(users.execA);
    tokens.execB = signAccessToken(users.execB);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  it('enforces Manager/Admin RBAC on sequence creation and auto-enrolls leads entering trigger stage', async () => {
    // Sales Executive cannot create sequences
    const forbiddenRes = await request(app)
      .post('/api/v1/emails/sequences')
      .set('Authorization', `Bearer ${tokens.execA}`)
      .send({
        name: 'Unauthorized Sequence',
        trigger_stage: 'Proposal Sent',
        steps: [
          {
            step_order: 1,
            delay_days: 0,
            delay_hours: 0,
            subject_template: 'Hello {{first_name}}',
            body_template: 'Body text',
          },
        ],
      });
    assert.equal(forbiddenRes.status, 403);

    // Manager creates an active 2-step sequence for Proposal Sent
    const createSeqRes = await request(app)
      .post('/api/v1/emails/sequences')
      .set('Authorization', `Bearer ${tokens.manager}`)
      .send({
        name: 'Proposal Sent Follow-Up Cadence',
        description: 'Immediate check-in and 2-day ROI follow-up',
        trigger_stage: 'Proposal Sent',
        enabled: true,
        stop_on_stage_change: true,
        stop_on_reply: true,
        steps: [
          {
            step_order: 1,
            delay_days: 0,
            delay_hours: 0,
            subject_template: 'Proposal shared for {{company_name}}',
            body_template: 'Hi {{first_name}}, please review our {{interested_service}} scope.',
          },
          {
            step_order: 2,
            delay_days: 2,
            delay_hours: 0,
            subject_template: 'Checking in on {{company_name}} proposal',
            body_template: 'Hi {{first_name}}, any questions on our proposal?',
          },
        ],
      });
    assert.equal(createSeqRes.status, 201);
    const seqId = createSeqRes.body.data.id;

    // Create a lead assigned to execA in 'Qualified' stage
    const leadRes = await request(app)
      .post('/api/v1/leads')
      .set('Authorization', `Bearer ${tokens.execA}`)
      .send({
        first_name: 'Riya',
        last_name: 'Sen',
        company_name: 'Apex Orbital',
        email: 'riya@apexorbital.test',
        phone: '+91 98111 22334',
        lead_source: 'Website',
        lead_status: 'Qualified',
        interested_service: 'CRM Suite',
        estimated_budget: 180000,
      });
    assert.equal(leadRes.status, 201);
    const leadId = leadRes.body.data.id;

    // Transition lead to Proposal Sent -> auto-enrolls and fires Step 1 immediately
    const moveRes = await request(app)
      .patch(`/api/v1/leads/${leadId}`)
      .set('Authorization', `Bearer ${tokens.execA}`)
      .send({ lead_status: 'Proposal Sent' });
    assert.equal(moveRes.status, 200);

    const enrollment = await EmailSequenceEnrollment.findOne({
      sequence_id: seqId,
      lead_id: leadId,
    });
    assert.ok(enrollment, 'Lead should be automatically enrolled in matching sequence');
    assert.equal(enrollment.status, 'Active');
    assert.equal(enrollment.current_step_index, 1);
    assert.equal(enrollment.step_history.length, 1);
    assert.equal(enrollment.step_history[0].subject, 'Proposal shared for Apex Orbital');

    const step1Log = await EmailLog.findById(enrollment.step_history[0].email_log_id).lean();
    assert.ok(step1Log);
    assert.equal(step1Log.body, 'Hi Riya, please review our CRM Suite scope.');

    // Simulate due time for Step 2 and run due worker
    enrollment.next_run_at = new Date(Date.now() - 60_000);
    await enrollment.save();

    const workerSummary = await processDueSequenceSteps({ limit: 10 });
    assert.equal(workerSummary.sent, 1);

    const completedEnrollment = await EmailSequenceEnrollment.findById(enrollment._id).lean();
    assert.equal(completedEnrollment.status, 'Completed');
    assert.equal(completedEnrollment.current_step_index, 2);
    assert.equal(completedEnrollment.step_history.length, 2);

    const seqDoc = await EmailSequence.findById(seqId).lean();
    assert.equal(seqDoc.enrolled_count, 1);
    assert.equal(seqDoc.completed_count, 1);
    assert.equal(seqDoc.sent_emails_count, 2);
  });

  it('automatically stops active sequence enrollments on stage exit and inbound reply', async () => {
    const seq = await EmailSequence.create({
      name: 'Contacted Cadence',
      trigger_stage: 'Contacted',
      enabled: true,
      stop_on_stage_change: true,
      stop_on_reply: true,
      steps: [
        {
          step_order: 1,
          delay_days: 1,
          delay_hours: 0,
          subject_template: 'Follow-up 1 for {{first_name}}',
          body_template: 'Body 1',
        },
        {
          step_order: 2,
          delay_days: 3,
          delay_hours: 0,
          subject_template: 'Follow-up 2 for {{first_name}}',
          body_template: 'Body 2',
        },
      ],
    });

    const leadOne = await Lead.create({
      lead_code: 'LD-SEQ-1',
      first_name: 'Vikram',
      last_name: 'Das',
      company_name: 'Das Ventures',
      email: 'vikram@das.test',
      lead_status: 'Contacted',
      assigned_to: users.execA._id,
      assigned_manager: users.manager._id,
      created_by: users.execA._id,
    });

    // Enroll manually then simulate inbound reply
    const enrollRes = await request(app)
      .post(`/api/v1/emails/sequences/${seq._id}/enroll`)
      .set('Authorization', `Bearer ${tokens.execA}`)
      .send({ lead_id: String(leadOne._id) });
    assert.equal(enrollRes.status, 201);

    const replyRes = await request(app)
      .post('/api/v1/emails/send')
      .set('Authorization', `Bearer ${tokens.execA}`)
      .send({
        lead_id: String(leadOne._id),
        recipient_email: 'vikram@das.test',
        subject: 'Re: Follow-up',
        body: 'Thanks, let us speak Thursday.',
        direction: 'Inbound',
      });
    assert.equal(replyRes.status, 201);

    const afterReply = await EmailSequenceEnrollment.findOne({
      sequence_id: seq._id,
      lead_id: leadOne._id,
    }).lean();
    assert.equal(afterReply.status, 'Cancelled');
    assert.match(afterReply.cancel_reason, /replied/i);

    // Enroll second lead and change stage -> cancels due to stage change
    const leadTwo = await Lead.create({
      lead_code: 'LD-SEQ-2',
      first_name: 'Ananya',
      last_name: 'Rao',
      company_name: 'Rao Labs',
      email: 'ananya@raolabs.test',
      lead_status: 'Contacted',
      assigned_to: users.execA._id,
      assigned_manager: users.manager._id,
      created_by: users.execA._id,
    });

    await request(app)
      .post(`/api/v1/emails/sequences/${seq._id}/enroll`)
      .set('Authorization', `Bearer ${tokens.execA}`)
      .send({ lead_id: String(leadTwo._id) })
      .expect(201);

    await request(app)
      .patch(`/api/v1/leads/${leadTwo._id}`)
      .set('Authorization', `Bearer ${tokens.execA}`)
      .send({ lead_status: 'Qualified' })
      .expect(200);

    const afterStageChange = await EmailSequenceEnrollment.findOne({
      sequence_id: seq._id,
      lead_id: leadTwo._id,
    }).lean();
    assert.equal(afterStageChange.status, 'Cancelled');
    assert.match(afterStageChange.cancel_reason, /moved from Contacted to Qualified/i);
  });

  it('computes live deal bottleneck telemetry signals and enforces RBAC & honest error propagation on AI scan', async () => {
    const staleDate = new Date(Date.now() - 15 * 86400000);
    const yesterdayIso = new Date(Date.now() - 86400000).toISOString().slice(0, 10);

    const deal = await Deal.create({
      deal_code: 'DL-RISK-900',
      deal_title: 'Enterprise Telemetry Rollout',
      company_name: 'OrbitGrid',
      contact_person: 'Suresh Iyer',
      deal_value: 750000,
      pipeline_stage: 'Negotiation',
      deal_status: 'Open',
      health_status: 'At Risk',
      probability: 75,
      expected_closing_date: yesterdayIso,
      assigned_to: users.execA._id,
      assigned_manager: users.manager._id,
      created_by: users.execA._id,
      created_at: staleDate,
      updated_at: staleDate,
    });

    await DealStageHistory.create({
      deal_id: deal._id,
      from_stage: 'Proposal',
      to_stage: 'Negotiation',
      changed_by: users.execA._id,
      changed_at: staleDate,
    });

    await Activity.create({
      activity_type: 'Follow-up',
      title: 'Send final MSA redlines',
      deal_id: deal._id,
      assigned_to: users.execA._id,
      due_date: yesterdayIso,
      status: 'Scheduled',
      created_at: staleDate,
      updated_at: staleDate,
    });

    const listRes = await request(app)
      .get('/api/v1/deals?limit=50')
      .set('Authorization', `Bearer ${tokens.execA}`);
    assert.equal(listRes.status, 200);

    const found = listRes.body.data.items.find((d) => d.id === String(deal._id));
    assert.ok(found?.telemetry_signals);
    assert.equal(found.telemetry_signals.is_stalled, true);
    assert.ok(found.telemetry_signals.days_in_stage >= 14);
    assert.equal(found.telemetry_signals.overdue_activities, 1);
    assert.equal(found.telemetry_signals.is_overdue_close, true);
    assert.ok(['High', 'Critical'].includes(found.telemetry_signals.baseline_risk_level));

    // Exec B should not be able to run AI risk scan on Exec A's deal
    const forbiddenScan = await request(app)
      .post(`/api/v1/deals/${deal._id}/ai-risk`)
      .set('Authorization', `Bearer ${tokens.execB}`);
    assert.equal(forbiddenScan.status, 403);

    // Without GEMINI_API_KEY configured, live AI scan propagates honest 503 error
    const prevKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = '';
    try {
      const noKeyRes = await request(app)
        .post(`/api/v1/deals/${deal._id}/ai-risk`)
        .set('Authorization', `Bearer ${tokens.execA}`);
      assert.equal(noKeyRes.status, 503);
      assert.match(noKeyRes.body.error, /GEMINI_API_KEY/i);
    } finally {
      if (prevKey !== undefined) {
        process.env.GEMINI_API_KEY = prevKey;
      } else {
        delete process.env.GEMINI_API_KEY;
      }
    }
  });
});
