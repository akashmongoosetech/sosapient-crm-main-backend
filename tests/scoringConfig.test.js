import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/constants/rbac.js';
import { DEFAULT_SCORING_CONFIG } from '../src/constants/scoring.js';
import { Deal, EmailLog, Lead, RolePermission, User } from '../src/models/index.js';
import { evaluateLeadAgainstRules } from '../src/services/scoring.service.js';
import { hashPassword, signAccessToken } from '../src/utils/jwt.js';

const app = createApp();
let mongoServer;
const users = {};
const tokens = {};

describe('Lead Scoring Configuration & Auto-Prioritization', () => {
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

    const pw = await hashPassword('ScoringPass#2026');
    users.admin = await User.create({
      first_name: 'Elena',
      last_name: 'Vance',
      username: 'elena.admin',
      email: 'elena.admin@sosapient.test',
      password_hash: pw,
      role: 'Admin',
      status: 'active',
      must_change_password: false,
      department: 'Executive',
      designation: 'VP Revenue Ops',
    });

    users.exec = await User.create({
      first_name: 'Rohan',
      last_name: 'Mehta',
      username: 'rohan.exec',
      email: 'rohan.exec@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Account Executive',
    });

    tokens.admin = signAccessToken(users.admin);
    tokens.exec = signAccessToken(users.exec);
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  it('evaluates email engagement weights, deal size tiers, and priority mapping deterministically', () => {
    const highValueEngaged = evaluateLeadAgainstRules(
      { estimated_budget: 800000 },
      {
        outboundEmailCount: 3,
        inboundEmailCount: 2,
        emailCount: 5,
        emailReplyRate: 67,
        linkedDealValue: 0,
      },
      [],
      { ...DEFAULT_SCORING_CONFIG, autoSyncPriority: true }
    );

    // Email: min(35, 3*4 + 2*15 + 10) = 35; Deal: 35 (>= 750k) => 70
    assert.equal(highValueEngaged.signalPoints.emailEngagement, 35);
    assert.equal(highValueEngaged.signalPoints.dealSize, 35);
    assert.equal(highValueEngaged.score, 70);
    assert.equal(highValueEngaged.tier, 'Hot');
    assert.equal(highValueEngaged.recommendedPriority, 'High');

    const urgentWithRules = evaluateLeadAgainstRules(
      { estimated_budget: 800000, designation: 'CTO' },
      {
        outboundEmailCount: 2,
        inboundEmailCount: 1,
        emailCount: 3,
        emailReplyRate: 50,
        linkedDealValue: 900000,
      },
      [
        {
          name: 'Executive Title',
          category: 'Firmographic',
          field: 'designation',
          operator: 'contains',
          value: 'CTO',
          points: 20,
          is_active: true,
        },
      ],
      { ...DEFAULT_SCORING_CONFIG, autoSyncPriority: true }
    );
    // Email: 8 + 15 + 10 = 33; Deal: 35; Rules: 20 => 88 >= 85
    assert.equal(urgentWithRules.score, 88);
    assert.equal(urgentWithRules.tier, 'Hot');
    assert.equal(urgentWithRules.recommendedPriority, 'Urgent');

    const coldLead = evaluateLeadAgainstRules(
      { estimated_budget: 5000 },
      { outboundEmailCount: 0, inboundEmailCount: 0, emailCount: 0, emailReplyRate: 0 },
      [],
      { ...DEFAULT_SCORING_CONFIG, autoSyncPriority: true }
    );
    assert.equal(coldLead.score, 0);
    assert.equal(coldLead.tier, 'Cold');
    assert.equal(coldLead.recommendedPriority, 'Low');
  });

  it('enforces RBAC and Zod threshold validation on PATCH /api/v1/admin/scoring-config', async () => {
    const forbidden = await request(app)
      .patch('/api/v1/admin/scoring-config')
      .set('Authorization', `Bearer ${tokens.exec}`)
      .send(DEFAULT_SCORING_CONFIG);
    assert.equal(forbidden.status, 403);

    const invalidThresholds = await request(app)
      .patch('/api/v1/admin/scoring-config')
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({
        ...DEFAULT_SCORING_CONFIG,
        urgentThreshold: 60,
        hotThreshold: 70,
        warmThreshold: 40,
      });
    assert.equal(invalidThresholds.status, 400);

    const invalidDealTiers = await request(app)
      .patch('/api/v1/admin/scoring-config')
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({
        ...DEFAULT_SCORING_CONFIG,
        dealSize: {
          ...DEFAULT_SCORING_CONFIG.dealSize,
          smallThreshold: 200000,
          midThreshold: 100000,
        },
      });
    assert.equal(invalidDealTiers.status, 400);
  });

  it('persists configuration, auto-prioritizes leads by email engagement and deal size, and updates when linked deal changes', async () => {
    const engagedLead = await Lead.create({
      lead_code: 'LD-9001',
      first_name: 'Aarav',
      last_name: 'Kapoor',
      company_name: 'Apex Manufacturing',
      email: 'aarav@apex.example',
      estimated_budget: 450000,
      priority: 'Low',
      lead_status: 'Qualified',
      assigned_to: users.exec._id,
      created_by: users.admin._id,
    });

    const lowLead = await Lead.create({
      lead_code: 'LD-9002',
      first_name: 'Tanya',
      last_name: 'Roy',
      company_name: 'Small Shop',
      email: 'tanya@small.example',
      estimated_budget: 5000,
      priority: 'High',
      lead_status: 'New',
      assigned_to: users.exec._id,
      created_by: users.admin._id,
    });

    await EmailLog.create([
      {
        lead_id: engagedLead._id,
        contact_name: 'Aarav Kapoor',
        company_name: 'Apex Manufacturing',
        recipient_email: 'aarav@apex.example',
        direction: 'Outbound',
        status: 'Sent',
        subject: 'Intro',
        body: 'Hello',
        sent_by: users.exec._id,
      },
      {
        lead_id: engagedLead._id,
        contact_name: 'Aarav Kapoor',
        company_name: 'Apex Manufacturing',
        recipient_email: 'aarav@apex.example',
        direction: 'Inbound',
        status: 'Replied',
        subject: 'Re: Intro',
        body: 'Interested in enterprise rollout',
        sent_by: users.exec._id,
      },
    ]);

    const saveRes = await request(app)
      .patch('/api/v1/admin/scoring-config')
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({
        enabled: true,
        urgentThreshold: 80,
        hotThreshold: 60,
        warmThreshold: 30,
        autoSyncPriority: true,
        emailEngagement: {
          enabled: true,
          outboundEmailPoints: 5,
          inboundReplyPoints: 25,
          replyRateBonusThresholdPct: 50,
          replyRateBonusPoints: 10,
          maxEmailPoints: 45,
        },
        dealSize: {
          enabled: true,
          useLinkedDealValue: true,
          smallThreshold: 25000,
          smallPoints: 10,
          midThreshold: 100000,
          midPoints: 20,
          enterpriseThreshold: 300000,
          enterprisePoints: 40,
          strategicThreshold: 750000,
          strategicPoints: 50,
          maxDealPoints: 55,
        },
      });

    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.body.data.updatedCount, 2);
    assert.equal(saveRes.body.data.config.urgentThreshold, 80);
    assert.equal(saveRes.body.data.config.autoSyncPriority, true);

    const updatedEngaged = await Lead.findById(engagedLead._id).lean();
    const updatedLow = await Lead.findById(lowLead._id).lean();

    // Engaged lead: email (5 + 25 + 10 = 40) + deal (40 for 450k >= 300k) = 80 >= 80 -> Urgent
    assert.equal(updatedEngaged.lead_score, 80);
    assert.equal(updatedEngaged.score_tier, 'Hot');
    assert.equal(updatedEngaged.priority, 'Urgent');

    // Low lead: 0 email + 0 deal = 0 < 30 -> Low
    assert.equal(updatedLow.lead_score, 0);
    assert.equal(updatedLow.score_tier, 'Cold');
    assert.equal(updatedLow.priority, 'Low');

    // Creating a linked deal worth 850k for lowLead should lift its score (50 pts -> Warm / Medium)
    const dealRes = await request(app)
      .post('/api/v1/deals')
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({
        deal_title: 'Apex Expansion',
        company_name: 'Small Shop',
        contact_person: 'Tanya Roy',
        lead_id: String(lowLead._id),
        deal_value: 850000,
        pipeline_stage: 'Qualification',
        expected_closing_date: '2026-12-30',
        priority: 'Low',
      });
    assert.equal(dealRes.status, 201);

    const rescoredLow = await Lead.findById(lowLead._id).lean();
    assert.equal(rescoredLow.lead_score, 50);
    assert.equal(rescoredLow.score_tier, 'Warm');
    assert.equal(rescoredLow.priority, 'Medium');
  });
});
