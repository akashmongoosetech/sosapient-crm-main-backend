import { DEFAULT_ROLE_PERMISSIONS, USER_ROLES } from '../constants/rbac.js';
import { DEFAULT_SCORING_CONFIG, DEFAULT_SCORING_RULES } from '../constants/scoring.js';
import {
  Activity,
  CrmSetting,
  Customer,
  Deal,
  DealStageHistory,
  EmailLog,
  EmailTemplate,
  Employee,
  Lead,
  LeadAssignmentHistory,
  LeadScoringRule,
  Notification,
  RolePermission,
  SalesTarget,
  User,
} from '../models/index.js';
import { recalculateAllLeads } from './scoring.service.js';

export async function seedDatabaseIfEmpty() {
  // 1. Seed Role Permissions (idempotent)
  for (const role of USER_ROLES) {
    await RolePermission.findOneAndUpdate(
      { role },
      { $setOnInsert: { role, permissions: DEFAULT_ROLE_PERMISSIONS[role] } },
      { upsert: true }
    );
  }

  // 2. Seed CRM Settings
  const defaultSettings = {
    company_name: 'Sosapient Technologies',
    default_currency: 'INR',
    fiscal_year_start: 'April',
    tv_refresh_seconds: '30',
    tv_display_title: 'Sosapient CRM Live Sales Floor Overview',
    require_invite_for_signup: 'true',
    duplicate_lead_check: 'true',
    scoring_enabled: 'true',
    scoring_urgent_threshold: String(DEFAULT_SCORING_CONFIG.urgentThreshold),
    scoring_hot_threshold: String(DEFAULT_SCORING_CONFIG.hotThreshold),
    scoring_warm_threshold: String(DEFAULT_SCORING_CONFIG.warmThreshold),
    scoring_auto_priority: 'false',
    scoring_email_engagement_config: JSON.stringify(DEFAULT_SCORING_CONFIG.emailEngagement),
    scoring_deal_size_config: JSON.stringify(DEFAULT_SCORING_CONFIG.dealSize),
  };
  for (const [key, value] of Object.entries(defaultSettings)) {
    await CrmSetting.findOneAndUpdate({ key }, { $setOnInsert: { key, value } }, { upsert: true });
  }

  // 3. Internal Users — NOT auto-seeded with demo credentials.
  // Admin accounts are created only via ADMIN_EMAIL/ADMIN_PASSWORD bootstrap (server startup).
  // All other users are created via the public registration API or Admin-managed invite flow.
  // This section is intentionally empty to prevent hardcoded demo accounts.
  const admin = await User.findOne({ role: 'Admin' });
  const manager = await User.findOne({ role: 'Manager' });
  const execs = await User.find({ role: 'Sales Executive' }).limit(2);
  const exec1 = execs[0] || null;
  const exec2 = execs[1] || null;
  const hrUser = await User.findOne({ role: 'HR' });

  // 4. Seed Employees
  if ((await Employee.countDocuments()) === 0 && admin && manager) {
    const empAdmin = await Employee.create({
      employee_code: 'EMP-1001',
      user_id: admin._id,
      first_name: admin.first_name,
      last_name: admin.last_name,
      email: admin.email,
      mobile: admin.mobile,
      department: 'Executive',
      designation: 'VP of Revenue Operations',
      joining_date: '2022-03-14',
      employment_type: 'Full-Time',
      employment_status: 'Active',
      assigned_role: 'Admin',
      onboarding_stage: 'Completed',
    });

    const empMgr = await Employee.create({
      employee_code: 'EMP-1002',
      user_id: manager._id,
      first_name: manager.first_name,
      last_name: manager.last_name,
      email: manager.email,
      mobile: manager.mobile,
      department: 'Enterprise Sales',
      designation: 'Regional Sales Manager',
      reporting_manager_id: empAdmin._id,
      joining_date: '2023-01-09',
      employment_type: 'Full-Time',
      employment_status: 'Active',
      assigned_role: 'Manager',
      onboarding_stage: 'Completed',
    });

    await Employee.insertMany([
      {
        employee_code: 'EMP-1003',
        user_id: exec1._id,
        first_name: exec1.first_name,
        last_name: exec1.last_name,
        email: exec1.email,
        mobile: exec1.mobile,
        department: 'Enterprise Sales',
        designation: 'Senior Account Executive',
        reporting_manager_id: empMgr._id,
        joining_date: '2023-06-19',
        employment_type: 'Full-Time',
        employment_status: 'Active',
        assigned_role: 'Sales Executive',
        onboarding_stage: 'Completed',
      },
      {
        employee_code: 'EMP-1004',
        user_id: exec2._id,
        first_name: exec2.first_name,
        last_name: exec2.last_name,
        email: exec2.email,
        mobile: exec2.mobile,
        department: 'Mid-Market Sales',
        designation: 'Account Executive',
        reporting_manager_id: empMgr._id,
        joining_date: '2024-02-05',
        employment_type: 'Full-Time',
        employment_status: 'Active',
        assigned_role: 'Sales Executive',
        onboarding_stage: 'Completed',
      },
      {
        employee_code: 'EMP-1005',
        user_id: hrUser?._id || null,
        first_name: hrUser?.first_name || 'Nadia',
        last_name: hrUser?.last_name || 'Brooks',
        email: hrUser?.email || 'hr@Sosapientcrm.internal',
        mobile: '+1 (415) 555-0105',
        department: 'People & HR',
        designation: 'HR Operations Lead',
        reporting_manager_id: empAdmin._id,
        joining_date: '2023-09-11',
        employment_type: 'Full-Time',
        employment_status: 'Active',
        assigned_role: 'HR',
        onboarding_stage: 'Completed',
      },
      {
        employee_code: 'EMP-1006',
        first_name: 'Jordan',
        last_name: 'Kim',
        email: 'jordan.kim@Sosapientcrm.internal',
        mobile: '+1 (415) 555-0192',
        department: 'Solutions Engineering',
        designation: 'Pre-Sales Architect',
        reporting_manager_id: empAdmin._id,
        joining_date: '2026-01-12',
        employment_type: 'Full-Time',
        employment_status: 'Onboarding',
        assigned_role: 'None',
        onboarding_stage: 'CRM Training',
      },
    ]);
  }

  // 5. Seed Automated Lead Scoring Rules
  if ((await LeadScoringRule.countDocuments()) === 0 && admin) {
    await LeadScoringRule.insertMany(
      DEFAULT_SCORING_RULES.map((r) => ({ ...r, created_by: admin._id }))
    );
  }

  // 6. Seed Email Templates
  let introTemplate;
  if ((await EmailTemplate.countDocuments()) === 0 && admin && manager && exec1) {
    const templates = await EmailTemplate.insertMany([
      {
        name: 'Enterprise Discovery Intro',
        category: 'Introduction',
        subject: 'Quick intro for {{company_name}} — {{interested_service}}',
        body: 'Hi {{first_name}},\n\nThanks for connecting with us regarding {{interested_service}} for {{company_name}}. Would you have 20 minutes this week to align on goals and timeline?\n\nBest regards,\n{{sender_name}}\n{{sender_title}}',
        is_shared: true,
        created_by: admin._id,
      },
      {
        name: 'Post-Demo Proposal Follow-up',
        category: 'Proposal',
        subject: 'Tailored rollout plan & estimate ({{estimated_budget}}) for {{company_name}}',
        body: 'Hi {{first_name}},\n\nFollowing our walkthrough, I have attached our phased implementation plan for {{company_name}}. Let me know if your stakeholders have any security or procurement questions.\n\nWarm regards,\n{{sender_name}}',
        is_shared: true,
        created_by: manager._id,
      },
      {
        name: 'Executive Check-in Follow-up',
        category: 'Follow-up',
        subject: 'Next steps on {{interested_service}} at {{company_name}}',
        body: 'Hi {{first_name}},\n\nCircling back to see if we can confirm a technical scoping session with your team next Tuesday.\n\nBest,\n{{sender_name}}',
        is_shared: true,
        created_by: exec1._id,
      },
    ]);
    introTemplate = templates[0];
  } else {
    introTemplate = await EmailTemplate.findOne();
  }

  // 7. Seed Leads, Customers, Deals, Activities, Email Logs & Targets
  if ((await Lead.countDocuments()) === 0 && admin && manager && exec1 && exec2) {
    const lead1 = await Lead.create({
      lead_code: 'LD-3001',
      first_name: 'Sarah',
      last_name: 'Jenkins',
      company_name: 'Meridian Health Systems',
      email: 's.jenkins@meridianhealth.io',
      phone: '+1 (312) 555-0144',
      industry: 'Healthcare',
      designation: 'VP of Digital Transformation',
      lead_source: 'Referral',
      lead_status: 'Negotiation',
      priority: 'High',
      assigned_to: exec1._id,
      assigned_manager: manager._id,
      estimated_budget: 145000,
      interested_service: 'Enterprise Cloud CRM',
      expected_closing_date: '2026-12-28',
      next_follow_up_date: '2026-12-18',
      description: 'Multi-clinic rollout across 14 regional sites.',
      created_by: manager._id,
      updated_by: exec1._id,
    });

    const lead2 = await Lead.create({
      lead_code: 'LD-3002',
      first_name: 'David',
      last_name: 'Chen',
      company_name: 'Aether Logistics Group',
      email: 'dchen@aetherlogistics.com',
      phone: '+1 (206) 555-0188',
      industry: 'Logistics',
      designation: 'Chief Technology Officer',
      lead_source: 'Partner',
      lead_status: 'Converted',
      priority: 'High',
      assigned_to: exec1._id,
      assigned_manager: manager._id,
      estimated_budget: 210000,
      interested_service: 'Fleet Analytics & CRM Suite',
      expected_closing_date: '2026-12-20',
      description: 'Converted enterprise flagship deal.',
      created_by: admin._id,
      updated_by: exec1._id,
    });

    const lead3 = await Lead.create({
      lead_code: 'LD-3003',
      first_name: 'Rohan',
      last_name: 'Mehta',
      company_name: 'Northstar FinTech',
      email: 'rohan.mehta@northstarfintech.com',
      phone: '+1 (646) 555-0177',
      industry: 'Finance',
      designation: 'Director of Revenue Ops',
      lead_source: 'Conference',
      lead_status: 'Qualified',
      priority: 'Medium',
      assigned_to: exec2._id,
      assigned_manager: manager._id,
      estimated_budget: 78000,
      interested_service: 'RevOps Automation',
      expected_closing_date: '2027-01-15',
      next_follow_up_date: '2026-12-16',
      created_by: manager._id,
      updated_by: exec2._id,
    });

    const lead4 = await Lead.create({
      lead_code: 'LD-3004',
      first_name: 'Claire',
      last_name: 'Moreau',
      company_name: 'Helios Energy Corp',
      email: 'c.moreau@heliosenergy.com',
      phone: '+1 (713) 555-0162',
      industry: 'Energy',
      designation: 'Head of Commercial Operations',
      lead_source: 'Website',
      lead_status: 'Proposal Sent',
      priority: 'High',
      assigned_to: exec2._id,
      assigned_manager: manager._id,
      estimated_budget: 118000,
      interested_service: 'Enterprise Analytics Suite',
      expected_closing_date: '2026-12-29',
      next_follow_up_date: '2026-12-17',
      created_by: admin._id,
      updated_by: exec2._id,
    });

    const lead5 = await Lead.create({
      lead_code: 'LD-3005',
      first_name: 'Daniel',
      last_name: 'Okafor',
      company_name: 'Vertex Cloud Labs',
      email: 'd.okafor@vertexcloud.dev',
      phone: '+1 (512) 555-0133',
      industry: 'SaaS',
      designation: 'VP of Sales',
      lead_source: 'LinkedIn',
      lead_status: 'New',
      priority: 'Medium',
      assigned_to: exec1._id,
      assigned_manager: manager._id,
      estimated_budget: 64000,
      interested_service: 'Pipeline Intelligence',
      expected_closing_date: '2027-01-25',
      next_follow_up_date: '2026-12-15',
      created_by: manager._id,
      updated_by: manager._id,
    });

    const customer = await Customer.create({
      customer_code: 'CUS-2001',
      company_name: lead2.company_name,
      normalized_company: lead2.company_name.toLowerCase(),
      primary_contact_name: 'David Chen',
      primary_email: lead2.email,
      phone: lead2.phone,
      industry: lead2.industry,
      website: 'https://aetherlogistics.example.com',
      city: 'Seattle',
      country: 'United States',
      account_tier: 'Enterprise',
      account_status: 'Expansion',
      annual_revenue: 42000000,
      employee_count: 680,
      owner_id: exec1._id,
      assigned_manager: manager._id,
      account_summary: 'Flagship enterprise logistics partner running Fleet Analytics across 4 hubs; APAC expansion targeted next quarter.',
      contacts: [
        {
          id: 'ctc-seed-aether-1',
          name: 'David Chen',
          email: lead2.email,
          phone: lead2.phone,
          role: 'CTO · Executive Sponsor',
          is_primary: true,
        },
        {
          id: 'ctc-seed-aether-2',
          name: 'Priya Nair',
          email: 'p.nair@aetherlogistics.com',
          phone: '+1 (206) 555-0194',
          role: 'VP Supply Chain · Champion',
          is_primary: false,
        },
      ],
      notes: [
        {
          id: 'note-seed-aether-1',
          text: 'QBR completed with David Chen — team requested multi-warehouse expansion pricing before end of quarter.',
          author: `${exec1.first_name} ${exec1.last_name}`,
          author_id: exec1._id,
          created_at: new Date().toISOString(),
        },
      ],
      created_from_lead_id: lead2._id,
    });

    const meridianCustomer = await Customer.create({
      customer_code: 'CUS-2002',
      company_name: lead1.company_name,
      normalized_company: lead1.company_name.toLowerCase(),
      primary_contact_name: 'Sarah Jenkins',
      primary_email: lead1.email,
      phone: lead1.phone,
      industry: lead1.industry,
      website: 'https://meridianhealth.example.io',
      city: 'Chicago',
      country: 'United States',
      account_tier: 'Enterprise',
      account_status: 'Prospect',
      annual_revenue: 85000000,
      employee_count: 1450,
      owner_id: exec1._id,
      assigned_manager: manager._id,
      account_summary: '14-clinic regional rollout currently in final legal redlines and HIPAA architecture review.',
      contacts: [
        {
          id: 'ctc-seed-meridian-1',
          name: 'Sarah Jenkins',
          email: lead1.email,
          phone: lead1.phone,
          role: 'VP Digital · Decision Maker',
          is_primary: true,
        },
        {
          id: 'ctc-seed-meridian-2',
          name: 'Dr. Marcus Bell',
          email: 'm.bell@meridianhealth.io',
          phone: '+1 (312) 555-0171',
          role: 'CISO · Technical Evaluator',
          is_primary: false,
        },
      ],
      notes: [
        {
          id: 'note-seed-meridian-1',
          text: 'InfoSec approved the architecture brief; procurement review scheduled this week.',
          author: `${exec1.first_name} ${exec1.last_name}`,
          author_id: exec1._id,
          created_at: new Date().toISOString(),
        },
      ],
      created_from_lead_id: lead1._id,
    });

    const heliosCustomer = await Customer.create({
      customer_code: 'CUS-2003',
      company_name: lead4.company_name,
      normalized_company: lead4.company_name.toLowerCase(),
      primary_contact_name: 'Claire Moreau',
      primary_email: lead4.email,
      phone: lead4.phone,
      industry: lead4.industry,
      website: 'https://heliosenergy.example.com',
      city: 'Houston',
      country: 'United States',
      account_tier: 'Mid-Market',
      account_status: 'Prospect',
      annual_revenue: 29000000,
      employee_count: 340,
      owner_id: exec2._id,
      assigned_manager: manager._id,
      account_summary: 'Commercial analytics deployment for grid operations; SSO walkthrough active.',
      contacts: [
        {
          id: 'ctc-seed-helios-1',
          name: 'Claire Moreau',
          email: lead4.email,
          phone: lead4.phone,
          role: 'Head of Commercial Ops · Champion',
          is_primary: true,
        },
      ],
      notes: [],
      created_from_lead_id: lead4._id,
    });

    const dealWon = await Deal.create({
      deal_code: 'DL-4001',
      deal_title: 'Aether Logistics — Enterprise Fleet CRM',
      lead_id: lead2._id,
      customer_id: customer._id,
      company_name: customer.company_name,
      contact_person: 'David Chen',
      deal_value: 210000,
      pipeline_stage: 'Closed Won',
      deal_status: 'Won',
      health_status: 'On Track',
      probability: 100,
      expected_closing_date: '2026-12-10',
      closed_at: new Date(),
      assigned_to: exec1._id,
      assigned_manager: manager._id,
      product_service: 'Fleet Analytics & CRM Suite',
      priority: 'High',
      created_by: exec1._id,
      updated_by: exec1._id,
    });

    lead2.customer_id = customer._id;
    lead2.converted_deal_id = dealWon._id;
    await lead2.save();

    lead1.customer_id = meridianCustomer._id;
    await lead1.save();

    lead4.customer_id = heliosCustomer._id;
    await lead4.save();

    const dealOpen = await Deal.create({
      deal_code: 'DL-4002',
      deal_title: 'Meridian Health — Regional Rollout',
      lead_id: lead1._id,
      customer_id: meridianCustomer._id,
      company_name: lead1.company_name,
      contact_person: 'Sarah Jenkins',
      deal_value: 145000,
      pipeline_stage: 'Negotiation',
      deal_status: 'Open',
      health_status: 'On Track',
      probability: 75,
      expected_closing_date: '2026-12-28',
      assigned_to: exec1._id,
      assigned_manager: manager._id,
      product_service: 'Enterprise Cloud CRM',
      priority: 'High',
      created_by: exec1._id,
      updated_by: exec1._id,
    });

    const dealProposal = await Deal.create({
      deal_code: 'DL-4003',
      deal_title: 'Helios Energy — Commercial Analytics',
      lead_id: lead4._id,
      customer_id: heliosCustomer._id,
      company_name: lead4.company_name,
      contact_person: 'Claire Moreau',
      deal_value: 118000,
      pipeline_stage: 'Proposal',
      deal_status: 'Open',
      health_status: 'Need Attention',
      probability: 60,
      expected_closing_date: '2026-12-29',
      assigned_to: exec2._id,
      assigned_manager: manager._id,
      product_service: 'Enterprise Analytics Suite',
      priority: 'High',
      created_by: exec2._id,
      updated_by: exec2._id,
    });

    await DealStageHistory.insertMany([
      { deal_id: dealWon._id, from_stage: 'Negotiation', to_stage: 'Closed Won', changed_by: exec1._id },
      { deal_id: dealOpen._id, from_stage: 'Proposal', to_stage: 'Negotiation', changed_by: exec1._id },
      { deal_id: dealProposal._id, from_stage: 'Qualification', to_stage: 'Proposal', changed_by: exec2._id },
    ]);

    await LeadAssignmentHistory.insertMany([
      { lead_id: lead1._id, previous_owner_id: null, new_owner_id: exec1._id, reassigned_by: manager._id, reason: 'Initial territory assignment' },
      { lead_id: lead2._id, previous_owner_id: null, new_owner_id: exec1._id, reassigned_by: admin._id, reason: 'Enterprise partner referral' },
      { lead_id: lead3._id, previous_owner_id: null, new_owner_id: exec2._id, reassigned_by: manager._id, reason: 'Conference booth handoff' },
      { lead_id: lead4._id, previous_owner_id: null, new_owner_id: exec2._id, reassigned_by: admin._id, reason: 'Enterprise inbound routing' },
      { lead_id: lead5._id, previous_owner_id: null, new_owner_id: exec1._id, reassigned_by: manager._id, reason: 'SaaS vertical owner' },
    ]);

    await EmailLog.create({
      lead_id: lead1._id,
      contact_name: 'Sarah Jenkins',
      company_name: lead1.company_name,
      recipient_email: lead1.email,
      subject: 'Re: Security architecture & HIPAA compliance review',
      body: 'Thanks Alex, our InfoSec team approved the architecture brief. Ready to review contract terms.',
      template_id: introTemplate?._id || null,
      template_name: introTemplate?.name || '',
      direction: 'Inbound',
      status: 'Replied',
      sent_by: exec1._id,
    });

    await Activity.insertMany([
      {
        activity_type: 'Meeting',
        title: 'Procurement & Legal Redline Review',
        description: 'Finalize MSA terms with Meridian Health legal counsel.',
        lead_id: lead1._id,
        deal_id: dealOpen._id,
        assigned_to: exec1._id,
        due_date: '2026-12-18',
        priority: 'High',
        status: 'Scheduled',
        created_by: exec1._id,
      },
      {
        activity_type: 'Phone Call',
        title: 'Security Questionnaire Walkthrough',
        description: 'Review SSO and audit log controls with Helios Energy IT.',
        lead_id: lead4._id,
        deal_id: dealProposal._id,
        assigned_to: exec2._id,
        due_date: '2026-12-17',
        priority: 'High',
        status: 'Scheduled',
        created_by: exec2._id,
      },
    ]);

    const year = new Date().getFullYear();
    await SalesTarget.insertMany([
      {
        title: `FY ${year} Company Revenue Quota`,
        scope: 'Company',
        period: 'Yearly',
        period_label: `FY ${year}`,
        start_date: `${year}-01-01`,
        end_date: `${year}-12-31`,
        target_amount: 850000,
        created_by: admin._id,
      },
      {
        title: `Q4 ${year} Enterprise Team Quota`,
        scope: 'Team',
        period: 'Quarterly',
        period_label: `Q4 ${year}`,
        start_date: `${year}-01-01`,
        end_date: `${year}-12-31`,
        target_amount: 450000,
        assigned_manager_id: manager._id,
        created_by: admin._id,
      },
      {
        title: `Q4 ${year} Alex Chen Individual Quota`,
        scope: 'Individual',
        period: 'Quarterly',
        period_label: `Q4 ${year}`,
        start_date: `${year}-01-01`,
        end_date: `${year}-12-31`,
        target_amount: 250000,
        assigned_user_id: exec1._id,
        created_by: admin._id,
      },
    ]);

    await Notification.insertMany([
      {
        user_id: admin._id,
        title: 'MongoDB Database Ready',
        message: 'Sosapient CRM is running exclusively on MongoDB (Mongoose) with seeded data.',
        type: 'success',
        entity_type: 'system',
      },
      {
        user_id: exec1._id,
        title: 'Meridian Health Replied',
        message: 'Sarah Jenkins approved the architecture brief and is ready for contract review.',
        type: 'info',
        entity_type: 'lead',
        entity_id: String(lead1._id),
      },
    ]);

    // Seed two unassigned incoming leads so Admin/Manager/HR can immediately assign them
    await Lead.insertMany([
      {
        lead_code: 'LD-3006',
        first_name: 'Rohan',
        last_name: 'Deshmukh',
        company_name: 'Malwa Precision Auto Components',
        email: 'rohan.deshmukh@malwaprecision.in',
        phone: '+91 98260 44112',
        industry: 'Manufacturing',
        designation: 'VP Operations',
        city: 'Indore',
        state: 'Madhya Pradesh',
        country: 'India',
        lead_source: 'Website',
        lead_status: 'New',
        priority: 'High',
        assigned_to: null,
        assigned_manager: manager._id,
        assigned_by: null,
        assigned_at: null,
        assignment_status: 'UNASSIGNED',
        estimated_budget: 275000,
        currency: 'INR',
        interested_service: 'Dealer & B2B Sales CRM Rollout',
        next_follow_up_date: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10),
        description: 'Inbound inquiry from Indore plant team looking to centralize 18 field sales executives.',
        created_by: admin._id,
        updated_by: admin._id,
      },
      {
        lead_code: 'LD-3007',
        first_name: 'Ananya',
        last_name: 'Kulkarni',
        company_name: 'Narmada MedTech Solutions',
        email: 'ananya.k@narmadamedtech.in',
        phone: '+91 98272 88301',
        industry: 'Healthcare',
        designation: 'Head of Commercial Growth',
        city: 'Bhopal',
        state: 'Madhya Pradesh',
        country: 'India',
        lead_source: 'LinkedIn',
        lead_status: 'New',
        priority: 'Medium',
        assigned_to: null,
        assigned_manager: manager._id,
        assigned_by: null,
        assigned_at: null,
        assignment_status: 'UNASSIGNED',
        estimated_budget: 150000,
        currency: 'INR',
        interested_service: 'Multi-City Lead Tracking & Analytics',
        next_follow_up_date: new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10),
        description: 'Hospital supply chain team requesting demo for Bhopal and Ujjain sales reps.',
        created_by: admin._id,
        updated_by: admin._id,
      },
    ]);

    await recalculateAllLeads();
  }

  // Safe, idempotent migration for existing databases (preserves all numeric values & records)
  await Promise.all([
    Lead.updateMany(
      { $or: [{ currency: { $exists: false } }, { currency: '' }, { currency: null }] },
      { $set: { currency: 'INR' } }
    ),
    Lead.updateMany(
      {
        assigned_to: { $ne: null },
        $or: [
          { assignment_status: { $exists: false } },
          { assignment_status: null },
          { assignment_status: 'UNASSIGNED' },
        ],
      },
      { $set: { assignment_status: 'ASSIGNED' } }
    ),
    Lead.updateMany(
      {
        assigned_to: null,
        $or: [{ assignment_status: { $exists: false } }, { assignment_status: null }],
      },
      { $set: { assignment_status: 'UNASSIGNED' } }
    ),
    RolePermission.updateOne(
      { role: 'HR' },
      { $addToSet: { permissions: { $each: ['leads:read', 'leads:assign', 'leads:export'] } } }
    ),
  ]);

  const missingAssignedAt = await Lead.find({
    assigned_to: { $ne: null },
    $or: [{ assigned_at: null }, { assigned_at: { $exists: false } }],
  })
    .select('_id created_at')
    .lean();

  if (missingAssignedAt.length > 0) {
    await Lead.bulkWrite(
      missingAssignedAt.map((doc) => ({
        updateOne: {
          filter: { _id: doc._id },
          update: { $set: { assigned_at: doc.created_at || new Date() } },
        },
      }))
    );
  }
}
