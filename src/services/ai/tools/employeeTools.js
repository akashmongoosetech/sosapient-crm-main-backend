import { Deal, Employee, Lead, SalesTarget, User } from '../../../models/index.js';
import { getTeamUserIds } from '../../../middleware/auth.middleware.js';
import { safePct } from '../../dashboard.service.js';

function escapeRegex(value) {
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function getEmployeeDirectory(user, args = {}) {
  const query = String(args.query || '').trim();
  const department = String(args.department || '').trim();
  const status = String(args.status || '').trim();
  const filter = {};

  if (query) {
    const rx = new RegExp(escapeRegex(query), 'i');
    filter.$or = [{ employee_code: rx }, { first_name: rx }, { last_name: rx }, { email: rx }, { designation: rx }, { department: rx }];
  }
  if (department) filter.department = new RegExp(escapeRegex(department), 'i');
  if (status && ['Active', 'Onboarding', 'On Leave', 'Inactive'].includes(status)) filter.employment_status = status;

  const isHrOrAdmin = user.role === 'Admin' || user.role === 'HR';
  const selectFields = isHrOrAdmin
    ? 'employee_code first_name last_name email mobile department designation joining_date employment_type employment_status assigned_role onboarding_stage'
    : 'employee_code first_name last_name email department designation employment_status assigned_role';

  const [employees, totalCount] = await Promise.all([
    Employee.find(filter).sort({ first_name: 1 }).limit(15).select(selectFields).lean(),
    Employee.countDocuments(filter),
  ]);

  return {
    data: {
      totalCount,
      employees: employees.map((e) => ({
        id: String(e._id),
        employee_code: e.employee_code,
        full_name: `${e.first_name} ${e.last_name}`.trim(),
        email: e.email,
        department: e.department,
        designation: e.designation,
        employment_status: e.employment_status,
        assigned_role: e.assigned_role,
        ...(isHrOrAdmin ? { joining_date: e.joining_date, employment_type: e.employment_type, onboarding_stage: e.onboarding_stage } : {}),
      })),
    },
    sources: employees.slice(0, 5).map((e) => ({
      type: 'employee',
      id: String(e._id),
      code: e.employee_code,
      title: `${e.first_name} ${e.last_name}`,
      subtitle: `${e.designation} • ${e.department}`,
      status: e.employment_status,
      metric: e.assigned_role,
      route: '/app/employees',
      searchQuery: e.employee_code,
    })),
  };
}

export async function getTeamOrExecutivePerformance(user, args = {}) {
  if (user.role === 'HR') {
    const err = new Error('Access denied: HR role cannot access commercial sales performance or revenue targets.');
    err.code = 'RBAC_DENIED';
    err.statusCode = 403;
    throw err;
  }

  let repFilter = { status: 'active' };
  if (user.role === 'Sales Executive') {
    repFilter = { _id: user._id };
  } else if (user.role === 'Manager') {
    const teamIds = await getTeamUserIds(user.id);
    repFilter = { _id: { $in: teamIds }, status: 'active' };
  } else {
    repFilter = { role: { $in: ['Sales Executive', 'Manager'] }, status: 'active' };
  }

  if (args.employeeName && user.role !== 'Sales Executive') {
    const rx = new RegExp(escapeRegex(args.employeeName), 'i');
    repFilter = { $and: [repFilter, { $or: [{ first_name: rx }, { last_name: rx }, { email: rx }] }] };
  }

  const reps = await User.find(repFilter).select('first_name last_name email role designation department').limit(15).lean();
  const performance = await Promise.all(
    reps.map(async (rep) => {
      const [leadsAssigned, leadsConverted, deals, targets] = await Promise.all([
        Lead.countDocuments({ is_deleted: false, assigned_to: rep._id }),
        Lead.countDocuments({ is_deleted: false, assigned_to: rep._id, lead_status: 'Converted' }),
        Deal.find({ is_deleted: false, assigned_to: rep._id }).select('deal_status deal_value').lean(),
        SalesTarget.find({ scope: 'Individual', assigned_user_id: rep._id }).select('target_amount period_label').lean(),
      ]);

      const won = deals.filter((d) => d.deal_status === 'Won');
      const open = deals.filter((d) => d.deal_status === 'Open');
      const lost = deals.filter((d) => d.deal_status === 'Lost');
      const wonRevenue = won.reduce((s, d) => s + Number(d.deal_value || 0), 0);
      const openPipeline = open.reduce((s, d) => s + Number(d.deal_value || 0), 0);
      const targetAmount = targets.reduce((s, t) => s + Number(t.target_amount || 0), 0);

      return {
        id: String(rep._id),
        name: `${rep.first_name} ${rep.last_name}`.trim(),
        role: rep.role,
        designation: rep.designation,
        leadsAssigned,
        leadsConverted,
        conversionRatePct: safePct(leadsConverted, leadsAssigned),
        wonDeals: won.length,
        openDeals: open.length,
        lostDeals: lost.length,
        winRatePct: safePct(won.length, won.length + lost.length),
        wonRevenue,
        openPipeline,
        targetAmount,
        targetAchievementPct: safePct(wonRevenue, targetAmount),
      };
    })
  );

  performance.sort((a, b) => b.wonRevenue - a.wonRevenue);
  return {
    data: { scope: user.role === 'Admin' ? 'company' : user.role === 'Manager' ? 'team' : 'personal', count: performance.length, executives: performance },
    sources: [
      {
        type: 'analytics',
        id: 'team-performance',
        code: 'PERF',
        title: 'Sales Team Performance',
        subtitle: `${performance.length} member(s) evaluated`,
        status: 'Live',
        metric: performance[0] ? `Top: ${performance[0].name}` : '',
        route: '/app/analytics',
        searchQuery: '',
      },
    ],
  };
}
