import crypto from 'crypto';
import {
  AIKnowledgeChunk,
  AIKnowledgeDocument,
  Activity,
  Deal,
  EmailLog,
  Lead,
} from '../../../models/index.js';
import { generateEmbeddings } from './embeddingService.js';

const DEFAULT_CRM_KNOWLEDGE_DOCS = [
  {
    sourceId: 'crm-doc-lead-scoring',
    sourceType: 'crm_doc',
    title: 'SoSapient CRM Lead Scoring & Priority Guide',
    visibility: 'public_crm',
    allowedRoles: ['Admin', 'Manager', 'Sales Executive', 'HR'],
    tags: ['lead-scoring', 'hot-leads', 'qualification'],
    content: [
      'SoSapient CRM automatically scores every lead from 0 to 100 based on configurable Lead Scoring Rules (budget, company profile, source quality, engagement, and follow-up responsiveness).',
      'Score Tiers: Hot leads score 75 to 100 and require immediate same-day outreach; Warm leads score 45 to 74 and should be nurtured with scheduled demos or proposals; Cold leads score 0 to 44.',
      'Valid Lead Statuses are: New, Contacted, Qualified, Proposal Sent, Negotiation, Converted, and Lost.',
      'When a lead is qualified and ready to close, convert it into a Deal and Customer record from the Leads workspace so revenue forecasting and pipeline stage tracking stay accurate.',
    ].join('\n\n'),
  },
  {
    sourceId: 'crm-doc-deal-pipeline',
    sourceType: 'crm_doc',
    title: 'SoSapient CRM Sales Pipeline & Deal Health Workflow',
    visibility: 'role_scoped',
    allowedRoles: ['Admin', 'Manager', 'Sales Executive'],
    tags: ['deals', 'pipeline', 'stages', 'forecast'],
    content: [
      'SoSapient CRM tracks deals across seven standard pipeline stages: Qualification, Needs Analysis, Proposal, Negotiation, Contract Sent, Closed Won, and Closed Lost.',
      'Deal Status is Open while progressing through Qualification to Contract Sent, Won when Closed Won, and Lost when Closed Lost.',
      'Deal Health Status classifies open deals as On Track, Need Attention, or At Risk based on expected closing date, inactivity, and probability.',
      'Every stage change is automatically logged in DealStageHistory so managers and executives can audit deal velocity and bottlenecks.',
    ].join('\n\n'),
  },
  {
    sourceId: 'crm-doc-followups-activities',
    sourceType: 'sop',
    title: 'Follow-Up Discipline & Activity Logging SOP',
    visibility: 'role_scoped',
    allowedRoles: ['Admin', 'Manager', 'Sales Executive'],
    tags: ['follow-ups', 'activities', 'sop', 'overdue'],
    content: [
      'Sales executives should log every Phone Call, Email, WhatsApp message, Meeting, Demo, Follow-up, or Task in the Activities module linked to the relevant Lead or Deal.',
      'Activity statuses are Scheduled, Completed, Overdue, and Cancelled. Any scheduled activity whose due date has passed should be cleared or rescheduled on priority.',
      'Always record an outcome note when completing a follow-up so your manager and the AI Assistant have accurate context for the next touchpoint.',
    ].join('\n\n'),
  },
  {
    sourceId: 'crm-doc-rbac-security',
    sourceType: 'faq',
    title: 'Role Permissions & CRM Data Access Policy',
    visibility: 'public_crm',
    allowedRoles: ['Admin', 'Manager', 'Sales Executive', 'HR'],
    tags: ['rbac', 'security', 'roles', 'privacy'],
    content: [
      'SoSapient CRM enforces strict Role-Based Access Control (RBAC) across every module and the AI CRM Assistant:',
      '- Admin: Full visibility across all leads, deals, customers, activities, employees, analytics, and AI configuration.',
      '- Manager: Visibility over own records and direct-report sales team members (team leads, deals, activities, and team targets).',
      '- Sales Executive: Visibility strictly limited to assigned or created leads, deals, activities, and individual sales targets.',
      '- HR: Access to employee directory, onboarding status, and HR dashboard metrics only. Commercial sales leads, deals, and revenue figures are restricted.',
    ].join('\n\n'),
  },
];

function computeHash(text) {
  return crypto.createHash('sha256').update(String(text || '')).digest('hex');
}

export function chunkText(text, chunkSize = 850, overlap = 130) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  if (normalized.length <= chunkSize) return [normalized];

  const chunks = [];
  let start = 0;
  while (start < normalized.length) {
    let end = Math.min(normalized.length, start + chunkSize);
    if (end < normalized.length) {
      const breakPoint = Math.max(
        normalized.lastIndexOf('\n\n', end),
        normalized.lastIndexOf('. ', end),
        normalized.lastIndexOf('\n', end)
      );
      if (breakPoint > start + Math.floor(chunkSize * 0.45)) end = breakPoint + 1;
    }
    const piece = normalized.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= normalized.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

export async function upsertKnowledgeDocument({
  sourceType,
  sourceCollection = '',
  sourceId = '',
  title,
  content,
  visibility = 'role_scoped',
  allowedRoles = ['Admin', 'Manager', 'Sales Executive'],
  ownerId = null,
  managerId = null,
  tags = [],
  metadata = {},
  createdBy = null,
  forceReembed = false,
}) {
  const trimmedContent = String(content || '').trim();
  if (!trimmedContent) return null;

  const contentHash = computeHash(`${title}\n${trimmedContent}\n${visibility}\n${allowedRoles.join(',')}`);
  const existing = sourceId ? await AIKnowledgeDocument.findOne({ sourceCollection, sourceId }) : null;

  if (existing && !forceReembed && existing.contentHash === contentHash && existing.status === 'indexed') {
    const existingChunks = await AIKnowledgeChunk.countDocuments({ documentId: existing._id, isActive: true });
    if (existingChunks > 0) return { document: existing, skipped: true, chunkCount: existingChunks };
  }

  const doc = existing
    ? await AIKnowledgeDocument.findByIdAndUpdate(
        existing._id,
        {
          sourceType,
          title: String(title || 'CRM Knowledge').slice(0, 240),
          content: trimmedContent.slice(0, 50000),
          contentHash,
          visibility,
          allowedRoles,
          ownerId: ownerId || null,
          managerId: managerId || null,
          tags,
          metadata,
          status: 'pending',
          isActive: true,
        },
        { new: true }
      )
    : await AIKnowledgeDocument.create({
        sourceType,
        sourceCollection,
        sourceId,
        title: String(title || 'CRM Knowledge').slice(0, 240),
        content: trimmedContent.slice(0, 50000),
        contentHash,
        visibility,
        allowedRoles,
        ownerId: ownerId || null,
        managerId: managerId || null,
        tags,
        metadata,
        status: 'pending',
        createdBy: createdBy || null,
        isActive: true,
      });

  const pieces = chunkText(trimmedContent);
  let embedResult = { vectors: pieces.map(() => []), model: '', dimensions: 0, embedded: false };
  try {
    embedResult = await generateEmbeddings(pieces);
  } catch (err) {
    console.warn(`[AI Ingestion] Embedding skipped for "${doc.title}":`, err.message);
  }

  await AIKnowledgeChunk.deleteMany({ documentId: doc._id });

  const chunkDocs = pieces.map((piece, idx) => ({
    documentId: doc._id,
    chunkIndex: idx,
    sourceType,
    sourceCollection,
    sourceId: sourceId || String(doc._id),
    title: doc.title,
    text: piece,
    tokenEstimate: Math.ceil(piece.length / 4),
    embedding: embedResult.vectors[idx] || [],
    embeddingModel: embedResult.model || '',
    embeddingDimensions: embedResult.dimensions || 0,
    visibility,
    allowedRoles,
    ownerId: ownerId || null,
    managerId: managerId || null,
    metadata,
    isActive: true,
  }));

  if (chunkDocs.length > 0) await AIKnowledgeChunk.insertMany(chunkDocs);

  doc.chunkCount = chunkDocs.length;
  doc.status = 'indexed';
  doc.lastError = '';
  doc.lastIndexedAt = new Date();
  await doc.save();

  return { document: doc, skipped: false, chunkCount: chunkDocs.length, embedded: embedResult.embedded };
}

export async function deleteKnowledgeDocument(documentId) {
  const doc = await AIKnowledgeDocument.findById(documentId);
  if (!doc) return null;
  await AIKnowledgeChunk.deleteMany({ documentId: doc._id });
  await AIKnowledgeDocument.deleteOne({ _id: doc._id });
  return doc;
}

export async function ensureDefaultKnowledgeDocs({ forceReembed = false } = {}) {
  const results = [];
  for (const docDef of DEFAULT_CRM_KNOWLEDGE_DOCS) {
    const res = await upsertKnowledgeDocument({ ...docDef, sourceCollection: 'system_docs', forceReembed });
    if (res) results.push(res);
  }
  return results;
}

export async function syncLeadKnowledge(lead, { forceReembed = false } = {}) {
  if (!lead || lead.is_deleted) return null;
  const noteLines = Array.isArray(lead.notes)
    ? lead.notes.slice(-8).map((n) => `[${n.created_at || ''}] ${n.author || 'User'}: ${n.text}`)
    : [];
  if (!lead.description && noteLines.length === 0) return null;

  const content = [
    `Lead ${lead.lead_code}: ${lead.first_name} ${lead.last_name} (${lead.company_name}).`,
    `Status: ${lead.lead_status}, Priority: ${lead.priority}, Score: ${lead.lead_score} (${lead.score_tier}), Source: ${lead.lead_source}.`,
    lead.interested_service ? `Interested Service: ${lead.interested_service}.` : '',
    lead.description ? `Description: ${lead.description}` : '',
    noteLines.length > 0 ? `Notes:\n${noteLines.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return upsertKnowledgeDocument({
    sourceType: 'lead_context',
    sourceCollection: 'leads',
    sourceId: String(lead._id || lead.id),
    title: `Lead Context: ${lead.first_name} ${lead.last_name} — ${lead.company_name} (${lead.lead_code})`,
    content,
    visibility: 'owner_scoped',
    allowedRoles: ['Admin', 'Manager', 'Sales Executive'],
    ownerId: lead.assigned_to || lead.created_by || null,
    managerId: lead.assigned_manager || null,
    tags: ['lead', lead.lead_status, lead.score_tier].filter(Boolean),
    metadata: { leadCode: lead.lead_code, companyName: lead.company_name, status: lead.lead_status, route: '/app/leads', searchQuery: lead.lead_code },
    forceReembed,
  });
}

export async function syncDealKnowledge(deal, { forceReembed = false } = {}) {
  if (!deal || deal.is_deleted) return null;
  const noteLines = Array.isArray(deal.notes)
    ? deal.notes.slice(-8).map((n) => `[${n.created_at || ''}] ${n.author || 'User'}: ${n.text}`)
    : [];
  if (!deal.description && noteLines.length === 0) return null;

  const content = [
    `Deal ${deal.deal_code}: ${deal.deal_title} (${deal.company_name}).`,
    `Stage: ${deal.pipeline_stage}, Status: ${deal.deal_status}, Health: ${deal.health_status}, Value: ${deal.currency || 'INR'} ${deal.deal_value}.`,
    deal.product_service ? `Product/Service: ${deal.product_service}.` : '',
    deal.description ? `Description: ${deal.description}` : '',
    noteLines.length > 0 ? `Notes:\n${noteLines.join('\n')}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return upsertKnowledgeDocument({
    sourceType: 'deal_context',
    sourceCollection: 'deals',
    sourceId: String(deal._id || deal.id),
    title: `Deal Context: ${deal.deal_title} — ${deal.company_name} (${deal.deal_code})`,
    content,
    visibility: 'owner_scoped',
    allowedRoles: ['Admin', 'Manager', 'Sales Executive'],
    ownerId: deal.assigned_to || deal.created_by || null,
    managerId: deal.assigned_manager || null,
    tags: ['deal', deal.pipeline_stage, deal.deal_status].filter(Boolean),
    metadata: { dealCode: deal.deal_code, companyName: deal.company_name, stage: deal.pipeline_stage, route: '/app/deals', searchQuery: deal.deal_code },
    forceReembed,
  });
}

export async function syncActivityKnowledge(activity, { forceReembed = false } = {}) {
  if (!activity || (!activity.description && !activity.outcome)) return null;
  const content = [
    `Activity (${activity.activity_type}): ${activity.title}.`,
    `Status: ${activity.status}, Priority: ${activity.priority}, Due: ${activity.due_date || 'N/A'}.`,
    activity.description ? `Details: ${activity.description}` : '',
    activity.outcome ? `Outcome: ${activity.outcome}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return upsertKnowledgeDocument({
    sourceType: 'activity_context',
    sourceCollection: 'activities',
    sourceId: String(activity._id || activity.id),
    title: `Activity: ${activity.title}`,
    content,
    visibility: 'owner_scoped',
    allowedRoles: ['Admin', 'Manager', 'Sales Executive'],
    ownerId: activity.assigned_to || activity.created_by || null,
    managerId: null,
    tags: ['activity', activity.activity_type, activity.status].filter(Boolean),
    metadata: { activityType: activity.activity_type, status: activity.status, route: '/app/activities', searchQuery: activity.title },
    forceReembed,
  });
}

export async function syncEmailKnowledge(emailLog, { forceReembed = false } = {}) {
  if (!emailLog || !emailLog.subject) return null;
  const snippet = String(emailLog.body || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 600);
  const content = [
    `Email (${emailLog.direction || 'Outbound'}) regarding ${emailLog.contact_name || ''} at ${emailLog.company_name || ''}.`,
    `Subject: ${emailLog.subject}`,
    snippet ? `Summary: ${snippet}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  return upsertKnowledgeDocument({
    sourceType: 'email_context',
    sourceCollection: 'emaillogs',
    sourceId: String(emailLog._id || emailLog.id),
    title: `Email: ${emailLog.subject}`,
    content,
    visibility: 'owner_scoped',
    allowedRoles: ['Admin', 'Manager', 'Sales Executive'],
    ownerId: emailLog.sent_by || null,
    managerId: null,
    tags: ['email', emailLog.direction || 'Outbound'],
    metadata: { companyName: emailLog.company_name || '', route: '/app/leads', searchQuery: emailLog.company_name || emailLog.contact_name || '' },
    forceReembed,
  });
}

export async function reindexAllCrmKnowledge({ forceReembed = false } = {}) {
  const startedAt = Date.now();
  const stats = { systemDocs: 0, leads: 0, deals: 0, activities: 0, emails: 0, totalChunks: 0, embeddedCount: 0 };

  const sysRes = await ensureDefaultKnowledgeDocs({ forceReembed });
  stats.systemDocs = sysRes.length;

  const [leads, deals, activities, emails] = await Promise.all([
    Lead.find({ is_deleted: false }).limit(200).lean(),
    Deal.find({ is_deleted: false }).limit(200).lean(),
    Activity.find({}).sort({ created_at: -1 }).limit(150).lean(),
    EmailLog.find({}).sort({ sent_at: -1 }).limit(100).lean(),
  ]);

  for (const lead of leads) {
    const res = await syncLeadKnowledge(lead, { forceReembed });
    if (res) { stats.leads += 1; if (res.embedded) stats.embeddedCount += 1; }
  }
  for (const deal of deals) {
    const res = await syncDealKnowledge(deal, { forceReembed });
    if (res) { stats.deals += 1; if (res.embedded) stats.embeddedCount += 1; }
  }
  for (const act of activities) {
    const res = await syncActivityKnowledge(act, { forceReembed });
    if (res) { stats.activities += 1; if (res.embedded) stats.embeddedCount += 1; }
  }
  for (const mail of emails) {
    const res = await syncEmailKnowledge(mail, { forceReembed });
    if (res) { stats.emails += 1; if (res.embedded) stats.embeddedCount += 1; }
  }

  stats.totalChunks = await AIKnowledgeChunk.countDocuments({ isActive: true });
  stats.totalDocuments = await AIKnowledgeDocument.countDocuments({ isActive: true });
  stats.durationMs = Date.now() - startedAt;
  return stats;
}
