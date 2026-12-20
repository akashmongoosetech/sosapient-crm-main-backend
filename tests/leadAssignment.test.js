import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { DEFAULT_ROLE_PERMISSIONS } from '../src/constants/rbac.js';
import {
  Deal,
  Employee,
  Lead,
  LeadAssignmentHistory,
  RolePermission,
  User,
} from '../src/models/index.js';
import { formatINR } from '../src/utils/currency.js';
import { hashPassword, signAccessToken } from '../src/utils/jwt.js';

const app = createApp();
let mongoServer;

const users = {};
const tokens = {};
const employees = {};

describe('Sosapient CRM — INR Currency, Role-Based Lead Assignment & Conversion Suite', () => {
  before(async () => {
    mongoServer = await MongoMemoryServer.create();
    await mongoose.connect(mongoServer.getUri());
    await Deal.syncIndexes();

    for (const [role, permissions] of Object.entries(DEFAULT_ROLE_PERMISSIONS)) {
      await RolePermission.findOneAndUpdate(
        { role },
        { role, permissions },
        { upsert: true, new: true }
      );
    }

    const pw = await hashPassword('TestPass#2026');

    users.admin = await User.create({
      first_name: 'Aarav',
      last_name: 'Admin',
      email: 'admin.asgn@sosapient.test',
      password_hash: pw,
      role: 'Admin',
      status: 'active',
      department: 'Executive',
      designation: 'CRM Admin',
    });

    users.manager = await User.create({
      first_name: 'Meera',
      last_name: 'Manager',
      email: 'manager.asgn@sosapient.test',
      password_hash: pw,
      role: 'Manager',
      status: 'active',
      department: 'Sales',
      designation: 'Regional Sales Manager',
    });

    users.hr = await User.create({
      first_name: 'Neha',
      last_name: 'HR',
      email: 'hr.asgn@sosapient.test',
      password_hash: pw,
      role: 'HR',
      status: 'active',
      department: 'People Operations',
      designation: 'HR Operations Lead',
    });

    users.execA = await User.create({
      first_name: 'Rohan',
      last_name: 'Verma',
      email: 'execa.asgn@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      status: 'active',
      department: 'Sales',
      designation: 'Senior Sales Executive',
      manager_id: users.manager._id,
    });

    users.execB = await User.create({
      first_name: 'Kavya',
      last_name: 'Nair',
      email: 'execb.asgn@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      status: 'active',
      department: 'Sales',
      designation: 'Enterprise Account Executive',
      manager_id: users.manager._id,
    });

    users.execExternal = await User.create({
      first_name: 'Vikram',
      last_name: 'OtherTeam',
      email: 'execext.asgn@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      status: 'active',
      department: 'Enterprise Sales',
      designation: 'Sales Executive',
      manager_id: null,
    });

    users.execInactive = await User.create({
      first_name: 'Inactive',
      last_name: 'Rep',
      email: 'inactive.asgn@sosapient.test',
      password_hash: pw,
      role: 'Sales Executive',
      status: 'inactive',
      department: 'Sales',
      designation: 'Sales Executive',
      manager_id: users.manager._id,
    });

    // Preserved Employee records backing Sales Executive metadata
    employees.execA = await Employee.create({
      employee_code: 'EMP-9001',
      first_name: 'Rohan',
      last_name: 'Verma',
      email: users.execA.email,
      department: 'Sales',
      designation: 'Senior Sales Executive',
      joining_date: '2025-01-15',
      employment_status: 'Active',
      assigned_role: 'Sales Executive',
      user_id: users.execA._id,
    });

    employees.execB = await Employee.create({
      employee_code: 'EMP-9002',
      first_name: 'Kavya',
      last_name: 'Nair',
      email: users.execB.email,
      department: 'Sales',
      designation: 'Enterprise Account Executive',
      joining_date: '2025-02-10',
      employment_status: 'Active',
      assigned_role: 'Sales Executive',
      user_id: users.execB._id,
    });

    employees.execExternal = await Employee.create({
      employee_code: 'EMP-9003',
      first_name: 'Vikram',
      last_name: 'OtherTeam',
      email: users.execExternal.email,
      department: 'Enterprise Sales',
      designation: 'Sales Executive',
      joining_date: '2025-03-01',
      employment_status: 'Active',
      assigned_role: 'Sales Executive',
      user_id: users.execExternal._id,
    });

    employees.execInactive = await Employee.create({
      employee_code: 'EMP-9004',
      first_name: 'Inactive',
      last_name: 'Rep',
      email: users.execInactive.email,
      department: 'Sales',
      designation: 'Sales Executive',
      joining_date: '2024-06-01',
      employment_status: 'Inactive',
      assigned_role: 'Sales Executive',
      user_id: users.execInactive._id,
    });

    for (const [key, doc] of Object.entries(users)) {
      tokens[key] = signAccessToken(doc);
    }
  });

  after(async () => {
    await mongoose.disconnect();
    if (mongoServer) await mongoServer.stop();
  });

  it('Scenario 7: Formats INR using Indian numbering system and defaults new leads to INR', async () => {
    assert.equal(formatINR(1000), '₹1,000');
    assert.equal(formatINR(10000), '₹10,000');
    assert.equal(formatINR(100000), '₹1,00,000');
    assert.equal(formatINR(1500000), '₹15,00,000');

    const res = await request(app)
      .post('/api/v1/leads')
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({
        first_name: 'Siddharth',
        last_name: 'Mehta',
        company_name: 'Bharati Cloud Tech',
        email: 'siddharth@bharaticloud.in',
        phone: '+91 98111 22334',
        lead_source: 'Website',
        estimated_budget: 1500000,
      });

    assert.equal(res.status, 201);
    assert.equal(res.body.data.currency, 'INR');
    assert.equal(res.body.data.estimated_budget, 1500000);
    assert.equal(res.body.data.assignment_status, 'UNASSIGNED');
    assert.equal(res.body.data.assigned_to, null);
  });

  it('Scenario 1: Admin assigns 1 lead to Sales Executive A and logs assignment history', async () => {
    const unassignedLead = await Lead.findOne({ email: 'siddharth@bharaticloud.in' });
    assert.ok(unassignedLead);

    const assignRes = await request(app)
      .patch(`/api/v1/leads/${unassignedLead._id}/assign`)
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({
        assignedTo: String(users.execA._id),
        reason: 'Assigned to North India rep',
      });

    assert.equal(assignRes.status, 200);
    assert.equal(assignRes.body.data.assignedCount, 1);
    assert.equal(assignRes.body.data.newlyAssignedCount, 1);

    const updated = await Lead.findById(unassignedLead._id);
    assert.equal(String(updated.assigned_to), String(users.execA._id));
    assert.equal(updated.assignment_status, 'ASSIGNED');
    assert.equal(String(updated.assigned_by), String(users.admin._id));
    assert.ok(updated.assigned_at);

    const history = await LeadAssignmentHistory.find({ lead_id: unassignedLead._id });
    assert.equal(history.length, 1);
    assert.equal(history[0].action_type, 'ASSIGNED');
    assert.equal(history[0].previous_owner_id, null);
    assert.equal(String(history[0].new_owner_id), String(users.execA._id));

    const execALeads = await request(app)
      .get('/api/v1/leads/assigned-to-me')
      .set('Authorization', `Bearer ${tokens.execA}`);
    assert.equal(execALeads.status, 200);
    assert.equal(execALeads.body.data.items.length, 1);
    assert.equal(execALeads.body.data.items[0].id, String(unassignedLead._id));
  });

  it('Scenario 2: Manager bulk-assigns 10 leads to Sales Executive B with zero duplicate history on repeat', async () => {
    const bulkLeadDocs = [];
    for (let i = 1; i <= 10; i += 1) {
      const doc = await Lead.create({
        lead_code: `LD-BULK-${String(i).padStart(2, '0')}`,
        first_name: `BulkLead${i}`,
        last_name: 'Client',
        company_name: `Indus Corp ${i}`,
        email: `bulk${i}@induscorp.in`,
        lead_source: 'LinkedIn',
        lead_status: 'New',
        estimated_budget: 100000 * i,
        currency: 'INR',
        assigned_to: null,
        assignment_status: 'UNASSIGNED',
        created_by: users.manager._id,
      });
      bulkLeadDocs.push(doc);
    }

    const bulkIds = bulkLeadDocs.map((d) => String(d._id));

    const res = await request(app)
      .post('/api/v1/leads/bulk-assign')
      .set('Authorization', `Bearer ${tokens.manager}`)
      .send({
        leadIds: bulkIds,
        assignedTo: String(users.execB._id),
        reason: 'Q4 territory batch distribution',
      });

    assert.equal(res.status, 200);
    assert.equal(res.body.data.assignedCount, 10);
    assert.equal(res.body.data.newlyAssignedCount, 10);
    assert.equal(res.body.data.reassignedCount, 0);
    assert.equal(res.body.data.failedCount, 0);

    const historyCount = await LeadAssignmentHistory.countDocuments({
      lead_id: { $in: bulkLeadDocs.map((d) => d._id) },
    });
    assert.equal(historyCount, 10);

    // Repeating exact same bulk assignment must skip all 10 and create 0 duplicate history records
    const repeatRes = await request(app)
      .post('/api/v1/leads/bulk-assign')
      .set('Authorization', `Bearer ${tokens.manager}`)
      .send({
        leadIds: bulkIds,
        assignedTo: String(users.execB._id),
        reason: 'Duplicate click test',
      });

    assert.equal(repeatRes.status, 200);
    assert.equal(repeatRes.body.data.assignedCount, 0);
    assert.equal(repeatRes.body.data.skippedSameOwnerCount, 10);

    const historyCountAfterRepeat = await LeadAssignmentHistory.countDocuments({
      lead_id: { $in: bulkLeadDocs.map((d) => d._id) },
    });
    assert.equal(historyCountAfterRepeat, 10);

    const execBRes = await request(app)
      .get('/api/v1/leads?limit=50')
      .set('Authorization', `Bearer ${tokens.execB}`);
    assert.equal(execBRes.status, 200);
    assert.equal(execBRes.body.data.total, 10);
  });

  it('Scenario 3: Sales Executive A sees strictly assigned leads and is blocked from others & unassigned', async () => {
    // Create an unassigned lead
    const unassigned = await Lead.create({
      lead_code: 'LD-UNASGN-99',
      first_name: 'Unassigned',
      last_name: 'Prospect',
      company_name: 'Private Hold Co',
      email: 'unassigned@privatehold.in',
      estimated_budget: 500000,
      currency: 'INR',
      assigned_to: null,
      assignment_status: 'UNASSIGNED',
    });

    const execBLead = await Lead.findOne({ assigned_to: users.execB._id });
    assert.ok(execBLead);

    // Normal list query
    const listRes = await request(app)
      .get('/api/v1/leads')
      .set('Authorization', `Bearer ${tokens.execA}`);
    assert.equal(listRes.status, 200);
    assert.ok(listRes.body.data.items.every((l) => l.assigned_to === String(users.execA._id)));

    // Query manipulation attempts must still enforce strict Exec A scope
    const spoofRes1 = await request(app)
      .get(`/api/v1/leads?assigned_to=${users.execB._id}`)
      .set('Authorization', `Bearer ${tokens.execA}`);
    assert.equal(spoofRes1.status, 200);
    assert.ok(spoofRes1.body.data.items.every((l) => l.assigned_to === String(users.execA._id)));

    const spoofRes2 = await request(app)
      .get('/api/v1/leads?assignment_status=UNASSIGNED')
      .set('Authorization', `Bearer ${tokens.execA}`);
    assert.equal(spoofRes2.status, 200);
    assert.ok(spoofRes2.body.data.items.every((l) => l.assigned_to === String(users.execA._id)));

    // Direct access to Exec B's lead and unassigned lead must return 403
    const directGetB = await request(app)
      .get(`/api/v1/leads/${execBLead._id}`)
      .set('Authorization', `Bearer ${tokens.execA}`);
    assert.equal(directGetB.status, 403);

    const directPatchB = await request(app)
      .patch(`/api/v1/leads/${execBLead._id}`)
      .set('Authorization', `Bearer ${tokens.execA}`)
      .send({ lead_status: 'Qualified' });
    assert.equal(directPatchB.status, 403);

    const directConvertB = await request(app)
      .post(`/api/v1/leads/${execBLead._id}/convert`)
      .set('Authorization', `Bearer ${tokens.execA}`)
      .send({ deal_value: 200000 });
    assert.equal(directConvertB.status, 403);

    const directGetUnassigned = await request(app)
      .get(`/api/v1/leads/${unassigned._id}`)
      .set('Authorization', `Bearer ${tokens.execA}`);
    assert.equal(directGetUnassigned.status, 403);
  });

  it('Scenario 4: Reassignment updates ownership, preserves history, and immediately updates rep visibility', async () => {
    const lead = await Lead.findOne({ email: 'siddharth@bharaticloud.in' });
    assert.equal(String(lead.assigned_to), String(users.execA._id));

    const reassignRes = await request(app)
      .patch(`/api/v1/leads/${lead._id}/assign`)
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({
        assignedTo: String(users.execB._id),
        reason: 'Reassigned to Enterprise AE',
      });

    assert.equal(reassignRes.status, 200);
    assert.equal(reassignRes.body.data.reassignedCount, 1);

    const updated = await Lead.findById(lead._id);
    assert.equal(String(updated.assigned_to), String(users.execB._id));
    assert.equal(updated.assignment_status, 'REASSIGNED');

    const hist = await LeadAssignmentHistory.find({ lead_id: lead._id }).sort({ reassigned_at: 1 });
    assert.equal(hist.length, 2);
    assert.equal(hist[0].action_type, 'ASSIGNED');
    assert.equal(hist[1].action_type, 'REASSIGNED');
    assert.equal(String(hist[1].previous_owner_id), String(users.execA._id));
    assert.equal(String(hist[1].new_owner_id), String(users.execB._id));

    // Exec A must no longer see this lead
    const execAGet = await request(app)
      .get(`/api/v1/leads/${lead._id}`)
      .set('Authorization', `Bearer ${tokens.execA}`);
    assert.equal(execAGet.status, 403);

    // Exec B must now see this lead
    const execBGet = await request(app)
      .get(`/api/v1/leads/${lead._id}`)
      .set('Authorization', `Bearer ${tokens.execB}`);
    assert.equal(execBGet.status, 200);
    assert.equal(execBGet.body.data.assignment_status, 'REASSIGNED');
  });

  it('Scenario 5: Sales Executive converts assigned lead to INR Deal, blocks duplicate deals, preserves history & analytics', async () => {
    const lead = await Lead.findOne({ email: 'siddharth@bharaticloud.in' });

    const convertRes = await request(app)
      .post(`/api/v1/leads/${lead._id}/convert`)
      .set('Authorization', `Bearer ${tokens.execB}`)
      .send({
        deal_title: 'Bharati Cloud Enterprise License',
        deal_value: 1650000,
        pipeline_stage: 'Proposal',
      });

    assert.equal(convertRes.status, 201);
    assert.equal(convertRes.body.data.deal.currency, 'INR');
    assert.equal(convertRes.body.data.deal.deal_value, 1650000);
    assert.equal(String(convertRes.body.data.deal.assigned_to), String(users.execB._id));

    // Duplicate conversion attempt must be blocked with 409
    const duplicateRes = await request(app)
      .post(`/api/v1/leads/${lead._id}/convert`)
      .set('Authorization', `Bearer ${tokens.execB}`)
      .send({
        deal_title: 'Duplicate Deal Attempt',
        deal_value: 1650000,
      });
    assert.equal(duplicateRes.status, 409);

    const dealsForLead = await Deal.countDocuments({ lead_id: lead._id, is_deleted: false });
    assert.equal(dealsForLead, 1);

    // Lead is preserved and marked Converted
    const preservedLead = await Lead.findById(lead._id);
    assert.equal(preservedLead.lead_status, 'Converted');
    assert.ok(preservedLead.converted_deal_id);
    assert.ok(preservedLead.converted_at);

    // Assignment history remains preserved (2 entries)
    const historyCount = await LeadAssignmentHistory.countDocuments({ lead_id: lead._id });
    assert.equal(historyCount, 2);

    // Lead Assignments dashboard & executive summary reflect the conversion in INR
    const dashRes = await request(app)
      .get('/api/v1/leads/assignment-dashboard')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(dashRes.status, 200);
    assert.equal(dashRes.body.data.convertedLeads, 1);
    assert.equal(dashRes.body.data.convertedDealValue, 1650000);
    assert.equal(dashRes.body.data.currency, 'INR');

    const summaryRes = await request(app)
      .get('/api/v1/leads/assignment-summary')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(summaryRes.status, 200);
    const execBRow = summaryRes.body.data.items.find((r) => r.user_id === String(users.execB._id));
    assert.ok(execBRow);
    assert.equal(execBRow.converted_leads, 1);
    assert.equal(execBRow.converted_deal_value, 1650000);
  });

  it('Scenario 6: Preserves Employee data, returns active Sales Executives, and rejects inactive/non-Sales targets', async () => {
    const empCount = await Employee.countDocuments({});
    assert.equal(empCount, 4);

    const execsRes = await request(app)
      .get('/api/v1/leads/assignable-executives')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(execsRes.status, 200);

    const execIds = execsRes.body.data.items.map((e) => e.id);
    assert.ok(execIds.includes(String(users.execA._id)));
    assert.ok(execIds.includes(String(users.execB._id)));
    assert.ok(!execIds.includes(String(users.execInactive._id)));
    assert.ok(!execIds.includes(String(users.admin._id)));
    assert.ok(!execIds.includes(String(users.hr._id)));

    const execAEntry = execsRes.body.data.items.find((e) => e.id === String(users.execA._id));
    assert.equal(execAEntry.employee_code, 'EMP-9001');
    assert.equal(execAEntry.employment_status, 'Active');

    const unassigned = await Lead.findOne({ lead_code: 'LD-UNASGN-99' });

    // Assigning to inactive employee must fail with 400
    const inactiveRes = await request(app)
      .patch(`/api/v1/leads/${unassigned._id}/assign`)
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({ assignedTo: String(users.execInactive._id) });
    assert.equal(inactiveRes.status, 400);

    // Assigning to non-Sales Executive (HR) must fail with 400
    const nonSalesRes = await request(app)
      .patch(`/api/v1/leads/${unassigned._id}/assign`)
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({ assignedTo: String(users.hr._id) });
    assert.equal(nonSalesRes.status, 400);
  });

  it('Scenario 8: Enforces strict RBAC for Sales Executive, Manager (team-scoped), and HR', async () => {
    const unassigned = await Lead.findOne({ lead_code: 'LD-UNASGN-99' });

    // Sales Executive blocked from all assignment & tracking endpoints
    const execChecks = [
      request(app)
        .post('/api/v1/leads/bulk-assign')
        .set('Authorization', `Bearer ${tokens.execA}`)
        .send({ leadIds: [String(unassigned._id)], assignedTo: String(users.execA._id) }),
      request(app)
        .get('/api/v1/leads/assignment-dashboard')
        .set('Authorization', `Bearer ${tokens.execA}`),
      request(app)
        .get('/api/v1/leads/assignment-summary')
        .set('Authorization', `Bearer ${tokens.execA}`),
      request(app)
        .get('/api/v1/leads/assignment-reports')
        .set('Authorization', `Bearer ${tokens.execA}`),
      request(app)
        .get(`/api/v1/leads/employee/${users.execB._id}`)
        .set('Authorization', `Bearer ${tokens.execA}`),
    ];
    for (const reqPromise of execChecks) {
      const res = await reqPromise;
      assert.equal(res.status, 403);
    }

    // Manager blocked from assigning to Sales Executive outside their team
    const mgrOutOfTeam = await request(app)
      .patch(`/api/v1/leads/${unassigned._id}/assign`)
      .set('Authorization', `Bearer ${tokens.manager}`)
      .send({ assignedTo: String(users.execExternal._id) });
    assert.equal(mgrOutOfTeam.status, 403);

    // HR can view assignment dashboard, assign unassigned lead to active Sales Exec, and export employee CSV
    const hrDash = await request(app)
      .get('/api/v1/leads/assignment-dashboard')
      .set('Authorization', `Bearer ${tokens.hr}`);
    assert.equal(hrDash.status, 200);

    const hrAssign = await request(app)
      .post('/api/v1/leads/bulk-assign')
      .set('Authorization', `Bearer ${tokens.hr}`)
      .send({
        leadIds: [String(unassigned._id)],
        assignedTo: String(users.execA._id),
        reason: 'HR territory allocation',
      });
    assert.equal(hrAssign.status, 200);
    assert.equal(hrAssign.body.data.assignedCount, 1);

    const hrExport = await request(app)
      .get(`/api/v1/leads/employee/${users.execA._id}/export`)
      .set('Authorization', `Bearer ${tokens.hr}`);
    assert.equal(hrExport.status, 200);
    assert.match(hrExport.text, /Lead Value \(INR\)/);

    // HR remains blocked from Deals
    const hrDeals = await request(app)
      .get('/api/v1/deals')
      .set('Authorization', `Bearer ${tokens.hr}`);
    assert.equal(hrDeals.status, 403);
  });

  it('Scenario 9: Manages custom color-coded workspace labels, updates lead tags, cascades edits, and enforces access control', async () => {
    const execALead = await Lead.findOne({ assigned_to: users.execA._id, is_deleted: false });
    const execBLead = await Lead.findOne({ assigned_to: users.execB._id, is_deleted: false });
    assert.ok(execALead);
    assert.ok(execBLead);

    // Default workspace labels seeded automatically
    const listLabelsRes = await request(app)
      .get('/api/v1/leads/labels')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(listLabelsRes.status, 200);
    assert.ok(listLabelsRes.body.data.items.some((l) => l.name === 'VIP'));

    // Create a custom color-coded label
    const createLblRes = await request(app)
      .post('/api/v1/leads/labels')
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({ name: 'Strategic Account', color: 'teal' });
    assert.equal(createLblRes.status, 201);
    const createdLabel = createLblRes.body.data.item;
    assert.equal(createdLabel.name, 'Strategic Account');
    assert.equal(createdLabel.color, 'teal');

    // Duplicate label name rejected with 409
    const dupLblRes = await request(app)
      .post('/api/v1/leads/labels')
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({ name: 'strategic account', color: 'rose' });
    assert.equal(dupLblRes.status, 409);

    // Attach color-coded tags to Exec A's lead (plus an inline custom tag saved to workspace)
    const patchTagsRes = await request(app)
      .patch(`/api/v1/leads/${execALead._id}/tags`)
      .set('Authorization', `Bearer ${tokens.execA}`)
      .send({
        labels: [
          { name: 'Strategic Account', color: 'teal' },
          { name: 'Q4 Rush', color: 'amber' },
        ],
        saveToWorkspace: true,
      });
    assert.equal(patchTagsRes.status, 200);
    assert.equal(patchTagsRes.body.data.labels.length, 2);
    assert.ok(patchTagsRes.body.data.tags.includes('Strategic Account'));
    assert.ok(patchTagsRes.body.data.tags.includes('Q4 Rush'));

    // Sales Executive A cannot modify tags on Sales Executive B's lead (IDOR blocked)
    const forbiddenTagPatch = await request(app)
      .patch(`/api/v1/leads/${execBLead._id}/tags`)
      .set('Authorization', `Bearer ${tokens.execA}`)
      .send({ labels: [{ name: 'VIP', color: 'violet' }] });
    assert.equal(forbiddenTagPatch.status, 403);

    // Filter leads by ?tag=Strategic Account returns matching lead with color-coded labels
    const filterByTagRes = await request(app)
      .get('/api/v1/leads?tag=Strategic%20Account')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(filterByTagRes.status, 200);
    assert.equal(filterByTagRes.body.data.items.length, 1);
    assert.equal(filterByTagRes.body.data.items[0].id, String(execALead._id));
    assert.equal(filterByTagRes.body.data.items[0].labels[0].color, 'teal');

    // Rename & recolor label cascades automatically to tagged leads
    const updateLblRes = await request(app)
      .patch(`/api/v1/leads/labels/${createdLabel.id}`)
      .set('Authorization', `Bearer ${tokens.admin}`)
      .send({ name: 'Key Enterprise', color: 'emerald' });
    assert.equal(updateLblRes.status, 200);
    assert.equal(updateLblRes.body.data.cascadedLeads, 1);

    const detailAfterCascade = await request(app)
      .get(`/api/v1/leads/${execALead._id}`)
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(detailAfterCascade.status, 200);
    assert.ok(
      detailAfterCascade.body.data.labels.some(
        (l) => l.name === 'Key Enterprise' && l.color === 'emerald'
      )
    );
    assert.ok(!detailAfterCascade.body.data.tags.includes('Strategic Account'));

    // Delete workspace label strips it cleanly from leads
    const deleteLblRes = await request(app)
      .delete(`/api/v1/leads/labels/${createdLabel.id}?removeFromLeads=true`)
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(deleteLblRes.status, 200);
    assert.equal(deleteLblRes.body.data.updatedLeadsCount, 1);

    const leadAfterDelete = await Lead.findById(execALead._id);
    assert.ok(!leadAfterDelete.tags.includes('Key Enterprise'));
    assert.ok(leadAfterDelete.tags.includes('Q4 Rush'));
  });

  it('Scenario 10: Exports strictly filtered leads to CSV with Tags column and enforces Sales Executive isolation', async () => {
    const execALead = await Lead.findOne({ assigned_to: users.execA._id, is_deleted: false });
    const execBLead = await Lead.findOne({ assigned_to: users.execB._id, is_deleted: false });
    assert.ok(execALead);
    assert.ok(execBLead);

    // Admin exports filtered by tag=Q4 Rush -> only execALead should be included
    const filteredCsvRes = await request(app)
      .get('/api/v1/leads/export?tag=Q4%20Rush')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(filteredCsvRes.status, 200);
    assert.match(filteredCsvRes.headers['content-disposition'], /sosapient_filtered_leads\.csv/);
    assert.match(filteredCsvRes.text, /Tags \/ Labels/);
    assert.match(filteredCsvRes.text, new RegExp(execALead.lead_code));
    assert.match(filteredCsvRes.text, /Q4 Rush/);
    assert.ok(!filteredCsvRes.text.includes(execBLead.lead_code));

    // Admin exports filtered by status=Converted -> only converted lead(s) included
    const convertedCsvRes = await request(app)
      .get('/api/v1/leads/export?status=Converted')
      .set('Authorization', `Bearer ${tokens.admin}`);
    assert.equal(convertedCsvRes.status, 200);
    const lines = convertedCsvRes.text.trim().split('\n');
    assert.equal(lines.length, 2); // header + 1 converted lead

    // Sales Executive without leads:export permission is blocked with 403
    const execCsvRes = await request(app)
      .get(`/api/v1/leads/export?assigned_to=${users.execB._id}`)
      .set('Authorization', `Bearer ${tokens.execA}`);
    assert.equal(execCsvRes.status, 403);

    // Manager exporting filtered CSV receives only in-team matching leads
    const mgrCsvRes = await request(app)
      .get('/api/v1/leads/export?tag=Q4%20Rush')
      .set('Authorization', `Bearer ${tokens.manager}`);
    assert.equal(mgrCsvRes.status, 200);
    assert.match(mgrCsvRes.text, new RegExp(execALead.lead_code));
    assert.ok(!mgrCsvRes.text.includes(execBLead.lead_code));
  });
});
