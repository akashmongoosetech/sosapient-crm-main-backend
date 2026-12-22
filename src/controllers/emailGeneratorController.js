import {
  generateEmail,
  improveEmail,
  regenerateEmail,
  adjustTone,
  getEmailCategories,
  getTones,
  getCategoryInstructions,
  getGenerationHistory,
  getGenerationHistoryById,
  updateGenerationHistoryStatus,
  getGenerationAnalytics,
} from '../services/ai/intelligence/emailGeneratorService.js';
import { AppError } from '../utils/AppError.js';

export async function getCategories(req, res, next) {
  try {
    const categories = getEmailCategories();
    res.json({ categories });
  } catch (error) {
    next(error);
  }
}

export async function getTonesList(req, res, next) {
  try {
    const tones = getTones();
    res.json({ tones });
  } catch (error) {
    next(error);
  }
}

export async function getCategoryDetails(req, res, next) {
  try {
    const { categoryId } = req.params;
    const instructions = getCategoryInstructions(categoryId);
    const categories = getEmailCategories();
    const category = categories.find(c => c.id === categoryId);

    if (!category) {
      throw new AppError('Category not found', 404);
    }

    res.json({
      category: {
        ...category,
        instructions,
      },
    });
  } catch (error) {
    next(error);
  }
}

export async function generate(req, res, next) {
  try {
    const user = req.user;
    const {
      categoryId,
      tone,
      customContext,
      leadId,
      dealId,
      accountId,
      additionalInstructions,
    } = req.body;

    if (!categoryId) {
      throw new AppError('categoryId is required', 400);
    }

    const result = await generateEmail({
      user,
      categoryId,
      tone,
      customContext,
      leadId,
      dealId,
      accountId,
      additionalInstructions,
    });

    res.json(result);
  } catch (error) {
    next(error);
  }
}

export async function improve(req, res, next) {
  try {
    const user = req.user;
    const {
      currentSubject,
      currentBody,
      improvementInstruction,
      categoryId,
      tone,
      leadId,
      dealId,
      accountId,
    } = req.body;

    if (!currentSubject || !currentBody) {
      throw new AppError('currentSubject and currentBody are required', 400);
    }
    if (!improvementInstruction) {
      throw new AppError('improvementInstruction is required', 400);
    }
    if (!categoryId) {
      throw new AppError('categoryId is required', 400);
    }

    const result = await improveEmail({
      user,
      currentSubject,
      currentBody,
      improvementInstruction,
      categoryId,
      tone,
      leadId,
      dealId,
      accountId,
    });

    res.json(result);
  } catch (error) {
    next(error);
  }
}

export async function regenerate(req, res, next) {
  try {
    const user = req.user;
    const {
      categoryId,
      tone,
      customContext,
      leadId,
      dealId,
      accountId,
      previousSubject,
      previousBody,
      regenerationInstruction,
    } = req.body;

    if (!categoryId) {
      throw new AppError('categoryId is required', 400);
    }
    if (!previousSubject || !previousBody) {
      throw new AppError('previousSubject and previousBody are required', 400);
    }

    const result = await regenerateEmail({
      user,
      categoryId,
      tone,
      customContext,
      leadId,
      dealId,
      accountId,
      previousSubject,
      previousBody,
      regenerationInstruction,
    });

    res.json(result);
  } catch (error) {
    next(error);
  }
}

export async function adjustToneEndpoint(req, res, next) {
  try {
    const user = req.user;
    const {
      currentSubject,
      currentBody,
      newTone,
      categoryId,
      leadId,
      dealId,
      accountId,
    } = req.body;

    if (!currentSubject || !currentBody) {
      throw new AppError('currentSubject and currentBody are required', 400);
    }
    if (!newTone) {
      throw new AppError('newTone is required', 400);
    }
    if (!categoryId) {
      throw new AppError('categoryId is required', 400);
    }

    const result = await adjustTone({
      user,
      currentSubject,
      currentBody,
      newTone,
      categoryId,
      leadId,
      dealId,
      accountId,
    });

    res.json(result);
  } catch (error) {
    next(error);
  }
}

export async function getHistory(req, res, next) {
  try {
    const user = req.user;
    const { page = 1, limit = 20, categoryId, action, status } = req.query;

    const result = await getGenerationHistory({
      user,
      page: Number(page),
      limit: Math.min(Number(limit), 50),
      categoryId,
      action,
      status,
    });

    res.json(result);
  } catch (error) {
    next(error);
  }
}

export async function getHistoryById(req, res, next) {
  try {
    const user = req.user;
    const { historyId } = req.params;

    const history = await getGenerationHistoryById({ user, historyId });

    if (!history) {
      throw new AppError('History entry not found', 404);
    }

    res.json({ history });
  } catch (error) {
    next(error);
  }
}

export async function updateHistoryStatus(req, res, next) {
  try {
    const user = req.user;
    const { historyId } = req.params;
    const { status, sentTo, sendStatus } = req.body;

    if (!status) {
      throw new AppError('status is required', 400);
    }

    const updated = await updateGenerationHistoryStatus({
      user,
      historyId,
      status,
      sentTo,
      sendStatus,
    });

    if (!updated) {
      throw new AppError('History entry not found', 404);
    }

    res.json({ history: updated });
  } catch (error) {
    next(error);
  }
}

export async function getAnalytics(req, res, next) {
  try {
    const user = req.user;
    const { days = 30 } = req.query;

    const analytics = await getGenerationAnalytics({
      user,
      days: Number(days),
    });

    res.json({ analytics });
  } catch (error) {
    next(error);
  }
}

export async function searchCrmRecords(req, res, next) {
  try {
    const user = req.user;
    const { query, type, limit = 10 } = req.query;

    if (!query || String(query).trim().length < 2) {
      return res.json({ results: [] });
    }

    const searchQuery = String(query).trim();
    const searchLimit = Math.min(Number(limit), 20);
    const recordType = type || 'all';

    const results = {
      leads: [],
      deals: [],
      accounts: [],
    };

    const { Lead, Deal, Customer } = await import('../models/index.js');
    const { canAccessLeadRecord, canAccessScopedRecord } = await import('../middleware/auth.middleware.js');

    if (recordType === 'all' || recordType === 'lead') {
      const leads = await Lead.find({
        is_deleted: false,
        $or: [
          { first_name: { $regex: searchQuery, $options: 'i' } },
          { last_name: { $regex: searchQuery, $options: 'i' } },
          { company_name: { $regex: searchQuery, $options: 'i' } },
          { email: { $regex: searchQuery, $options: 'i' } },
          { lead_code: { $regex: searchQuery, $options: 'i' } },
        ],
      })
        .select('first_name last_name company_name email phone lead_code lead_status priority industry city')
        .limit(searchLimit)
        .lean();

      for (const lead of leads) {
        if (await canAccessLeadRecord(user, lead)) {
          results.leads.push({
            id: String(lead._id),
            type: 'lead',
            name: `${lead.first_name} ${lead.last_name}`.trim(),
            company_name: lead.company_name,
            email: lead.email,
            phone: lead.phone,
            code: lead.lead_code,
            status: lead.lead_status,
            priority: lead.priority,
            industry: lead.industry,
            city: lead.city,
            display: `${lead.first_name} ${lead.last_name} (${lead.company_name}) — ${lead.lead_code}`,
          });
        }
      }
    }

    if (recordType === 'all' || recordType === 'deal') {
      const deals = await Deal.find({
        is_deleted: false,
        $or: [
          { deal_title: { $regex: searchQuery, $options: 'i' } },
          { deal_code: { $regex: searchQuery, $options: 'i' } },
          { company_name: { $regex: searchQuery, $options: 'i' } },
          { contact_person: { $regex: searchQuery, $options: 'i' } },
        ],
      })
        .select('deal_title deal_code company_name contact_person deal_value pipeline_stage deal_status probability')
        .limit(searchLimit)
        .lean();

      for (const deal of deals) {
        if (await canAccessScopedRecord(user, deal)) {
          results.deals.push({
            id: String(deal._id),
            type: 'deal',
            name: deal.deal_title,
            company_name: deal.company_name,
            contact_person: deal.contact_person,
            code: deal.deal_code,
            value: deal.deal_value,
            stage: deal.pipeline_stage,
            status: deal.deal_status,
            probability: deal.probability,
            display: `${deal.deal_title} (${deal.deal_code}) — ${deal.company_name} — ${deal.pipeline_stage}`,
          });
        }
      }
    }

    if (recordType === 'all' || recordType === 'account') {
      const accounts = await Customer.find({
        is_deleted: false,
        $or: [
          { company_name: { $regex: searchQuery, $options: 'i' } },
          { customer_code: { $regex: searchQuery, $options: 'i' } },
          { primary_contact_name: { $regex: searchQuery, $options: 'i' } },
          { primary_email: { $regex: searchQuery, $options: 'i' } },
        ],
      })
        .select('company_name customer_code primary_contact_name primary_email phone industry account_tier account_status')
        .limit(searchLimit)
        .lean();

      for (const account of accounts) {
        if (await canAccessScopedRecord(user, account)) {
          results.accounts.push({
            id: String(account._id),
            type: 'account',
            name: account.company_name,
            company_name: account.company_name,
            contact_name: account.primary_contact_name,
            email: account.primary_email,
            code: account.customer_code,
            tier: account.account_tier,
            status: account.account_status,
            industry: account.industry,
            display: `${account.company_name} (${account.customer_code}) — ${account.account_tier} — ${account.account_status}`,
          });
        }
      }
    }

    res.json({ results });
  } catch (error) {
    next(error);
  }
}