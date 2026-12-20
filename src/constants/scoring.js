export const SCORING_CATEGORIES = [
  'Intent',
  'Firmographic',
  'Engagement',
  'Behavioral',
  'Negative',
];

export const SCORING_FIELDS = [
  'estimated_budget',
  'designation',
  'lead_source',
  'lead_status',
  'industry',
  'priority',
  'inbound_email_count',
  'outbound_email_count',
  'email_reply_rate',
  'email_count',
  'activity_count',
  'has_phone',
  'has_follow_up',
];

export const DEFAULT_SCORING_CONFIG = {
  enabled: true,
  urgentThreshold: 85,
  hotThreshold: 70,
  warmThreshold: 40,
  autoSyncPriority: false,
  emailEngagement: {
    enabled: true,
    outboundEmailPoints: 4,
    inboundReplyPoints: 15,
    replyRateBonusThresholdPct: 25,
    replyRateBonusPoints: 10,
    maxEmailPoints: 35,
  },
  dealSize: {
    enabled: true,
    useLinkedDealValue: true,
    smallThreshold: 25000,
    smallPoints: 5,
    midThreshold: 100000,
    midPoints: 15,
    enterpriseThreshold: 300000,
    enterprisePoints: 25,
    strategicThreshold: 750000,
    strategicPoints: 35,
    maxDealPoints: 35,
  },
};

export const SCORING_OPERATORS = [
  'gte',
  'gt',
  'lte',
  'lt',
  'equals',
  'not_equals',
  'contains',
  'in',
  'is_not_empty',
  'is_empty',
];

export const DEAL_STAGES = [
  'Qualification',
  'Needs Analysis',
  'Proposal',
  'Negotiation',
  'Contract Sent',
  'Closed Won',
  'Closed Lost',
];

export const STAGE_DEFAULT_PROB = {
  Qualification: 20,
  'Needs Analysis': 35,
  Proposal: 55,
  Negotiation: 75,
  'Contract Sent': 90,
  'Closed Won': 100,
  'Closed Lost': 0,
};

export const LEAD_STATUSES = [
  'New',
  'Contacted',
  'Qualified',
  'Proposal Sent',
  'Negotiation',
  'Converted',
  'Lost',
];

export const PRIORITIES = ['Low', 'Medium', 'High', 'Urgent'];

export const EMAIL_TEMPLATE_CATEGORIES = [
  'Introduction',
  'Follow-up',
  'Proposal',
  'Meeting Request',
  'Re-engagement',
  'Onboarding',
];

export const ACTIVITY_TYPES = [
  'Phone Call',
  'Email',
  'WhatsApp',
  'Meeting',
  'Demo',
  'Follow-up',
  'Customer Visit',
  'Internal Note',
  'Task',
];

export const DEFAULT_SCORING_RULES = [
  {
    name: 'Enterprise Budget (₹1,00,000+)',
    category: 'Intent',
    field: 'estimated_budget',
    operator: 'gte',
    value: '100000',
    points: 25,
    is_active: true,
    description: 'High-value enterprise opportunity with ₹1,00,000+ budget.',
  },
  {
    name: 'Mid-Market Budget (₹40,000+)',
    category: 'Intent',
    field: 'estimated_budget',
    operator: 'gte',
    value: '40000',
    points: 15,
    is_active: true,
    description: 'Qualified mid-market budget threshold.',
  },
  {
    name: 'Executive Decision-Maker Title',
    category: 'Firmographic',
    field: 'designation',
    operator: 'contains',
    value: 'VP,CTO,CEO,CIO,CFO,Director,Head,Chief',
    points: 20,
    is_active: true,
    description: 'Economic buyer or senior leadership contact.',
  },
  {
    name: 'Warm Referral or Partner Source',
    category: 'Firmographic',
    field: 'lead_source',
    operator: 'in',
    value: 'Referral,Partner,Conference',
    points: 15,
    is_active: true,
    description: 'High-trust inbound channel with proven conversion lift.',
  },
  {
    name: 'Advanced Pipeline Qualification',
    category: 'Behavioral',
    field: 'lead_status',
    operator: 'in',
    value: 'Qualified,Proposal Sent,Negotiation,Converted',
    points: 20,
    is_active: true,
    description: 'Lead has progressed beyond initial discovery.',
  },
  {
    name: 'Prospect Replied via Email',
    category: 'Engagement',
    field: 'inbound_email_count',
    operator: 'gte',
    value: '1',
    points: 15,
    is_active: true,
    description: 'Active two-way email engagement recorded.',
  },
  {
    name: 'Multi-Touch Activity Momentum',
    category: 'Engagement',
    field: 'activity_count',
    operator: 'gte',
    value: '1',
    points: 10,
    is_active: true,
    description: 'Scheduled or completed calls, demos, or follow-ups.',
  },
  {
    name: 'Direct Phone Captured',
    category: 'Firmographic',
    field: 'has_phone',
    operator: 'is_not_empty',
    value: '',
    points: 5,
    is_active: true,
    description: 'Direct phone number available for outbound follow-up.',
  },
  {
    name: 'Marked Lost Disqualification',
    category: 'Negative',
    field: 'lead_status',
    operator: 'equals',
    value: 'Lost',
    points: -40,
    is_active: true,
    description: 'Deprioritize disqualified or lost prospects.',
  },
];
