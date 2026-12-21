import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { DEFAULT_SCORING_RULES } from '../src/constants/scoring.js';
import { sanitizeLayoutForScope } from '../src/controllers/analytics.controller.js';
import { interpolateEmailTemplate } from '../src/controllers/email.controller.js';
import * as models from '../src/models/index.js';
import {
  buildMonthlyPipelineForecast,
  buildRepWinLossTrends,
  buildRevenueForecast,
  buildTeamTargetProgress,
} from '../src/services/dashboard.service.js';
import { evaluateLeadAgainstRules } from '../src/services/scoring.service.js';
import { buildSalesAnalyticsCsv } from '../src/utils/analyticsCsv.js';
import { sanitizeCsvCell } from '../src/utils/csv.js';
import { sanitizeNoSqlPayload } from '../src/utils/sanitize.js';

const app = createApp();

describe('Sosapient CRM Standalone Express + MongoDB Backend', () => {
  // Several endpoints (e.g. forgot-password) legitimately query MongoDB;
  // run against an in-memory instance so the suite stays hermetic.
  let mongoServer;
  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await models.User.syncIndexes();
  });
  after(async () => {
    await mongoose.disconnect();
    await mongoServer.stop();
  });

  describe('HTTP App, Health Check & Security Middleware', () => {
    it('GET /api/v1/health returns 200 OK with structured envelope and Helmet headers', async () => {
      const res = await request(app).get('/api/v1/health');
      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.data.status, 'ok');
      assert.equal(res.body.data.service, 'Sosapient-crm-backend');
      assert.equal(res.headers['x-content-type-options'], 'nosniff');
    });

    it('rejects unauthenticated access to protected CRM routes with 401', async () => {
      const endpoints = [
        '/api/v1/leads',
        '/api/v1/deals',
        '/api/v1/employees',
        '/api/v1/dashboard/overview',
        '/api/v1/dashboard/export',
        '/api/v1/dashboard/tv-overview',
        '/api/v1/admin/users',
        '/api/v1/admin/scoring-rules',
        '/api/v1/ai/health',
        '/api/v1/ai/conversations',
        '/api/v1/ai/admin/config',
      ];
      for (const path of endpoints) {
        const res = await request(app).get(path);
        assert.equal(res.status, 401, `Expected 401 for ${path}`);
        assert.equal(res.body.success, false);
      }
    });

    it('enforces CSRF header X-Requested-With on refresh and logout endpoints', async () => {
      const refreshRes = await request(app).post('/api/v1/auth/refresh');
      assert.equal(refreshRes.status, 403);
      assert.match(refreshRes.body.error, /CSRF/i);

      const logoutRes = await request(app).post('/api/v1/auth/logout');
      assert.equal(logoutRes.status, 403);
    });

    it('validates login & registration payloads strictly via Zod (400 on invalid input)', async () => {
      const badLogin = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'not-an-email', password: '' });
      assert.equal(badLogin.status, 400);
      assert.equal(badLogin.body.success, false);

      const weakRegister = await request(app)
        .post('/api/v1/auth/register')
        .send({ firstName: 'A', lastName: 'B', email: 'a@b.com', password: '123' });
      assert.equal(weakRegister.status, 400);
      assert.match(weakRegister.body.error, /at least 8/i);
    });

    it('returns neutral non-enumerating 200 response for forgot-password', async () => {
      const res = await request(app)
        .post('/api/v1/auth/forgot-password')
        .send({ email: 'unknown@company.io' });
      assert.equal(res.status, 200);
      assert.equal(res.body.success, true);
      assert.match(res.body.data.message, /If an active internal account exists/i);
    });

    it('blocks disallowed CORS origins with 403', async () => {
      const res = await request(app)
        .get('/api/v1/health')
        .set('Origin', 'https://malicious-site.example');
      assert.equal(res.status, 403);
    });

    it('returns structured 404 for unknown API routes', async () => {
      const res = await request(app).get('/api/v1/does-not-exist');
      assert.equal(res.status, 404);
      assert.equal(res.body.success, false);
    });

    it('validates public inquiry payloads via Zod and rejects honeypot spam with 400', async () => {
      const invalidRes = await request(app)
        .post('/api/v1/public/inquiries')
        .send({ fullName: 'A', email: 'bad-email', message: 'short' });
      assert.equal(invalidRes.status, 400);
      assert.equal(invalidRes.body.success, false);

      const spamRes = await request(app).post('/api/v1/public/inquiries').send({
        fullName: 'Bot User',
        email: 'bot@example.com',
        message: 'Automated spam message body with sufficient length.',
        website: 'https://spam-link.example',
      });
      assert.equal(spamRes.status, 400);
      assert.equal(spamRes.body.success, false);

      const forgotSpam = await request(app)
        .post('/api/v1/auth/forgot-password')
        .send({ email: 'bot@example.com', website: 'https://spam.example' });
      assert.equal(forgotSpam.status, 400);
    });
  });

  describe('Security Utilities & Sanitizers', () => {
    it('strips NoSQL operator keys ($ne, $gt, dotted paths, __proto__)', () => {
      const dirty = {
        email: { $ne: null },
        'profile.role': 'Admin',
        safe: 'hello',
        nested: { $where: '1==1', ok: true },
      };
      const clean = sanitizeNoSqlPayload(dirty);
      assert.deepEqual(clean, { email: {}, safe: 'hello', nested: { ok: true } });
    });

    it('neutralizes CSV formula injection payloads (=, +, -, @)', () => {
      assert.equal(sanitizeCsvCell('=CMD("calc")'), `"'=CMD(""calc"")"`);
      assert.equal(sanitizeCsvCell('+1+1'), `"'` + `+1+1"`);
      assert.equal(sanitizeCsvCell('Normal Corp'), '"Normal Corp"');
    });
  });

  describe('Mongoose Models & Domain Services', () => {
    it('exports all 32 compiled Mongoose models including AI Assistant, Automation, ClientMeeting, DealQuote, Invoice, and ContractRenewal collections', () => {
      const modelNames = Object.keys(models);
      assert.equal(modelNames.length, 32);
      assert.ok(modelNames.includes('User'));
      assert.ok(modelNames.includes('Lead'));
      assert.ok(modelNames.includes('Customer'));
      assert.ok(modelNames.includes('Deal'));
      assert.ok(modelNames.includes('LeadScoringRule'));
      assert.ok(modelNames.includes('UserDashboardLayout'));
      assert.ok(modelNames.includes('Inquiry'));
      assert.ok(modelNames.includes('AIKnowledgeDocument'));
      assert.ok(modelNames.includes('AIKnowledgeChunk'));
      assert.ok(modelNames.includes('AIConversation'));
      assert.ok(modelNames.includes('AIMessage'));
      assert.ok(modelNames.includes('AIUsageLog'));
      assert.ok(modelNames.includes('AIAutomationRule'));
      assert.ok(modelNames.includes('AIAutomationLog'));
      assert.ok(modelNames.includes('ClientMeeting'));
      assert.ok(modelNames.includes('DealQuote'));
      assert.ok(modelNames.includes('Invoice'));
      assert.ok(modelNames.includes('ContractRenewal'));
    });

    it('evaluates automated lead scoring rules accurately across Hot, Warm, and Lost leads', () => {
      const config = { enabled: true, hotThreshold: 70, warmThreshold: 40, autoSyncPriority: false };

      const hotEval = evaluateLeadAgainstRules(
        {
          estimated_budget: 150000,
          designation: 'VP of Engineering',
          lead_source: 'Referral',
          lead_status: 'Negotiation',
          phone: '+1 415 555 0100',
        },
        { emailCount: 2, inboundEmailCount: 1, activityCount: 2 },
        DEFAULT_SCORING_RULES,
        config
      );
      assert.equal(hotEval.score, 100);
      assert.equal(hotEval.tier, 'Hot');
      assert.ok(hotEval.breakdown.length >= 6);

      const lostEval = evaluateLeadAgainstRules(
        {
          estimated_budget: 10000,
          designation: 'Analyst',
          lead_source: 'Cold Outreach',
          lead_status: 'Lost',
          phone: '',
        },
        { emailCount: 0, inboundEmailCount: 0, activityCount: 0 },
        DEFAULT_SCORING_RULES,
        config
      );
      assert.equal(lostEval.score, 0);
      assert.equal(lostEval.tier, 'Cold');
    });

    it('interpolates email template merge variables cleanly', () => {
      const rendered = interpolateEmailTemplate(
        'Hi {{first_name}} at {{ company_name }} — {{interested_service}}',
        { first_name: 'Sarah', company_name: 'Meridian', interested_service: 'Cloud CRM' }
      );
      assert.equal(rendered, 'Hi Sarah at Meridian — Cloud CRM');
    });

    it('sanitizes and whitelists user dashboard layouts per scope', () => {
      const clean = sanitizeLayoutForScope('sales', {
        kpiOrder: ['kpi_won_revenue', 'injected_malicious_id'],
        hiddenKpis: ['kpi_open_deals', 'fake_id'],
        widgetOrder: ['w_recent_leads'],
        hiddenWidgets: [],
        widgetSpans: { w_recent_leads: '12', w_leads_status: '999' },
      });
      assert.equal(clean.kpiOrder[0], 'kpi_won_revenue');
      assert.ok(!clean.kpiOrder.includes('injected_malicious_id'));
      assert.ok(clean.widgetOrder.includes('w_target_progress'));
      assert.ok(clean.widgetOrder.includes('w_pipeline_forecast'));
      assert.ok(clean.widgetOrder.includes('w_revenue_forecast'));
      assert.deepEqual(clean.hiddenKpis, ['kpi_open_deals']);
      assert.deepEqual(clean.widgetSpans, { w_recent_leads: '12' });
    });

    it('computes projected Q3 and Q4 sales milestones from Won deals, weighted pipeline, previous-year actuals, and targets', () => {
      const forecast = buildRevenueForecast({
        referenceDate: new Date('2026-12-16T00:00:00Z'),
        targets: [
          {
            scope: 'Company',
            period: 'Yearly',
            period_label: 'FY 2026',
            start_date: '2026-01-01',
            target_amount: 1000000,
          },
          {
            scope: 'Company',
            period: 'Quarterly',
            period_label: 'Q4 2026',
            start_date: '2026-10-01',
            target_amount: 400000,
          },
        ],
        deals: [
          {
            deal_status: 'Won',
            deal_value: 100000,
            closed_at: new Date('2025-08-12T00:00:00Z'),
          },
          {
            deal_status: 'Won',
            deal_value: 200000,
            closed_at: new Date('2025-11-19T00:00:00Z'),
          },
          {
            deal_status: 'Won',
            deal_value: 200000,
            closed_at: new Date('2026-08-18T00:00:00Z'),
          },
          {
            deal_status: 'Won',
            deal_value: 150000,
            closed_at: new Date('2026-12-05T00:00:00Z'),
          },
          {
            deal_status: 'Open',
            deal_value: 200000,
            probability: 75,
            pipeline_stage: 'Negotiation',
            expected_closing_date: '2026-12-28',
          },
        ],
      });

      assert.equal(forecast.fiscalYear, 2026);
      assert.equal(forecast.previousFiscalYear, 2025);
      assert.equal(forecast.annualQuota.target, 1000000);
      assert.equal(forecast.annualQuota.hasExplicitAnnualTarget, true);
      assert.equal(forecast.annualQuota.monthlyRunRate, 83333);
      assert.equal(forecast.annualQuota.ytdClosedWon, 350000);
      assert.equal(forecast.annualQuota.ytdAttainmentPct, 35);
      assert.equal(forecast.monthlyMilestones.length, 6);
      assert.equal(forecast.quarters.q3.actualWon, 200000);
      assert.equal(forecast.quarters.q3.previousYearActual, 100000);
      assert.equal(forecast.quarters.q3.yoyGrowthPct, 100);
      assert.equal(forecast.quarters.q3.target, 250000);
      assert.equal(forecast.quarters.q4.actualWon, 150000);
      assert.equal(forecast.quarters.q4.previousYearActual, 200000);
      assert.equal(forecast.quarters.q4.weightedPipeline, 150000);
      assert.equal(forecast.quarters.q4.projectedTotal, 300000);
      assert.equal(forecast.quarters.q4.yoyGrowthPct, 50);
      assert.equal(forecast.quarters.q4.bestCaseTotal, 350000);
      assert.equal(forecast.quarters.q4.target, 400000);
      assert.equal(forecast.quarters.combined.projectedTotal, 500000);
      assert.equal(forecast.quarters.combined.previousYearActual, 300000);
      assert.equal(forecast.monthlyMilestones[1].previousYearWon, 100000);
      assert.equal(forecast.monthlyMilestones[4].previousYearWon, 200000);
    });

    it('projects expected weighted, commit, and unweighted pipeline values across future months', () => {
      const forecast = buildMonthlyPipelineForecast({
        referenceDate: new Date(2026, 11, 17), // Dec 17, 2026
        monthsAhead: 12,
        targets: [
          {
            scope: 'Company',
            period: 'Yearly',
            start_date: '2026-01-01',
            target_amount: 1200000,
          },
        ],
        deals: [
          {
            deal_status: 'Won',
            deal_value: 100000,
            closed_at: '2026-12-05',
          },
          {
            deal_status: 'Open',
            deal_value: 200000,
            probability: 75,
            pipeline_stage: 'Negotiation',
            expected_closing_date: '2026-12-28',
          },
          {
            deal_status: 'Open',
            deal_value: 100000,
            probability: 50,
            pipeline_stage: 'Proposal',
            expected_closing_date: '2027-01-15',
          },
          {
            deal_status: 'Open',
            deal_value: 80000,
            probability: 80,
            pipeline_stage: 'Contract Sent',
            expected_closing_date: '2027-02-10',
          },
          {
            deal_status: 'Open',
            deal_value: 50000,
            probability: 40,
            pipeline_stage: 'Needs Analysis',
            expected_closing_date: '', // unscheduled -> current month fallback
          },
        ],
      });

      assert.equal(forecast.months.length, 12);
      assert.equal(forecast.months[0].monthKey, '2026-12');
      assert.equal(forecast.months[1].monthKey, '2027-01');
      assert.equal(forecast.months[2].monthKey, '2027-02');

      // Dec 2026: 100k won + (200k*75% + 50k*40% = 170k weighted), 250k unweighted, 200k commit
      assert.equal(forecast.months[0].actualWon, 100000);
      assert.equal(forecast.months[0].weightedPipeline, 170000);
      assert.equal(forecast.months[0].unweightedPipeline, 250000);
      assert.equal(forecast.months[0].upsideRemaining, 80000);
      assert.equal(forecast.months[0].commitPipeline, 200000);
      assert.equal(forecast.months[0].projectedRevenue, 270000);
      assert.equal(forecast.months[0].overdueOrUnscheduledCount, 1);

      // Jan 2027: 50k weighted, 100k unweighted, 0 commit
      assert.equal(forecast.months[1].weightedPipeline, 50000);
      assert.equal(forecast.months[1].unweightedPipeline, 100000);
      assert.equal(forecast.months[1].commitPipeline, 0);

      // Feb 2027: 64k weighted, 80k unweighted, 80k commit
      assert.equal(forecast.months[2].weightedPipeline, 64000);
      assert.equal(forecast.months[2].commitPipeline, 80000);

      assert.equal(forecast.summary.totalWeightedPipeline, 284000);
      assert.equal(forecast.summary.totalUnweightedPipeline, 430000);
      assert.equal(forecast.summary.totalCommitPipeline, 280000);
      assert.equal(forecast.summary.peakMonthLabel, 'Dec 2026');
    });

    it('computes monthly win/loss conversion rate trends per sales representative', () => {
      const refDate = new Date(2026, 11, 17);
      const result = buildRepWinLossTrends({
        referenceDate: refDate,
        monthsBack: 3,
        reps: [
          { _id: 'rep-1', name: 'Ava Lin', designation: 'Senior AE' },
          { _id: 'rep-2', name: 'Marcus Cole', designation: 'Account Executive' },
        ],
        deals: [
          {
            assigned_to: 'rep-1',
            deal_status: 'Won',
            deal_value: 60000,
            closed_at: '2026-10-12',
          },
          {
            assigned_to: 'rep-1',
            deal_status: 'Lost',
            deal_value: 20000,
            closed_at: '2026-10-20',
          },
          {
            assigned_to: 'rep-2',
            deal_status: 'Open',
            deal_value: 30000,
            created_at: '2026-10-15',
          },
          {
            assigned_to: 'rep-2',
            deal_status: 'Lost',
            deal_value: 15000,
            closed_at: '2026-11-05',
          },
          {
            assigned_to: 'rep-2',
            deal_status: 'Lost',
            deal_value: 25000,
            closed_at: '2026-11-18',
          },
          {
            assigned_to: 'rep-1',
            deal_status: 'Won',
            deal_value: 80000,
            closed_at: '2026-12-03',
          },
          {
            assigned_to: 'rep-1',
            deal_status: 'Won',
            deal_value: 40000,
            closed_at: '2026-12-10',
          },
          {
            assigned_to: 'rep-2',
            deal_status: 'Won',
            deal_value: 50000,
            closed_at: '2026-12-08',
          },
          {
            assigned_to: 'rep-2',
            deal_status: 'Lost',
            deal_value: 10000,
            closed_at: '2026-12-14',
          },
          {
            assigned_to: 'rep-2',
            deal_status: 'Open',
            deal_value: 45000,
            created_at: '2026-12-16',
          },
        ],
      });

      assert.equal(result.months.length, 3);
      assert.equal(result.months[0].monthKey, '2026-10');
      assert.equal(result.months[1].monthKey, '2026-11');
      assert.equal(result.months[2].monthKey, '2026-12');

      assert.equal(result.months[0]['rep_rep-1_winRate'], 50);
      assert.equal(result.months[0]['rep_rep-2_winRate'], null);
      assert.equal(result.months[0]['rep_rep-2_open'], 1);
      assert.equal(result.months[0].teamWinRate, 50);

      assert.equal(result.months[1]['rep_rep-1_winRate'], null);
      assert.equal(result.months[1]['rep_rep-2_winRate'], 0);
      assert.equal(result.months[1].teamWinRate, 0);

      assert.equal(result.months[2]['rep_rep-1_winRate'], 100);
      assert.equal(result.months[2]['rep_rep-2_winRate'], 50);
      assert.equal(result.months[2]['rep_rep-2_open'], 1);
      assert.equal(result.months[2].teamWinRate, 75);

      assert.equal(result.summary.totalWon, 4);
      assert.equal(result.summary.totalLost, 4);
      assert.equal(result.summary.totalClosed, 8);
      assert.equal(result.summary.teamWinRate, 50);
      assert.equal(result.summary.topCloserName, 'Ava Lin');
      assert.equal(result.summary.topCloserWinRate, 75);

      const ava = result.reps.find((r) => r.id === 'rep-1');
      const marcus = result.reps.find((r) => r.id === 'rep-2');
      assert.equal(ava.winRate, 75);
      assert.equal(ava.wonValue, 180000);
      assert.equal(ava.trendDeltaPct, 50);
      assert.equal(marcus.winRate, 25);
      assert.equal(marcus.openCount, 2);
      assert.equal(marcus.trendDeltaPct, 50);
    });

    it('formats sales analytics reports and rep metrics as formula-safe CSV', () => {
      const csv = buildSalesAnalyticsCsv(
        {
          mode: 'company',
          kpis: {
            totalRevenue: 450000,
            openPipelineValue: 320000,
            avgDealValue: 150000,
            winRate: 60,
            wonDeals: 3,
            lostDeals: 2,
            openDeals: 4,
            totalDeals: 9,
            totalLeads: 20,
            convertedLeads: 5,
            conversionRate: 25,
            targetAmount: 1000000,
            targetAchievementPct: 45,
          },
          monthlySeries: [{ month: 'Dec', revenue: 150000, pipeline: 250000, dealsClosed: 1 }],
          pipelineForecast: {
            months: [
              {
                label: 'Dec 2026',
                actualWon: 150000,
                weightedPipeline: 180000,
                commitPipeline: 200000,
                projectedRevenue: 330000,
                unweightedPipeline: 320000,
                monthlyTarget: 100000,
                openDealsCount: 4,
                avgWinProbability: 56,
              },
            ],
          },
          leadsBySource: [{ source: '=CMD|calc', count: 8, percentage: 40 }],
          dealsPipeline: [{ stage: 'Negotiation', count: 2, value: 200000 }],
          executivePerformance: [
            {
              id: 'r1',
              name: 'Ava Lin',
              designation: 'Senior AE',
              leadsAssigned: 12,
              leadsConverted: 4,
              conversionRate: 33.3,
              dealsClosed: 3,
              revenue: 450000,
              target: 600000,
              targetAchievement: 75,
            },
          ],
          repWinLossTrends: {
            reps: [
              {
                id: 'r1',
                name: 'Ava Lin',
                designation: 'Senior AE',
                wonCount: 3,
                lostCount: 1,
                openCount: 2,
                winRate: 75,
                trendDeltaPct: 12.5,
                wonValue: 450000,
              },
            ],
            months: [
              { label: 'Dec 2026', teamWon: 3, teamLost: 1, teamClosed: 4, teamWinRate: 75 },
            ],
          },
        },
        { rangeLabel: 'Last 12 Months', generatedAt: '2026-12-17T12:00:00.000Z' }
      );

      assert.match(csv, /"Sales Analytics Report Summary"/);
      assert.match(csv, /"Total Closed Won Revenue \(INR\)","450000"/);
      assert.match(csv, /"Predictive Pipeline Revenue Forecast"/);
      assert.match(csv, /"Sales Representative Performance & Win\/Loss Metrics"/);
      assert.match(csv, /"Ava Lin","Senior AE","12","4","33\.3","3","1","2","75","12\.5","450000","600000","75"/);
      assert.match(csv, /"'=CMD\|calc"/);
    });

    it('computes team sales target attainment, time pace, weighted projection, and rep breakdown', () => {
      const result = buildTeamTargetProgress({
        scope: 'company',
        referenceDate: new Date('2026-07-02T12:00:00Z'),
        reps: [
          { _id: 'rep-a', name: 'Ava Lin', designation: 'Senior AE' },
          { _id: 'rep-b', name: 'Marcus Cole', designation: 'AE' },
        ],
        teamMemberIdsByManager: { 'mgr-1': ['rep-a', 'rep-b'] },
        targets: [
          {
            _id: 't-co',
            title: 'FY 2026 Company Quota',
            scope: 'Company',
            period: 'Yearly',
            period_label: 'FY 2026',
            start_date: '2026-01-01',
            end_date: '2026-12-31',
            target_amount: 1000000,
          },
          {
            _id: 't-rep-a',
            title: 'Ava Annual Quota',
            scope: 'Individual',
            period: 'Yearly',
            period_label: 'FY 2026',
            start_date: '2026-01-01',
            end_date: '2026-12-31',
            target_amount: 500000,
            assigned_user_id: 'rep-a',
          },
          {
            _id: 't-rep-b',
            title: 'Marcus Annual Quota',
            scope: 'Individual',
            period: 'Yearly',
            period_label: 'FY 2026',
            start_date: '2026-01-01',
            end_date: '2026-12-31',
            target_amount: 400000,
            assigned_user_id: 'rep-b',
          },
        ],
        deals: [
          {
            assigned_to: 'rep-a',
            deal_status: 'Won',
            deal_value: 350000,
            closed_at: '2026-04-10',
          },
          {
            assigned_to: 'rep-b',
            deal_status: 'Won',
            deal_value: 150000,
            closed_at: '2026-05-15',
          },
          {
            assigned_to: 'rep-a',
            deal_status: 'Open',
            deal_value: 200000,
            probability: 75,
            expected_closing_date: '2026-09-20',
          },
          {
            assigned_to: 'rep-b',
            deal_status: 'Open',
            deal_value: 100000,
            probability: 50,
            expected_closing_date: '2026-11-10',
          },
        ],
      });

      assert.equal(result.goals.length, 3);
      assert.equal(result.goals[0].id, 't-co');
      assert.equal(result.goals[0].achievedAmount, 500000);
      assert.equal(result.goals[0].attainmentPct, 50);
      assert.equal(result.goals[0].weightedPipelineAmount, 200000); // 150k + 50k
      assert.equal(result.goals[0].projectedTotal, 700000);
      assert.equal(result.goals[0].projectedPct, 70);
      assert.equal(result.goals[0].remainingAmount, 500000);
      assert.equal(result.goals[0].expectedPacePct, 50);

      const ava = result.members.find((m) => m.id === 'rep-a');
      const marcus = result.members.find((m) => m.id === 'rep-b');
      assert.equal(ava.attainmentPct, 70); // 350k / 500k
      assert.equal(ava.projectedPct, 100); // (350k + 150k) / 500k
      assert.equal(ava.status, 'On Track');
      assert.equal(marcus.attainmentPct, 37.5); // 150k / 400k
      assert.equal(result.summary.onTrackMembersCount, 1);
      assert.equal(result.summary.quotaHoldersCount, 2);
    });
  });
});
