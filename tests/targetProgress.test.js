import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { setMailerTransporterOverride } from '../src/config/mailer.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/constants/rbac.js';
import { Deal, EmailLog, Notification, RolePermission, SalesTarget, User } from '../src/models/index.js';
import { hashPassword, signAccessToken } from '../src/utils/jwt.js';

const app = createApp();
let mongoServer;
const users = {};
const tokens = {};
let companyTarget;
let individualTarget;

describe('Team Sales Target Progress & Target Update API', () => {
  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Promise.all([User.syncIndexes(), Deal.syncIndexes()]);

    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.findOneAndUpdate(
        { role },
        { role, permissions },
        { upsert: true, new: true }
      );
    }

    const pw = await hashPassword('TargetPass#2026');
    users.admin = await User.create({
      first_name: 'Neha',
      last_name: 'Kapoor',
      username: 'neha.target.admin',
      email: 'neha.target@sosapient.test',
      password_hash: pw,
      role: 'Admin',
      status: 'active',
      must_change_password: false,
      department: 'Executive',
      designation: 'VP Sales',
    });

    users.manager = await User.create({
      first_name: 'Vikram',
      last_name: 'Shah',
      username: 'vikram.target.mgr',
      email: 'vikram.target@sosapient.test',
      password_hash: pw,
      role: 'Manager',
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Regional Sales Manager',
    });

    users.exec = await User.create({
      first_name: 'Rohan',
      last_name: 'Verma',
      username: 'rohan.target.exec',
      email: 'rohan.target@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      status: 'active',
      must_change_password: false,
      department: 'Sales',
      designation: 'Account Executive',
      manager_id: users.manager._id,
    });

    tokens.admin = signAccessToken(users.admin);
    tokens.manager = signAccessToken(users.manager);
    tokens.exec = signAccessToken(users.exec);

    const year = new Date().getFullYear();
    companyTarget = await SalesTarget.create({
      title: `FY ${year} Revenue Quota`,
      scope: 'Company',
      period: 'Yearly',
      period_label: `FY ${year}`,
      start_date: `${year}-01-01`,
      end_date: `${year}-12-31`,
      target_amount: 1000000,
      created_by: users.admin._id,
    });

    individualTarget = await SalesTarget.create({
      title: `FY ${year} Rohan Quota`,
      scope: 'Individual',
      period: 'Yearly',
      period_label: `FY ${year}`,
      start_date: `${year}-01-01`,
      end_date: `${year}-12-31`,
      target_amount: 400000,
      assigned_user_id: users.exec._id,
      created_by: users.admin._id,
    });

    await Deal.create([
      {
        deal_code: 'DL-TP-01',
        deal_title: 'Apex Enterprise Deal',
        company_name: 'Apex Tech',
        contact_person: 'Ravi Kiran',
        deal_value: 250000,
        pipeline_stage: 'Closed Won',
        deal_status: 'Won',
        probability: 100,
        assigned_to: users.exec._id,
        assigned_manager: users.manager._id,
        closed_at: new Date(),
      },
      {
        deal_code: 'DL-TP-02',
        deal_title: 'Summit Expansion',
        company_name: 'Summit Labs',
        contact_person: 'Ananya Sen',
        deal_value: 200000,
        pipeline_stage: 'Negotiation',
        deal_status: 'Open',
        probability: 75,
        assigned_to: users.exec._id,
        assigned_manager: users.manager._id,
        expected_closing_date: `${year}-12-20`,
      },
    ]);
  });

  after(async () => {
    setMailerTransporterOverride(null);
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  it('returns teamTargetProgress goals and member quota attainment on dashboard overview', async () => {
    const res = await request(app)
      .get('/api/v1/dashboard/overview?scope=company&range=all')
      .set('Authorization', `Bearer ${tokens.admin}`);

    assert.equal(res.status, 200);
    const tp = res.body.data.teamTargetProgress;
    assert.ok(tp);
    assert.equal(tp.goals[0].id, String(companyTarget._id));
    assert.equal(tp.goals[0].achievedAmount, 250000);
    assert.equal(tp.goals[0].weightedPipelineAmount, 150000);
    assert.equal(tp.goals[0].attainmentPct, 25);
    assert.equal(tp.goals[0].projectedPct, 40);

    const execRow = tp.members.find((m) => m.id === String(users.exec._id));
    assert.ok(execRow);
    assert.equal(execRow.targetAmount, 400000);
    assert.equal(execRow.achievedAmount, 250000);
    assert.equal(execRow.attainmentPct, 62.5);
    assert.equal(execRow.projectedPct, 100);
  });

  it('includes monthlyBreakdown and milestone achievement markers on each target goal', async () => {
    const year = new Date().getFullYear();
    const quarterlyTarget = await SalesTarget.create({
      title: `Q1 ${year} Expansion Quota`,
      scope: 'Team',
      period: 'Quarterly',
      period_label: `Q1 ${year}`,
      start_date: `${year}-01-01`,
      end_date: `${year}-03-31`,
      target_amount: 300000,
      assigned_manager_id: users.manager._id,
      created_by: users.admin._id,
    });

    await Deal.create([
      {
        deal_code: 'DL-TP-M1',
        deal_title: 'Jan Milestone Deal',
        company_name: 'Northstar Systems',
        contact_person: 'Meera Iyer',
        deal_value: 80000,
        pipeline_stage: 'Closed Won',
        deal_status: 'Won',
        probability: 100,
        assigned_to: users.exec._id,
        assigned_manager: users.manager._id,
        closed_at: new Date(`${year}-01-18T12:00:00Z`),
      },
      {
        deal_code: 'DL-TP-M2',
        deal_title: 'Feb Acceleration Deal',
        company_name: 'Beacon Cloud',
        contact_person: 'Karan Mehta',
        deal_value: 110000,
        pipeline_stage: 'Closed Won',
        deal_status: 'Won',
        probability: 100,
        assigned_to: users.exec._id,
        assigned_manager: users.manager._id,
        closed_at: new Date(`${year}-02-15T12:00:00Z`),
      },
      {
        deal_code: 'DL-TP-M3',
        deal_title: 'Mar Closing Deal',
        company_name: 'Horizon Bio',
        contact_person: 'Divya Nair',
        deal_value: 100000,
        pipeline_stage: 'Negotiation',
        deal_status: 'Open',
        probability: 80,
        assigned_to: users.exec._id,
        assigned_manager: users.manager._id,
        expected_closing_date: `${year}-03-25`,
      },
    ]);

    const res = await request(app)
      .get('/api/v1/dashboard/overview?scope=company&range=all')
      .set('Authorization', `Bearer ${tokens.admin}`);

    assert.equal(res.status, 200);
    const tp = res.body.data.teamTargetProgress;
    const qGoal = tp.goals.find((g) => g.id === String(quarterlyTarget._id));
    assert.ok(qGoal);
    assert.equal(qGoal.monthlyBreakdown.length, 3);
    assert.deepEqual(
      qGoal.monthlyBreakdown.map((m) => m.monthKey),
      [`${year}-01`, `${year}-02`, `${year}-03`]
    );

    const [jan, feb, mar] = qGoal.monthlyBreakdown;
    assert.equal(jan.monthlyTarget, 100000);
    assert.equal(jan.actualWon, 80000);
    assert.equal(jan.monthlyQuotaMet, false);
    assert.deepEqual(jan.crossedMilestones, [25]);

    assert.equal(feb.actualWon, 110000);
    assert.equal(feb.monthlyQuotaMet, true);
    assert.equal(feb.cumulativeWon, 190000);
    assert.deepEqual(feb.crossedMilestones, [50]);

    assert.equal(mar.weightedPipeline, 80000);
    assert.equal(mar.cumulativeProjected, 270000);
    assert.deepEqual(mar.projectedMilestones, [75]);

    const m25 = qGoal.milestones.find((m) => m.pct === 25);
    const m50 = qGoal.milestones.find((m) => m.pct === 50);
    const m75 = qGoal.milestones.find((m) => m.pct === 75);
    const m100 = qGoal.milestones.find((m) => m.pct === 100);
    assert.equal(m25.reached, true);
    assert.equal(m25.reachedMonthKey, `${year}-01`);
    assert.equal(m50.reached, true);
    assert.equal(m50.reachedMonthKey, `${year}-02`);
    assert.equal(m75.reached, false);
    assert.equal(m75.projectedReached, true);
    assert.equal(m75.projectedMonthKey, `${year}-03`);
    assert.equal(m100.reached, false);
    assert.equal(m100.projectedReached, false);
  });

  it('allows Admin to update quota via PATCH /api/v1/targets/:id and blocks Sales Executive', async () => {
    const denied = await request(app)
      .patch(`/api/v1/targets/${individualTarget._id}`)
      .set('Authorization', `Bearer ${tokens.exec}`)
      .send({ target_amount: 999999 });
    assert.equal(denied.status, 403);

    const invalidId = await request(app)
      .patch('/api/v1/targets/not-valid-id')
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({ target_amount: 500000 });
    assert.equal(invalidId.status, 400);

    const badAmount = await request(app)
      .patch(`/api/v1/targets/${individualTarget._id}`)
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({ target_amount: -500 });
    assert.equal(badAmount.status, 400);

    const ok = await request(app)
      .patch(`/api/v1/targets/${individualTarget._id}`)
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({ target_amount: 500000 });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.data.target_amount, 500000);
  });

  it('computes quarterlyBreakdown & annualBreakdown and dispatches idempotent milestone celebration notifications and email alerts', async () => {
    const year = new Date().getFullYear();
    const sentEmails = [];
    setMailerTransporterOverride({
      sendMail: async (payload) => {
        sentEmails.push({ to: payload.to, subject: payload.subject, html: payload.html });
        return { messageId: `<milestone-${sentEmails.length}@sosapient.test>` };
      },
    });

    const alertTarget = await SalesTarget.create({
      title: `FY ${year} Celebration Test Quota`,
      scope: 'Individual',
      period: 'Yearly',
      period_label: `FY ${year}`,
      start_date: `${year}-01-01`,
      end_date: `${year}-12-31`,
      target_amount: 200000,
      assigned_user_id: users.exec._id,
      assigned_manager_id: users.manager._id,
      milestone_alerts_enabled: true,
      milestone_email_alerts_enabled: true,
      milestone_thresholds: [25, 50, 75, 100],
      additional_alert_emails: ['vp.celebrate@sosapient.test'],
      created_by: users.admin._id,
    });

    // Clear any prior dispatches on alertTarget and trigger a Won deal creation via API
    // First check existing Won deals assigned to users.exec in this suite:
    // DL-TP-01 (250k) + DL-TP-M1 (80k) + DL-TP-M2 (110k) = 440k -> already >= 100% of 200k!
    const evalRes = await request(app)
      .post(`/api/v1/targets/${alertTarget._id}/evaluate-milestones`)
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(evalRes.status, 200);
    assert.equal(evalRes.body.data.dispatchedCount, 4);

    // Notifications created for Admin, Manager, and Exec per threshold (3 users * 4 thresholds = 12)
    const notifCount = await Notification.countDocuments({
      event_type: 'TARGET_MILESTONE_REACHED',
      entity_type: 'sales_target',
      entity_id: String(alertTarget._id),
    });
    assert.equal(notifCount, 12);

    // Emails sent to admin + manager + exec + additional_alert_emails (4 recipients * 4 milestones = 16)
    assert.equal(sentEmails.length, 16);
    assert.ok(sentEmails.some((e) => e.to === 'vp.celebrate@sosapient.test'));
    assert.ok(sentEmails.some((e) => e.subject.includes('Milestone Reached:')));

    const loggedCount = await EmailLog.countDocuments({
      email_type: 'system',
      subject: { $regex: /Celebration Test Quota/ },
      status: 'Sent',
    });
    assert.equal(loggedCount, 16);

    // Re-evaluating or loading dashboard must be 100% idempotent (0 new emails/notifications)
    const secondEval = await request(app)
      .post(`/api/v1/targets/${alertTarget._id}/evaluate-milestones`)
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(secondEval.status, 200);
    assert.equal(secondEval.body.data.dispatchedCount, 0);
    assert.equal(sentEmails.length, 16);

    // Dashboard overview exposes quarterlyBreakdown, annualBreakdown, alertConfig, and milestoneDispatches
    const dashRes = await request(app)
      .get('/api/v1/dashboard/overview?scope=company&range=all')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(dashRes.status, 200);
    const goal = dashRes.body.data.teamTargetProgress.goals.find(
      (g) => g.id === String(alertTarget._id)
    );
    assert.ok(goal);
    assert.equal(goal.quarterlyBreakdown.length, 4);
    assert.equal(goal.annualBreakdown.length, 1);
    assert.equal(goal.annualBreakdown[0].periodTarget, 200000);
    assert.equal(goal.milestoneDispatches.length, 4);
    assert.equal(goal.alertConfig.milestoneEmailAlertsEnabled, true);
    assert.deepEqual(goal.alertConfig.additionalAlertEmails, ['vp.celebrate@sosapient.test']);

    // Verify deal stage transition to Closed Won also triggers milestone evaluation automatically
    const freshTarget = await SalesTarget.create({
      title: `FY ${year} Stage Trigger Quota`,
      scope: 'Individual',
      period: 'Yearly',
      period_label: `FY ${year}`,
      start_date: `${year}-01-01`,
      end_date: `${year}-12-31`,
      target_amount: 1000000,
      assigned_user_id: users.exec._id,
      assigned_manager_id: users.manager._id,
      milestone_alerts_enabled: true,
      milestone_email_alerts_enabled: true,
      milestone_thresholds: [25, 50, 75, 100],
      created_by: users.admin._id,
    });

    // At 440k / 1,000k = 44% -> 25% dispatched on creation; close a 100k deal to cross 50% (540k = 54%)
    const stageDeal = await Deal.create({
      deal_code: 'DL-TP-STG1',
      deal_title: 'Stage Milestone Crossing Deal',
      company_name: 'Orbit Tech',
      contact_person: 'Sanya Gupta',
      deal_value: 100000,
      pipeline_stage: 'Negotiation',
      deal_status: 'Open',
      probability: 80,
      assigned_to: users.exec._id,
      assigned_manager: users.manager._id,
    });

    const stageRes = await request(app)
      .patch(`/api/v1/deals/${stageDeal._id}/stage`)
      .set('Authorization', `Bearer ${tokens.exec}`)
      .send({ pipeline_stage: 'Closed Won' });
    assert.equal(stageRes.status, 200);

    const updatedFresh = await SalesTarget.findById(freshTarget._id).lean();
    assert.deepEqual(
      updatedFresh.milestone_dispatches.map((d) => d.pct).sort((a, b) => a - b),
      [25, 50]
    );

    // Non-managers cannot call manual evaluate endpoint
    const execDenied = await request(app)
      .post(`/api/v1/targets/${alertTarget._id}/evaluate-milestones`)
      .set('Authorization', `Bearer ${tokens.exec}`);
    assert.equal(execDenied.status, 403);

    setMailerTransporterOverride(null);
  });
});
