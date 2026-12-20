import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import bcrypt from 'bcryptjs';
import { MongoMemoryServer } from 'mongodb-memory-server';
import mongoose from 'mongoose';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/constants/rbac.js';
import {
  Activity,
  AIAutomationLog,
  AIAutomationRule,
  Deal,
  Lead,
  RolePermission,
  User,
} from '../src/models/index.js';
import { signAccessToken } from '../src/utils/jwt.js';

let mongod;
let app;
let adminUser;
let execUser;
let otherExecUser;
let hrUser;
let adminToken;
let execToken;
let hrToken;
let gymLeadNoWebsite;
let gymDuplicateLead;
let otherExecLead;

let prevGeminiKey;
let prevOpenAiKey;

describe('Advanced AI-Powered Intelligent CRM Platform', () => {
  before(async () => {
    prevGeminiKey = process.env.GEMINI_API_KEY;
    prevOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.GEMINI_API_KEY = '';
    process.env.OPENAI_API_KEY = '';

    mongod = await MongoMemoryServer.create();
    await mongoose.connect(mongod.getUri());
    app = createApp();

    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.create({ role, permissions });
    }

    const password_hash = await bcrypt.hash('TestPass@123', 10);
    adminUser = await User.create({
      first_name: 'Vikram',
      last_name: 'Admin',
      email: 'ai-admin@sosapient.in',
      password_hash,
      role: 'Admin',
      status: 'active',
    });
    execUser = await User.create({
      first_name: 'Aarav',
      last_name: 'Sharma',
      email: 'ai-exec@sosapient.in',
      password_hash,
      role: 'Sales Executive',
      status: 'active',
    });
    otherExecUser = await User.create({
      first_name: 'Diya',
      last_name: 'Verma',
      email: 'ai-other@sosapient.in',
      password_hash,
      role: 'Sales Executive',
      status: 'active',
    });
    hrUser = await User.create({
      first_name: 'Meera',
      last_name: 'HR',
      email: 'ai-hr@sosapient.in',
      password_hash,
      role: 'HR',
      status: 'active',
    });

    adminToken = signAccessToken(adminUser);
    execToken = signAccessToken(execUser);
    hrToken = signAccessToken(hrUser);

    const pastDate = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
    const soonDate = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);

    gymLeadNoWebsite = await Lead.create({
      lead_code: 'LD-AI-001',
      first_name: 'Fitness First',
      last_name: 'Club',
      company_name: 'Fitness First Health Club',
      industry: 'Gym',
      city: 'Ujjain',
      phone: '+91 98765 43210',
      email: 'owner@fitnessfirstujjain.in',
      website: '',
      lead_status: 'New',
      priority: 'High',
      estimated_budget: 150000,
      currency: 'INR',
      lead_score: 82,
      score_tier: 'Hot',
      conversion_probability: 74,
      next_follow_up_date: pastDate,
      assigned_to: execUser._id,
      assignment_status: 'ASSIGNED',
      description: 'Interested in website + WhatsApp booking automation.',
      notes: [
        {
          id: 'note-ai-1',
          text: 'Interested in website + WhatsApp booking automation.',
          author: 'Aarav Sharma',
          created_at: new Date().toISOString(),
        },
      ],
    });

    gymDuplicateLead = await Lead.create({
      lead_code: 'LD-AI-002',
      first_name: 'Fitness First',
      last_name: 'Branch',
      company_name: 'Fitness First Health Club',
      industry: 'Gym',
      city: 'Ujjain',
      phone: '9876543210',
      email: '',
      website: '',
      lead_status: 'Contacted',
      priority: 'Medium',
      estimated_budget: 90000,
      currency: 'INR',
      assigned_to: execUser._id,
      assignment_status: 'ASSIGNED',
    });

    otherExecLead = await Lead.create({
      lead_code: 'LD-AI-003',
      first_name: 'Rohan',
      last_name: 'Mehta',
      company_name: 'Apex Dental Clinic',
      industry: 'Clinic',
      city: 'Indore',
      phone: '+91 91111 22222',
      email: 'rohan@apexdental.in',
      website: 'https://apexdental.in',
      lead_status: 'Qualified',
      priority: 'High',
      estimated_budget: 250000,
      currency: 'INR',
      lead_score: 88,
      score_tier: 'Hot',
      assigned_to: otherExecUser._id,
      assignment_status: 'ASSIGNED',
    });

    await Deal.create({
      deal_code: 'DL-AI-001',
      deal_title: 'Fitness First Digital Suite',
      company_name: 'Fitness First Health Club',
      contact_person: 'Fitness First Club',
      deal_value: 150000,
      currency: 'INR',
      pipeline_stage: 'Proposal',
      deal_status: 'Open',
      health_status: 'On Track',
      expected_closing_date: soonDate,
      assigned_to: execUser._id,
    });

    await Activity.create({
      title: 'Overdue Discovery Call',
      activity_type: 'Phone Call',
      priority: 'High',
      status: 'Scheduled',
      due_date: pastDate,
      assigned_to: execUser._id,
      lead_id: gymLeadNoWebsite._id,
      description: 'Confirm website scope and timeline.',
    });
  });

  after(async () => {
    if (prevGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = prevGeminiKey;
    if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAiKey;
    await mongoose.disconnect();
    if (mongod) await mongod.stop();
  });

  it('1. Generates AI Lead Intelligence with verified facts, qualification, unverified disclaimer, duplicate alerts, and enforces Sales Exec RBAC', async () => {
    const res = await request(app)
      .post(`/api/v1/ai/leads/${gymLeadNoWebsite._id}/intelligence`)
      .set('Authorization', `Bearer ${execToken}`);

    assert.equal(res.status, 200);
    const data = res.body.data;
    assert.equal(data.verifiedFacts.company_name, 'Fitness First Health Club');
    assert.equal(data.verifiedFacts.city, 'Ujjain');
    assert.ok(data.summary.length > 20);
    assert.ok(['High', 'Medium', 'Low'].includes(data.qualification.buyingIntent));
    assert.ok(Array.isArray(data.qualification.discoveryQuestions));
    assert.ok(data.qualification.discoveryQuestions.length >= 2);
    assert.match(data.enrichmentDisclaimer, /review before saving|unverified|ai-inferred/i);
    assert.ok(data.potentialDuplicates.some((d) => String(d.id) === String(gymDuplicateLead._id)));

    // Sales Executive must NOT inspect another executive's lead
    const forbidden = await request(app)
      .post(`/api/v1/ai/leads/${otherExecLead._id}/intelligence`)
      .set('Authorization', `Bearer ${execToken}`);
    assert.equal(forbidden.status, 403);
  });

  it('2. Generates AI Communications (WhatsApp with safe wa.me link, Email, Call Script, Call Notes Summary)', async () => {
    const waRes = await request(app)
      .post(`/api/v1/ai/leads/${gymLeadNoWebsite._id}/communicate`)
      .set('Authorization', `Bearer ${execToken}`)
      .send({ channel: 'whatsapp', style: 'Friendly' });
    assert.equal(waRes.status, 200);
    assert.ok(waRes.body.data.message.length > 10);
    assert.ok(waRes.body.data.whatsappUrl.startsWith('https://wa.me/'));

    const emailRes = await request(app)
      .post(`/api/v1/ai/leads/${gymLeadNoWebsite._id}/communicate`)
      .set('Authorization', `Bearer ${execToken}`)
      .send({ channel: 'email', scenario: 'service_introduction' });
    assert.equal(emailRes.status, 200);
    assert.ok(emailRes.body.data.subject.length > 3);
    assert.ok(emailRes.body.data.body.length > 20);

    const scriptRes = await request(app)
      .post(`/api/v1/ai/leads/${gymLeadNoWebsite._id}/communicate`)
      .set('Authorization', `Bearer ${execToken}`)
      .send({ channel: 'call_script', style: 'Professional' });
    assert.equal(scriptRes.status, 200);
    assert.ok(scriptRes.body.data.openingLine.length > 10);
    assert.ok(Array.isArray(scriptRes.body.data.discoveryQuestions));
    assert.ok(Array.isArray(scriptRes.body.data.objectionHandlers));

    const summaryRes = await request(app)
      .post(`/api/v1/ai/leads/${gymLeadNoWebsite._id}/communicate`)
      .set('Authorization', `Bearer ${execToken}`)
      .send({
        channel: 'call_summary',
        callNotes:
          'Spoke with the gym owner. They want a mobile-friendly website and WhatsApp inquiry capture. Budget around ₹1.5L. Asked for proposal by Friday.',
      });
    assert.equal(summaryRes.status, 200);
    assert.ok(summaryRes.body.data.summary.length > 10);
    assert.ok(Array.isArray(summaryRes.body.data.nextSteps));
    assert.ok(summaryRes.body.data.noteDraft.length > 10);
  });

  it('3. Executes Natural Language Lead Search with strict RBAC scoping and rejects NoSQL/prompt injection attempts', async () => {
    const searchRes = await request(app)
      .post('/api/v1/ai/search/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: 'Find gym leads in Ujjain without a website' });

    assert.equal(searchRes.status, 200);
    const data = searchRes.body.data;
    assert.equal(data.parsedFilters.city.toLowerCase(), 'ujjain');
    assert.equal(data.parsedFilters.hasWebsite, false);
    assert.ok(data.items.some((l) => l.lead_code === 'LD-AI-001'));
    assert.ok(!data.items.some((l) => l.lead_code === 'LD-AI-003'));

    // Sales Executive searching broadly must NOT see otherExecLead
    const execSearch = await request(app)
      .post('/api/v1/ai/search/leads')
      .set('Authorization', `Bearer ${execToken}`)
      .send({ query: 'Show all high priority leads in Indore or Ujjain' });
    assert.equal(execSearch.status, 200);
    assert.ok(!execSearch.body.data.items.some((l) => l.lead_code === 'LD-AI-003'));

    // Reject NoSQL operator injection
    const injectionRes = await request(app)
      .post('/api/v1/ai/search/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: 'Find leads where $where: 1 == 1' });
    assert.equal(injectionRes.status, 400);
  });

  it('4. Returns Who-to-Contact-Next Priority Queue & Daily Work Brief strictly scoped by role', async () => {
    const recRes = await request(app)
      .get('/api/v1/ai/leads/recommendations?limit=5')
      .set('Authorization', `Bearer ${execToken}`);
    assert.equal(recRes.status, 200);
    assert.ok(recRes.body.data.recommendedContacts.length >= 1);
    assert.ok(
      !recRes.body.data.recommendedContacts.some((c) => c.lead_code === 'LD-AI-003'),
      'Sales Executive recommendations must exclude other reps leads'
    );

    const briefRes = await request(app)
      .get('/api/v1/ai/workspace/daily-brief')
      .set('Authorization', `Bearer ${execToken}`);
    assert.equal(briefRes.status, 200);
    assert.equal(briefRes.body.data.mode, 'sales_scope');
    assert.ok(briefRes.body.data.stats.overdueActivities >= 1);
    assert.ok(briefRes.body.data.stats.overdueLeadFollowUps >= 1);
    assert.ok(briefRes.body.data.closingSoonDeals.length >= 1);
    assert.ok(Array.isArray(briefRes.body.data.suggestedTaskDrafts));
  });

  it('5. Generates AI Sales Analytics Insights for Admin and blocks HR role', async () => {
    const analyticsRes = await request(app)
      .post('/api/v1/ai/analytics/insights')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ range: 'all' });
    assert.equal(analyticsRes.status, 200);
    assert.ok(analyticsRes.body.data.verifiedMetrics.totalLeads >= 3);
    assert.ok(analyticsRes.body.data.executiveSummary.length > 20);
    assert.ok(Array.isArray(analyticsRes.body.data.priorityActions));

    const hrDenied = await request(app)
      .post('/api/v1/ai/analytics/insights')
      .set('Authorization', `Bearer ${hrToken}`)
      .send({ range: 'all' });
    assert.equal(hrDenied.status, 403);
  });

  it('6. Supports Admin AI Workflow Automation CRUD, manual test run, lifecycle hook trigger, and Admin-only RBAC', async () => {
    // Sales Executive cannot manage automations
    const execDenied = await request(app)
      .get('/api/v1/ai/automations')
      .set('Authorization', `Bearer ${execToken}`);
    assert.equal(execDenied.status, 403);

    // Admin fetches seeded defaults
    const listRes = await request(app)
      .get('/api/v1/ai/automations')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(listRes.status, 200);
    assert.ok(listRes.body.data.rules.length >= 1);

    // Admin creates custom rule
    const createRes = await request(app)
      .post('/api/v1/ai/automations')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Auto Brief High Value Lead',
        description: 'Summarize new leads with budget >= 100000 INR',
        trigger: 'lead_created',
        action: 'generate_lead_summary',
        conditions: { min_budget: 100000 },
        enabled: true,
      });
    assert.equal(createRes.status, 201);
    const ruleId = createRes.body.data.rule.id;

    // Manual test run against gymLeadNoWebsite
    const runRes = await request(app)
      .post(`/api/v1/ai/automations/${ruleId}/run`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ targetId: String(gymLeadNoWebsite._id) });
    assert.equal(runRes.status, 200);
    assert.equal(runRes.body.data.status, 'success');

    // Verify execution log recorded
    const logsRes = await request(app)
      .get('/api/v1/ai/automations/logs')
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(logsRes.status, 200);
    assert.ok(logsRes.body.data.logs.some((l) => String(l.ruleId) === String(ruleId)));

    // Clean up custom rule
    const delRes = await request(app)
      .delete(`/api/v1/ai/automations/${ruleId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    assert.equal(delRes.status, 200);
    assert.equal(await AIAutomationRule.countDocuments({ _id: ruleId }), 0);
    assert.ok((await AIAutomationLog.countDocuments({ ruleId })) >= 1);
  });

  it('7. Enforces Admin per-module AI feature toggles cleanly', async () => {
    const disableRes = await request(app)
      .patch('/api/v1/ai/admin/config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        modules: {
          assistant: true,
          leadIntelligence: true,
          communications: true,
          naturalSearch: false,
          analyticsInsights: true,
          dailyBrief: true,
          automations: true,
        },
      });
    assert.equal(disableRes.status, 200);
    assert.equal(disableRes.body.data.config.modules.naturalSearch, false);

    const blockedSearch = await request(app)
      .post('/api/v1/ai/search/leads')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: 'Find gym leads in Ujjain' });
    assert.equal(blockedSearch.status, 403);

    // Re-enable
    const enableRes = await request(app)
      .patch('/api/v1/ai/admin/config')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        modules: {
          assistant: true,
          leadIntelligence: true,
          communications: true,
          naturalSearch: true,
          analyticsInsights: true,
          dailyBrief: true,
          automations: true,
        },
      });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.body.data.config.modules.naturalSearch, true);
  });
});
