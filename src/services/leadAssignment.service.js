import crypto from 'crypto';
import mongoose from 'mongoose';
import {
  Activity,
  Deal,
  EmailLog,
  Employee,
  Lead,
  LeadAssignmentHistory,
  User,
} from '../models/index.js';
import { canAccessLeadRecord, getTeamUserIds } from '../middleware/auth.middleware.js';
import { createNotification, writeAuditLog } from './audit.service.js';
import { notifyAdminsCrmActivity } from './notification.service.js';
import { AppError } from '../utils/AppError.js';
import { escapeRegex } from '../utils/csv.js';

function pct(numerator, denominator) {
  if (!denominator || denominator <= 0) return 0;
  return Number(((numerator / denominator) * 100).toFixed(2));
}

function isUnsupportedTransactionError(err) {
  const candidates = [err, err?.originalError, err?.cause, err?.errorResponse?.originalError].filter(
    Boolean
  );
  return candidates.some((e) => {
    const msg = String(e?.message || e?.errmsg || '');
    return (
      e?.code === 20 ||
      e?.codeName === 'IllegalOperation' ||
      /Transaction numbers are only allowed on a replica set/i.test(msg) ||
      /transactions are not supported/i.test(msg) ||
      /does not support retryable writes/i.test(msg)
    );
  });
}

export async function buildLeadScopeFilter(user) {
  if (!user) throw new AppError('Authentication required.', 401);

  if (user.role === 'Admin') {
    return { is_deleted: false };
  }

  if (user.role === 'HR') {
    if (!user.permissions.includes('leads:read') && !user.permissions.includes('leads:assign')) {
      throw new AppError('Access denied: missing lead management permission.', 403);
    }
    return { is_deleted: false };
  }

  if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    const teamObjectIds = teamIds
      .filter((id) => mongoose.isValidObjectId(id))
      .map((id) => new mongoose.Types.ObjectId(id));

    return {
      is_deleted: false,
      $or: [
        { assigned_to: null },
        { assigned_manager: user._id },
        { assigned_to: { $in: teamObjectIds } },
        { created_by: user._id },
      ],
    };
  }

  // Sales Executive: STRICT ownership by current assignee only
  return {
    is_deleted: false,
    assigned_to: user._id,
  };
}

async function mapEmployeesByUser(users) {
  const userIds = users.map((u) => u._id);
  const emails = users.map((u) => String(u.email || '').toLowerCase()).filter(Boolean);

  const employees = await Employee.find({
    $or: [{ user_id: { $in: userIds } }, { email: { $in: emails } }],
  })
    .select('employee_code user_id email department designation employment_status')
    .lean();

  const byUserId = new Map();
  const byEmail = new Map();
  for (const emp of employees) {
    if (emp.user_id) byUserId.set(String(emp.user_id), emp);
    if (emp.email) byEmail.set(String(emp.email).toLowerCase(), emp);
  }

  return (userDoc) =>
    byUserId.get(String(userDoc._id)) ||
    byEmail.get(String(userDoc.email || '').toLowerCase()) ||
    null;
}

export async function resolveUserOrEmployee(targetId) {
  if (!targetId || !mongoose.isValidObjectId(targetId)) {
    throw new AppError('Invalid employee or user identifier.', 400);
  }

  let targetUser = await User.findById(targetId).lean();
  let linkedEmployee = null;

  if (!targetUser) {
    linkedEmployee = await Employee.findById(targetId).lean();
    if (!linkedEmployee) {
      throw new AppError('Selected Sales Executive was not found.', 404);
    }
    if (linkedEmployee.user_id) {
      targetUser = await User.findById(linkedEmployee.user_id).lean();
    } else if (linkedEmployee.email) {
      targetUser = await User.findOne({ email: linkedEmployee.email.toLowerCase() }).lean();
    }
    if (!targetUser) {
      throw new AppError('Selected employee does not have an active CRM user account.', 400);
    }
  } else {
    linkedEmployee = await Employee.findOne({
      $or: [{ user_id: targetUser._id }, { email: String(targetUser.email || '').toLowerCase() }],
    }).lean();
  }

  return { user: targetUser, employee: linkedEmployee };
}

export async function resolveEligibleSalesExecutive(requester, targetId) {
  const { user: targetUser, employee } = await resolveUserOrEmployee(targetId);

  if (targetUser.status !== 'active') {
    throw new AppError('Inactive or pending accounts cannot receive lead assignments.', 400);
  }

  if (employee && employee.employment_status === 'Inactive') {
    throw new AppError('Inactive employees cannot receive new lead assignments.', 400);
  }

  if (targetUser.role !== 'Sales Executive') {
    throw new AppError(
      `Leads can only be assigned to active Sales Executives (selected user role: ${targetUser.role}).`,
      400
    );
  }

  if (requester.role === 'Manager') {
    const teamIds = await getTeamUserIds(requester.id);
    if (!teamIds.includes(String(targetUser._id))) {
      throw new AppError(
        'Managers can only assign leads to active Sales Executives in their own team.',
        403
      );
    }
  }

  return { user: targetUser, employee };
}

export async function listAssignableExecutives(requester) {
  const userQuery = {
    role: 'Sales Executive',
    status: 'active',
  };

  if (requester.role === 'Manager') {
    userQuery.manager_id = requester._id;
  }

  const execUsers = await User.find(userQuery)
    .sort({ first_name: 1, last_name: 1 })
    .select('first_name last_name email role status department designation manager_id avatar_color')
    .lean();

  const findEmp = await mapEmployeesByUser(execUsers);

  const eligibleUsers = execUsers.filter((u) => {
    const emp = findEmp(u);
    return !emp || emp.employment_status !== 'Inactive';
  });

  const execIds = eligibleUsers.map((u) => u._id);
  const countAgg = await Lead.aggregate([
    { $match: { is_deleted: false, assigned_to: { $in: execIds } } },
    {
      $group: {
        _id: '$assigned_to',
        total: { $sum: 1 },
        active: {
          $sum: {
            $cond: [{ $in: ['$lead_status', ['Converted', 'Lost']] }, 0, 1],
          },
        },
      },
    },
  ]);

  const countMap = new Map(countAgg.map((row) => [String(row._id), row]));

  return eligibleUsers.map((u) => {
    const emp = findEmp(u);
    const counts = countMap.get(String(u._id));
    return {
      id: String(u._id),
      user_id: String(u._id),
      employee_id: emp ? String(emp._id) : null,
      employee_code: emp?.employee_code || `SE-${String(u._id).slice(-4).toUpperCase()}`,
      first_name: u.first_name,
      last_name: u.last_name,
      full_name: `${u.first_name} ${u.last_name}`.trim(),
      email: u.email,
      role: u.role,
      department: emp?.department || u.department || 'Sales',
      designation: emp?.designation || u.designation || 'Sales Executive',
      status: u.status,
      employment_status: emp?.employment_status || 'Active',
      manager_id: u.manager_id ? String(u.manager_id) : null,
      avatar_color: u.avatar_color || '#635BDB',
      assigned_lead_count: counts?.total || 0,
      active_lead_count: counts?.active || 0,
    };
  });
}

export async function assignLeadsToExecutive({
  requester,
  leadIds,
  assignedTo,
  reason = '',
  ipAddress = '',
}) {
  if (!requester.permissions.includes('leads:assign')) {
    throw new AppError('Access denied: you do not have permission to assign leads.', 403);
  }

  const { user: targetUser, employee: targetEmployee } = await resolveEligibleSalesExecutive(
    requester,
    assignedTo
  );

  const uniqueInputIds = [...new Set((leadIds || []).map((id) => String(id).trim()).filter(Boolean))];
  const validObjectIds = [];
  const invalidLeadIds = [];

  for (const id of uniqueInputIds) {
    if (mongoose.isValidObjectId(id)) validObjectIds.push(id);
    else invalidLeadIds.push(id);
  }

  if (validObjectIds.length === 0) {
    throw new AppError('No valid lead IDs supplied for assignment.', 400);
  }

  const foundLeads = await Lead.find({
    _id: { $in: validObjectIds },
    is_deleted: false,
  });

  const foundMap = new Map(foundLeads.map((l) => [String(l._id), l]));
  const failedAssignments = [];
  const eligibleLeads = [];
  let skippedSameOwnerCount = 0;

  for (const id of validObjectIds) {
    const lead = foundMap.get(id);
    if (!lead) {
      failedAssignments.push({ leadId: id, reason: 'Lead not found or deleted.' });
      continue;
    }

    const allowed = await canAccessLeadRecord(requester, lead);
    if (!allowed) {
      failedAssignments.push({
        leadId: id,
        lead_code: lead.lead_code,
        reason: 'Access denied for this lead.',
      });
      continue;
    }

    const currentOwnerId = lead.assigned_to ? String(lead.assigned_to) : null;
    if (currentOwnerId === String(targetUser._id)) {
      skippedSameOwnerCount += 1;
      continue;
    }

    eligibleLeads.push(lead);
  }

  const now = new Date();
  const batchId = `asgn_${crypto.randomBytes(6).toString('hex')}`;
  const cleanReason = String(reason || '').trim();
  const newlyAssignedIds = [];
  const reassignedIds = [];

  const executeMutations = async (session = null) => {
    const sessionOpt = session ? { session } : {};
    const historyDocs = [];

    for (const lead of eligibleLeads) {
      const previousOwnerId = lead.assigned_to ? lead.assigned_to : null;
      const isReassignment = Boolean(previousOwnerId);
      const actionType = isReassignment ? 'REASSIGNED' : 'ASSIGNED';
      const targetManagerId =
        targetUser.manager_id ||
        (requester.role === 'Manager' ? requester._id : lead.assigned_manager || null);

      await Lead.updateOne(
        { _id: lead._id, is_deleted: false },
        {
          $set: {
            assigned_to: targetUser._id,
            assigned_manager: targetManagerId,
            assigned_by: requester._id,
            assigned_at: now,
            assignment_status: actionType,
            updated_by: requester._id,
          },
        },
        sessionOpt
      );

      historyDocs.push({
        lead_id: lead._id,
        previous_owner_id: previousOwnerId,
        new_owner_id: targetUser._id,
        reassigned_by: requester._id,
        reason:
          cleanReason ||
          (isReassignment ? 'Reassigned to Sales Executive' : 'Assigned to Sales Executive'),
        action_type: actionType,
        assignment_status: actionType,
        batch_id: batchId,
        reassigned_at: now,
      });

      if (isReassignment) reassignedIds.push(String(lead._id));
      else newlyAssignedIds.push(String(lead._id));
    }

    if (historyDocs.length > 0) {
      await LeadAssignmentHistory.insertMany(historyDocs, sessionOpt);
    }
  };

  if (eligibleLeads.length > 0) {
    let session = null;
    try {
      session = await mongoose.startSession();
      await session.withTransaction(async () => {
        await executeMutations(session);
      });
    } catch (err) {
      if (isUnsupportedTransactionError(err)) {
        // Clean reset of counters before fallback execution
        newlyAssignedIds.length = 0;
        reassignedIds.length = 0;
        await executeMutations(null);
      } else {
        throw err;
      }
    } finally {
      if (session) {
        await session.endSession().catch(() => {});
      }
    }
  }

  const assignedCount = newlyAssignedIds.length + reassignedIds.length;

  const actorName = `${requester.first_name} ${requester.last_name}`.trim();
  const targetName = `${targetUser.first_name} ${targetUser.last_name}`.trim();

  if (assignedCount > 0 && String(targetUser._id) !== requester.id) {
    await createNotification({
      userId: targetUser._id,
      actorId: requester._id,
      actorName,
      eventType: reassignedIds.length > 0 && newlyAssignedIds.length === 0 ? 'LEAD_REASSIGNED' : 'LEAD_ASSIGNED',
      title: assignedCount === 1 ? 'New Lead Assigned' : `${assignedCount} Leads Assigned`,
      message: `${actorName} assigned ${assignedCount} ${
        assignedCount === 1 ? 'lead' : 'leads'
      } to you.`,
      type: 'info',
      entityType: 'lead',
      entityId: eligibleLeads[0]?._id || targetUser._id,
      metadata: {
        leadId: eligibleLeads[0]?._id ? String(eligibleLeads[0]._id) : '',
        leadCode: eligibleLeads[0]?.lead_code || '',
        assignedCount,
        action: 'Lead Assigned',
        timestamp: now.toISOString(),
      },
    });
  }

  if (assignedCount > 0) {
    await notifyAdminsCrmActivity({
      actor: requester,
      excludeActor: requester.role === 'Admin',
      eventType: reassignedIds.length > 0 && newlyAssignedIds.length === 0 ? 'LEAD_REASSIGNED' : 'LEAD_ASSIGNED',
      title:
        assignedCount === 1
          ? `Lead ${reassignedIds.length > 0 ? 'Reassigned' : 'Assigned'} · ${eligibleLeads[0]?.first_name || ''} ${eligibleLeads[0]?.last_name || ''}`.trim()
          : `${assignedCount} Leads Assigned to ${targetName}`,
      message: `${actorName} (${requester.role}) assigned ${assignedCount} ${
        assignedCount === 1 ? 'lead' : 'leads'
      } to ${targetName}.`,
      type: 'info',
      entityType: 'lead',
      entityId: eligibleLeads[0]?._id || '',
      metadata: {
        leadId: eligibleLeads[0]?._id ? String(eligibleLeads[0]._id) : '',
        leadCode: eligibleLeads[0]?.lead_code || '',
        targetExecutiveId: String(targetUser._id),
        targetExecutiveName: targetName,
        assignedCount,
        action: reassignedIds.length > 0 && newlyAssignedIds.length === 0 ? 'Lead Reassigned' : 'Lead Assigned',
        timestamp: now.toISOString(),
      },
    });
  }

  if (assignedCount > 0) {
    await writeAuditLog({
      userId: requester._id,
      userName: `${requester.first_name} ${requester.last_name}`,
      userRole: requester.role,
      action: assignedCount > 1 ? 'BULK_ASSIGN_LEADS' : 'ASSIGN_LEAD',
      module: 'Leads',
      recordId: assignedCount === 1 ? eligibleLeads[0]._id : targetUser._id,
      newValue: {
        batchId,
        targetExecutiveId: String(targetUser._id),
        targetExecutiveName: `${targetUser.first_name} ${targetUser.last_name}`,
        assignedCount,
        newlyAssignedCount: newlyAssignedIds.length,
        reassignedCount: reassignedIds.length,
        skippedSameOwnerCount,
      },
      ipAddress,
    });
  }

  return {
    batchId,
    totalSelected: uniqueInputIds.length,
    assignedCount,
    newlyAssignedCount: newlyAssignedIds.length,
    reassignedCount: reassignedIds.length,
    reassignedLeadIds: reassignedIds,
    newlyAssignedLeadIds: newlyAssignedIds,
    skippedSameOwnerCount,
    failedCount: invalidLeadIds.length + failedAssignments.length,
    invalidLeadIds,
    failedAssignments,
    targetExecutive: {
      id: String(targetUser._id),
      employee_code: targetEmployee?.employee_code || null,
      full_name: `${targetUser.first_name} ${targetUser.last_name}`.trim(),
      department: targetEmployee?.department || targetUser.department || 'Sales',
      designation: targetEmployee?.designation || targetUser.designation || 'Sales Executive',
    },
  };
}

function applyAssignmentDateAndFieldFilters(baseQuery, filters = {}) {
  const query = { ...baseQuery };
  const andConditions = [...(query.$and || [])];

  if (filters.source && filters.source !== 'All') {
    query.lead_source = filters.source;
  }
  if (filters.status && filters.status !== 'All') {
    query.lead_status = filters.status;
  }
  if (filters.assignmentStatus && filters.assignmentStatus !== 'All') {
    if (filters.assignmentStatus === 'UNASSIGNED') {
      andConditions.push({ assigned_to: null });
    } else if (filters.assignmentStatus === 'ASSIGNED') {
      andConditions.push({ assigned_to: { $ne: null } });
    } else if (filters.assignmentStatus === 'REASSIGNED') {
      andConditions.push({ assignment_status: 'REASSIGNED' });
    }
  }
  if (filters.converted === 'converted') {
    andConditions.push({
      $or: [{ lead_status: 'Converted' }, { converted_deal_id: { $ne: null } }],
    });
  } else if (filters.converted === 'open') {
    andConditions.push({
      lead_status: { $ne: 'Converted' },
      converted_deal_id: null,
    });
  }

  if (filters.dateFrom || filters.dateTo) {
    const dateRange = {};
    if (filters.dateFrom) {
      const from = new Date(`${filters.dateFrom}T00:00:00.000Z`);
      if (!Number.isNaN(from.getTime())) dateRange.$gte = from;
    }
    if (filters.dateTo) {
      const to = new Date(`${filters.dateTo}T23:59:59.999Z`);
      if (!Number.isNaN(to.getTime())) dateRange.$lte = to;
    }
    if (Object.keys(dateRange).length > 0) {
      andConditions.push({
        $or: [
          { assigned_at: dateRange },
          { assigned_at: null, created_at: dateRange },
        ],
      });
    }
  }

  if (andConditions.length > 0) {
    query.$and = andConditions;
  }
  return query;
}

export async function getAssignmentDashboard(requester, filters = {}) {
  const scopeFilter = await buildLeadScopeFilter(requester);
  const query = applyAssignmentDateAndFieldFilters(scopeFilter, filters);

  const [leads, executives, pendingActivities] = await Promise.all([
    Lead.find(query)
      .select(
        'lead_status assigned_to assignment_status estimated_budget converted_deal_id next_follow_up_date'
      )
      .lean(),
    listAssignableExecutives(requester),
    Activity.find({
      lead_id: { $ne: null },
      status: { $in: ['Scheduled', 'Overdue'] },
    })
      .select('lead_id')
      .lean(),
  ]);

  const pendingActLeadIds = new Set(pendingActivities.map((a) => String(a.lead_id)));
  const convertedDealIds = leads
    .map((l) => l.converted_deal_id)
    .filter(Boolean);

  const convertedDeals =
    convertedDealIds.length > 0
      ? await Deal.find({ _id: { $in: convertedDealIds }, is_deleted: false })
          .select('deal_value')
          .lean()
      : [];

  let assignedLeads = 0;
  let unassignedLeads = 0;
  let convertedLeads = 0;
  let inProgressLeads = 0;
  let lostLeads = 0;
  let newLeads = 0;
  let pendingFollowUps = 0;
  let reassignedLeads = 0;
  let totalLeadValue = 0;
  let assignedLeadValue = 0;

  for (const lead of leads) {
    const budget = Number(lead.estimated_budget || 0);
    totalLeadValue += budget;

    if (lead.assigned_to) {
      assignedLeads += 1;
      assignedLeadValue += budget;
    } else {
      unassignedLeads += 1;
    }

    if (lead.assignment_status === 'REASSIGNED') {
      reassignedLeads += 1;
    }

    if (lead.lead_status === 'Converted' || lead.converted_deal_id) {
      convertedLeads += 1;
    } else if (lead.lead_status === 'Lost') {
      lostLeads += 1;
    } else if (lead.lead_status === 'New') {
      newLeads += 1;
    } else {
      inProgressLeads += 1;
    }

    const isClosed = lead.lead_status === 'Converted' || lead.lead_status === 'Lost';
    if (!isClosed && (pendingActLeadIds.has(String(lead._id)) || Boolean(lead.next_follow_up_date))) {
      pendingFollowUps += 1;
    }
  }

  const convertedDealValue = convertedDeals.reduce((sum, d) => sum + Number(d.deal_value || 0), 0);

  return {
    totalLeads: leads.length,
    assignedLeads,
    unassignedLeads,
    reassignedLeads,
    totalSalesExecutives: executives.length,
    convertedLeads,
    newLeads,
    inProgressLeads,
    lostLeads,
    pendingFollowUps,
    conversionRate: pct(convertedLeads, assignedLeads || leads.length),
    totalLeadValue,
    assignedLeadValue,
    convertedDealValue,
    currency: 'INR',
  };
}

export async function getAssignmentSummaryByExecutive(requester, filters = {}) {
  const executives = await listAssignableExecutives(requester);
  if (executives.length === 0) {
    return { items: [], totals: { assignedLeads: 0, convertedLeads: 0, totalLeadValue: 0, convertedDealValue: 0 } };
  }

  const execObjectIds = executives.map((e) => new mongoose.Types.ObjectId(e.user_id));
  const baseLeadQuery = applyAssignmentDateAndFieldFilters(
    {
      is_deleted: false,
      assigned_to: { $in: execObjectIds },
    },
    filters
  );

  const [leads, activities, emails, historyReceived, historyMovedAway] = await Promise.all([
    Lead.find(baseLeadQuery)
      .select(
        'assigned_to lead_status estimated_budget converted_deal_id assigned_at created_at updated_at next_follow_up_date'
      )
      .lean(),
    Activity.find({
      assigned_to: { $in: execObjectIds },
      lead_id: { $ne: null },
    })
      .select('assigned_to lead_id status created_at updated_at due_date')
      .lean(),
    EmailLog.find({
      sent_by: { $in: execObjectIds },
      lead_id: { $ne: null },
    })
      .select('sent_by lead_id sent_at')
      .lean(),
    LeadAssignmentHistory.aggregate([
      { $match: { new_owner_id: { $in: execObjectIds } } },
      { $group: { _id: '$new_owner_id', count: { $sum: 1 } } },
    ]),
    LeadAssignmentHistory.aggregate([
      { $match: { previous_owner_id: { $in: execObjectIds } } },
      { $group: { _id: '$previous_owner_id', count: { $sum: 1 } } },
    ]),
  ]);

  const convertedDealIds = leads.map((l) => l.converted_deal_id).filter(Boolean);
  const convertedDeals =
    convertedDealIds.length > 0
      ? await Deal.find({ _id: { $in: convertedDealIds }, is_deleted: false })
          .select('_id deal_value')
          .lean()
      : [];
  const dealValueById = new Map(convertedDeals.map((d) => [String(d._id), Number(d.deal_value || 0)]));

  const histReceivedMap = new Map(historyReceived.map((r) => [String(r._id), r.count]));
  const histAwayMap = new Map(historyMovedAway.map((r) => [String(r._id), r.count]));

  // Index activities & emails by executive & lead
  const actsByExec = new Map();
  const firstTouchByLead = new Map();

  for (const act of activities) {
    const execKey = String(act.assigned_to);
    if (!actsByExec.has(execKey)) actsByExec.set(execKey, []);
    actsByExec.get(execKey).push(act);

    const leadKey = `${execKey}:${String(act.lead_id)}`;
    const ts = new Date(act.created_at || act.updated_at).getTime();
    if (!Number.isNaN(ts)) {
      const existingTs = firstTouchByLead.get(leadKey);
      if (!existingTs || ts < existingTs) firstTouchByLead.set(leadKey, ts);
    }
  }

  const lastEmailByExec = new Map();
  for (const em of emails) {
    const execKey = String(em.sent_by);
    const ts = new Date(em.sent_at).getTime();
    if (!Number.isNaN(ts)) {
      const prev = lastEmailByExec.get(execKey);
      if (!prev || ts > prev) lastEmailByExec.set(execKey, ts);

      const leadKey = `${execKey}:${String(em.lead_id)}`;
      const existingTs = firstTouchByLead.get(leadKey);
      if (!existingTs || ts < existingTs) firstTouchByLead.set(leadKey, ts);
    }
  }

  const leadsByExec = new Map();
  for (const lead of leads) {
    const execKey = String(lead.assigned_to);
    if (!leadsByExec.has(execKey)) leadsByExec.set(execKey, []);
    leadsByExec.get(execKey).push(lead);
  }

  const items = executives.map((exec) => {
    const execLeads = leadsByExec.get(exec.user_id) || [];
    const execActs = actsByExec.get(exec.user_id) || [];
    const openActLeadIds = new Set(
      execActs
        .filter((a) => a.status === 'Scheduled' || a.status === 'Overdue')
        .map((a) => String(a.lead_id))
    );

    let newLeads = 0;
    let contactedLeads = 0;
    let qualifiedLeads = 0;
    let inProgressLeads = 0;
    let convertedLeads = 0;
    let lostLeads = 0;
    let pendingFollowUps = 0;
    let totalLeadValue = 0;
    let convertedDealValue = 0;
    let responseHoursSum = 0;
    let responseSamples = 0;
    let lastActivityMs = lastEmailByExec.get(exec.user_id) || 0;

    for (const act of execActs) {
      const ts = new Date(act.updated_at || act.created_at).getTime();
      if (!Number.isNaN(ts) && ts > lastActivityMs) lastActivityMs = ts;
    }

    for (const lead of execLeads) {
      const budget = Number(lead.estimated_budget || 0);
      totalLeadValue += budget;

      const updatedMs = new Date(lead.updated_at || lead.created_at).getTime();
      if (!Number.isNaN(updatedMs) && updatedMs > lastActivityMs) lastActivityMs = updatedMs;

      switch (lead.lead_status) {
        case 'New':
          newLeads += 1;
          break;
        case 'Contacted':
          contactedLeads += 1;
          break;
        case 'Qualified':
          qualifiedLeads += 1;
          break;
        case 'Proposal Sent':
        case 'Negotiation':
          inProgressLeads += 1;
          break;
        case 'Converted':
          convertedLeads += 1;
          break;
        case 'Lost':
          lostLeads += 1;
          break;
        default:
          break;
      }

      if (lead.converted_deal_id) {
        convertedDealValue += dealValueById.get(String(lead.converted_deal_id)) ?? budget;
      }

      const isClosed = lead.lead_status === 'Converted' || lead.lead_status === 'Lost';
      if (!isClosed && (openActLeadIds.has(String(lead._id)) || Boolean(lead.next_follow_up_date))) {
        pendingFollowUps += 1;
      }

      const assignedMs = new Date(lead.assigned_at || lead.created_at).getTime();
      const firstTouchMs = firstTouchByLead.get(`${exec.user_id}:${String(lead._id)}`);
      if (!Number.isNaN(assignedMs) && firstTouchMs && firstTouchMs >= assignedMs) {
        responseHoursSum += (firstTouchMs - assignedMs) / 3600000;
        responseSamples += 1;
      }
    }

    const totalActs = execActs.length;
    const completedActs = execActs.filter((a) => a.status === 'Completed').length;
    const totalAssigned = execLeads.length;

    return {
      user_id: exec.user_id,
      employee_id: exec.employee_id,
      employee_code: exec.employee_code,
      full_name: exec.full_name,
      first_name: exec.first_name,
      last_name: exec.last_name,
      email: exec.email,
      department: exec.department,
      designation: exec.designation,
      status: exec.status,
      employment_status: exec.employment_status,
      avatar_color: exec.avatar_color,
      total_assigned: totalAssigned,
      new_leads: newLeads,
      contacted_leads: contactedLeads,
      qualified_leads: qualifiedLeads,
      in_progress_leads: inProgressLeads,
      converted_leads: convertedLeads,
      lost_leads: lostLeads,
      pending_follow_ups: pendingFollowUps,
      conversion_rate: pct(convertedLeads, totalAssigned),
      total_lead_value: totalLeadValue,
      converted_deal_value: convertedDealValue,
      follow_up_completion_rate: pct(completedActs, totalActs),
      avg_response_hours:
        responseSamples > 0 ? Number((responseHoursSum / responseSamples).toFixed(1)) : null,
      last_activity_at: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : null,
      historical_assignments_received: histReceivedMap.get(exec.user_id) || 0,
      reassigned_away_count: histAwayMap.get(exec.user_id) || 0,
    };
  });

  // Sort by total assigned descending, then conversion rate descending
  items.sort((a, b) => b.total_assigned - a.total_assigned || b.conversion_rate - a.conversion_rate);

  const totals = items.reduce(
    (acc, row) => {
      acc.assignedLeads += row.total_assigned;
      acc.convertedLeads += row.converted_leads;
      acc.totalLeadValue += row.total_lead_value;
      acc.convertedDealValue += row.converted_deal_value;
      return acc;
    },
    { assignedLeads: 0, convertedLeads: 0, totalLeadValue: 0, convertedDealValue: 0 }
  );

  return { items, totals, currency: 'INR' };
}

export async function getEmployeeAssignedLeads(requester, employeeIdParam, queryParams = {}) {
  const { user: targetUser, employee } = await resolveUserOrEmployee(employeeIdParam);

  if (requester.role === 'Manager') {
    const teamIds = await getTeamUserIds(requester.id);
    if (!teamIds.includes(String(targetUser._id))) {
      throw new AppError('Access denied: this executive is outside your team scope.', 403);
    }
  }

  const baseQuery = applyAssignmentDateAndFieldFilters(
    {
      is_deleted: false,
      assigned_to: targetUser._id,
    },
    {
      source: queryParams.source,
      status: queryParams.status,
      assignmentStatus: queryParams.assignmentStatus,
      converted: queryParams.converted,
      dateFrom: queryParams.dateFrom,
      dateTo: queryParams.dateTo,
    }
  );

  const search = String(queryParams.search || '').trim();
  if (search) {
    const rx = new RegExp(escapeRegex(search), 'i');
    baseQuery.$and = [
      ...(baseQuery.$and || []),
      {
        $or: [
          { first_name: rx },
          { last_name: rx },
          { company_name: rx },
          { email: rx },
          { phone: rx },
          { lead_code: rx },
        ],
      },
    ];
  }

  const followUpFilter = String(queryParams.followUp || 'All').trim().toLowerCase();
  if (followUpFilter === 'pending') {
    baseQuery.$and = [
      ...(baseQuery.$and || []),
      {
        lead_status: { $nin: ['Converted', 'Lost'] },
        next_follow_up_date: { $ne: '' },
      },
    ];
  } else if (followUpFilter === 'overdue') {
    const todayStr = new Date().toISOString().slice(0, 10);
    baseQuery.$and = [
      ...(baseQuery.$and || []),
      {
        lead_status: { $nin: ['Converted', 'Lost'] },
        next_follow_up_date: { $ne: '', $lt: todayStr },
      },
    ];
  } else if (followUpFilter === 'none') {
    baseQuery.$and = [
      ...(baseQuery.$and || []),
      { $or: [{ next_follow_up_date: '' }, { next_follow_up_date: null }] },
    ];
  }

  const allowedSorts = [
    'assigned_at',
    'created_at',
    'updated_at',
    'estimated_budget',
    'lead_score',
    'lead_status',
    'company_name',
    'next_follow_up_date',
  ];
  const sortBy = allowedSorts.includes(String(queryParams.sortBy))
    ? String(queryParams.sortBy)
    : 'assigned_at';
  const sortDir = String(queryParams.sortDir || 'desc').toLowerCase() === 'asc' ? 1 : -1;

  const page = Math.max(1, Number(queryParams.page) || 1);
  const limit = Math.min(100, Math.max(5, Number(queryParams.limit) || 15));
  const skip = (page - 1) * limit;

  const [total, docs] = await Promise.all([
    Lead.countDocuments(baseQuery),
    Lead.find(baseQuery)
      .sort({ [sortBy]: sortDir, created_at: -1 })
      .skip(skip)
      .limit(limit)
      .populate('assigned_by', 'first_name last_name')
      .populate('converted_deal_id', 'deal_code deal_title deal_value pipeline_stage deal_status')
      .lean(),
  ]);

  const leadIds = docs.map((d) => d._id);
  const [recentActs, recentEmails] =
    leadIds.length > 0
      ? await Promise.all([
          Activity.find({ lead_id: { $in: leadIds } })
            .sort({ updated_at: -1 })
            .select('lead_id status title due_date updated_at created_at')
            .lean(),
          EmailLog.find({ lead_id: { $in: leadIds } })
            .sort({ sent_at: -1 })
            .select('lead_id sent_at')
            .lean(),
        ])
      : [[], []];

  const lastActivityByLead = new Map();
  for (const act of recentActs) {
    const key = String(act.lead_id);
    const ts = new Date(act.updated_at || act.created_at).getTime();
    if (!Number.isNaN(ts) && (!lastActivityByLead.has(key) || ts > lastActivityByLead.get(key))) {
      lastActivityByLead.set(key, ts);
    }
  }
  for (const em of recentEmails) {
    const key = String(em.lead_id);
    const ts = new Date(em.sent_at).getTime();
    if (!Number.isNaN(ts) && (!lastActivityByLead.has(key) || ts > lastActivityByLead.get(key))) {
      lastActivityByLead.set(key, ts);
    }
  }

  const items = docs.map((l) => {
    const lastTs = lastActivityByLead.get(String(l._id));
    const deal =
      l.converted_deal_id && typeof l.converted_deal_id === 'object' ? l.converted_deal_id : null;
    return {
      id: String(l._id),
      lead_code: l.lead_code,
      first_name: l.first_name,
      last_name: l.last_name,
      full_name: `${l.first_name} ${l.last_name}`.trim(),
      company_name: l.company_name,
      email: l.email,
      phone: l.phone || '',
      lead_source: l.lead_source,
      lead_status: l.lead_status,
      priority: l.priority,
      lead_score: l.lead_score,
      score_tier: l.score_tier,
      estimated_budget: Number(l.estimated_budget || 0),
      currency: l.currency || 'INR',
      assignment_status: l.assignment_status || 'ASSIGNED',
      assigned_at: l.assigned_at || l.created_at,
      assigned_by_name: l.assigned_by
        ? `${l.assigned_by.first_name} ${l.assigned_by.last_name}`
        : null,
      last_activity_at: lastTs ? new Date(lastTs).toISOString() : l.updated_at,
      next_follow_up_date: l.next_follow_up_date || '',
      is_converted: Boolean(deal || l.lead_status === 'Converted'),
      converted_deal: deal
        ? {
            id: String(deal._id),
            deal_code: deal.deal_code,
            deal_title: deal.deal_title,
            deal_value: Number(deal.deal_value || 0),
            pipeline_stage: deal.pipeline_stage,
            deal_status: deal.deal_status,
          }
        : null,
      created_at: l.created_at,
    };
  });

  const totalPages = Math.max(1, Math.ceil(total / limit));
  return {
    executive: {
      user_id: String(targetUser._id),
      employee_id: employee ? String(employee._id) : null,
      employee_code: employee?.employee_code || `SE-${String(targetUser._id).slice(-4).toUpperCase()}`,
      full_name: `${targetUser.first_name} ${targetUser.last_name}`.trim(),
      email: targetUser.email,
      department: employee?.department || targetUser.department || 'Sales',
      designation: employee?.designation || targetUser.designation || 'Sales Executive',
      status: targetUser.status,
      employment_status: employee?.employment_status || 'Active',
      avatar_color: targetUser.avatar_color || '#635BDB',
    },
    items,
    total,
    page,
    limit,
    totalPages,
  };
}

export async function getAssignmentReports(requester, queryParams = {}) {
  const scopeFilter = await buildLeadScopeFilter(requester);
  const leadFilter = applyAssignmentDateAndFieldFilters(scopeFilter, {
    source: queryParams.source,
    status: queryParams.status,
    assignmentStatus: queryParams.assignmentStatus,
    converted: queryParams.converted,
  });

  const matchingLeads = await Lead.find(leadFilter).select('_id').lean();
  const allowedLeadIds = matchingLeads.map((l) => l._id);

  const histQuery = {
    lead_id: { $in: allowedLeadIds },
  };

  if (queryParams.salesExecutive && queryParams.salesExecutive !== 'All') {
    if (mongoose.isValidObjectId(queryParams.salesExecutive)) {
      const execObjId = new mongoose.Types.ObjectId(queryParams.salesExecutive);
      histQuery.$or = [{ new_owner_id: execObjId }, { previous_owner_id: execObjId }];
    }
  }

  if (queryParams.dateFrom || queryParams.dateTo) {
    const range = {};
    if (queryParams.dateFrom) {
      const d = new Date(`${queryParams.dateFrom}T00:00:00.000Z`);
      if (!Number.isNaN(d.getTime())) range.$gte = d;
    }
    if (queryParams.dateTo) {
      const d = new Date(`${queryParams.dateTo}T23:59:59.999Z`);
      if (!Number.isNaN(d.getTime())) range.$lte = d;
    }
    if (Object.keys(range).length > 0) histQuery.reassigned_at = range;
  }

  const page = Math.max(1, Number(queryParams.page) || 1);
  const limit = Math.min(100, Math.max(5, Number(queryParams.limit) || 20));
  const skip = (page - 1) * limit;

  const [total, docs] = await Promise.all([
    LeadAssignmentHistory.countDocuments(histQuery),
    LeadAssignmentHistory.find(histQuery)
      .sort({ reassigned_at: -1 })
      .skip(skip)
      .limit(limit)
      .populate(
        'lead_id',
        'lead_code first_name last_name company_name lead_status lead_source estimated_budget assignment_status assigned_to converted_deal_id'
      )
      .populate('previous_owner_id', 'first_name last_name role avatar_color')
      .populate('new_owner_id', 'first_name last_name role avatar_color')
      .populate('reassigned_by', 'first_name last_name role')
      .lean(),
  ]);

  const items = docs.map((h) => {
    const lead = h.lead_id && typeof h.lead_id === 'object' ? h.lead_id : null;
    const prevOwner =
      h.previous_owner_id && typeof h.previous_owner_id === 'object' ? h.previous_owner_id : null;
    const newOwner =
      h.new_owner_id && typeof h.new_owner_id === 'object' ? h.new_owner_id : null;
    const actor =
      h.reassigned_by && typeof h.reassigned_by === 'object' ? h.reassigned_by : null;

    return {
      id: String(h._id),
      lead_id: lead ? String(lead._id) : String(h.lead_id),
      lead_code: lead?.lead_code || '',
      lead_name: lead ? `${lead.first_name} ${lead.last_name}`.trim() : 'Deleted Lead',
      company_name: lead?.company_name || '',
      lead_status: lead?.lead_status || '',
      lead_source: lead?.lead_source || '',
      estimated_budget: Number(lead?.estimated_budget || 0),
      previous_owner_id: prevOwner ? String(prevOwner._id) : null,
      previous_owner_name: prevOwner ? `${prevOwner.first_name} ${prevOwner.last_name}`.trim() : null,
      new_owner_id: newOwner ? String(newOwner._id) : null,
      new_owner_name: newOwner ? `${newOwner.first_name} ${newOwner.last_name}`.trim() : 'Unknown',
      new_owner_color: newOwner?.avatar_color || '#635BDB',
      reassigned_by_id: actor ? String(actor._id) : null,
      reassigned_by_name: actor ? `${actor.first_name} ${actor.last_name}`.trim() : 'System',
      reassigned_by_role: actor?.role || '',
      action_type: h.action_type || (prevOwner ? 'REASSIGNED' : 'ASSIGNED'),
      current_assignment_status: lead?.assignment_status || (lead?.assigned_to ? 'ASSIGNED' : 'UNASSIGNED'),
      is_current_owner:
        Boolean(lead?.assigned_to && newOwner && String(lead.assigned_to) === String(newOwner._id)),
      reason: h.reason || '',
      batch_id: h.batch_id || null,
      reassigned_at: h.reassigned_at,
    };
  });

  const totalPages = Math.max(1, Math.ceil(total / limit));
  return { items, total, page, limit, totalPages };
}
