import { env } from '../config/env.js';
import { deliverOutboundEmail } from '../config/mailer.js';
import { getTeamUserIds } from '../middleware/auth.middleware.js';
import { Deal, EmailLog, SalesTarget, User } from '../models/index.js';
import { createNotification } from './audit.service.js';
import { escapeHtml } from './emailTemplate.service.js';
import { formatINR } from '../utils/currency.js';

const DEFAULT_THRESHOLDS = [25, 50, 75, 100];

function extractYm(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    const m = input.trim().match(/^(\d{4})-(\d{2})/);
    if (m) {
      const year = Number(m[1]);
      const monthIdx = Number(m[2]) - 1;
      if (monthIdx >= 0 && monthIdx <= 11) return { year, monthIdx };
    }
  }
  const dt = new Date(input);
  if (Number.isNaN(dt.getTime())) return null;
  return { year: dt.getFullYear(), monthIdx: dt.getMonth() };
}

function formatMonthChip(ym) {
  if (!ym) return '';
  const dt = new Date(ym.year, ym.monthIdx, 1);
  return `${dt.toLocaleString('en-US', { month: 'short' })} '${String(ym.year).slice(-2)}`;
}

export function buildMilestoneCelebrationEmailTemplate({
  target,
  pct,
  achievedAmount,
  targetAmount,
  attainmentPct,
  reachedMonthLabel,
  triggeredByName = 'Sosapient CRM',
}) {
  const brandName = String(env.company?.name || 'Sosapient CRM').trim();
  const dashboardUrl = `${String(env.company?.frontendUrl || 'http://localhost:3000').replace(/\/$/, '')}`;
  const thresholdAmount = Math.round((targetAmount * pct) / 100);
  const milestoneHeading =
    pct >= 100
      ? `100% Goal Achieved — ${target.title}`
      : `${pct}% Milestone Reached — ${target.title}`;

  const subject = `Milestone Reached: ${pct}% of ${target.title} (${target.period_label})`;
  const text = [
    milestoneHeading,
    '',
    `Great news! The ${target.scope} sales goal "${target.title}" (${target.period_label}) has crossed the ${pct}% milestone.`,
    '',
    `Revenue Closed Won: ${formatINR(achievedAmount)}`,
    `Milestone Threshold (${pct}%): ${formatINR(thresholdAmount)}`,
    `Full Quota Target: ${formatINR(targetAmount)}`,
    `Current Attainment: ${attainmentPct}%`,
    reachedMonthLabel ? `Milestone Month: ${reachedMonthLabel}` : '',
    triggeredByName ? `Triggered By: ${triggeredByName}` : '',
    '',
    `Open Dashboard: ${dashboardUrl}`,
  ]
    .filter(Boolean)
    .join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F4F6FA;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#172033;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#F4F6FA;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="580" cellspacing="0" cellpadding="0" border="0" style="max-width:580px;width:100%;background-color:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;overflow:hidden;">
          <tr>
            <td style="background-color:${pct >= 100 ? '#059669' : '#635BDB'};padding:22px 26px;color:#FFFFFF;">
              <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;opacity:0.9;">${escapeHtml(brandName)} · Sales Milestone Celebration</div>
              <h1 style="margin:6px 0 0 0;font-size:20px;line-height:1.3;font-weight:700;color:#FFFFFF;">${escapeHtml(milestoneHeading)}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:24px 26px;">
              <p style="margin:0 0 16px 0;font-size:14px;line-height:1.6;color:#334155;">
                Your team just crossed the <strong>${pct}%</strong> revenue milestone for <strong>${escapeHtml(target.title)}</strong> (${escapeHtml(target.scope)} · ${escapeHtml(target.period_label)}).
              </p>
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="border-collapse:collapse;border-top:1px solid #E2E8F0;border-bottom:1px solid #E2E8F0;margin-bottom:20px;">
                <tr>
                  <td style="padding:10px 0;font-size:13px;color:#64748B;">Closed Won Revenue</td>
                  <td style="padding:10px 0;font-size:14px;font-weight:700;color:#059669;text-align:right;">${escapeHtml(formatINR(achievedAmount))}</td>
                </tr>
                <tr>
                  <td style="padding:10px 0;font-size:13px;color:#64748B;border-top:1px solid #F1F5F9;">Milestone Threshold (${pct}%)</td>
                  <td style="padding:10px 0;font-size:13px;font-weight:600;color:#0F172A;text-align:right;border-top:1px solid #F1F5F9;">${escapeHtml(formatINR(thresholdAmount))}</td>
                </tr>
                <tr>
                  <td style="padding:10px 0;font-size:13px;color:#64748B;border-top:1px solid #F1F5F9;">Full Quota Target</td>
                  <td style="padding:10px 0;font-size:13px;font-weight:600;color:#0F172A;text-align:right;border-top:1px solid #F1F5F9;">${escapeHtml(formatINR(targetAmount))}</td>
                </tr>
                <tr>
                  <td style="padding:10px 0;font-size:13px;color:#64748B;border-top:1px solid #F1F5F9;">Attainment</td>
                  <td style="padding:10px 0;font-size:13px;font-weight:700;color:#635BDB;text-align:right;border-top:1px solid #F1F5F9;">${escapeHtml(String(attainmentPct))}%${reachedMonthLabel ? ` (${escapeHtml(reachedMonthLabel)})` : ''}</td>
                </tr>
              </table>
              <a href="${escapeHtml(dashboardUrl)}" style="display:inline-block;padding:10px 18px;background-color:#635BDB;color:#FFFFFF;text-decoration:none;border-radius:8px;font-size:13px;font-weight:600;">View Dashboard Progress</a>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

  return { subject, text, html };
}

function normalizeThresholds(raw) {
  const arr = Array.isArray(raw) && raw.length > 0 ? raw : DEFAULT_THRESHOLDS;
  return Array.from(
    new Set(
      arr
        .map((n) => Number(n))
        .filter((n) => Number.isFinite(n) && n > 0 && n <= 200)
    )
  ).sort((a, b) => a - b);
}

/**
 * Evaluates all active (or specified) sales targets against Closed Won deals and
 * atomically dispatches celebratory in-app notifications + optional email alerts
 * whenever a milestone percentage is reached for the first time.
 */
export async function evaluateAndDispatchTargetMilestones({
  targetIds = null,
  actor = null,
  triggerSource = 'deal_won',
} = {}) {
  try {
    const targetFilter =
      Array.isArray(targetIds) && targetIds.length > 0 ? { _id: { $in: targetIds } } : {};
    const targets = await SalesTarget.find(targetFilter).lean();
    if (!targets || targets.length === 0) {
      return { evaluatedTargets: 0, dispatchedCount: 0, dispatches: [] };
    }

    const [wonDeals, activeUsers] = await Promise.all([
      Deal.find({ is_deleted: false, deal_status: 'Won' })
        .select('deal_value assigned_to assigned_manager closed_at updated_at created_at')
        .lean(),
      User.find({ status: 'active' })
        .select('_id first_name last_name email role manager_id')
        .lean(),
    ]);

    const userById = new Map(activeUsers.map((u) => [String(u._id), u]));
    const admins = activeUsers.filter((u) => u.role === 'Admin');
    const managers = activeUsers.filter((u) => u.role === 'Manager');
    const teamIdsCache = new Map();

    const getMgrTeamIds = async (mgrId) => {
      if (!mgrId) return [];
      const key = String(mgrId);
      if (!teamIdsCache.has(key)) {
        teamIdsCache.set(key, await getTeamUserIds(key));
      }
      return teamIdsCache.get(key);
    };

    const actorId = actor?._id || actor?.id || null;
    const actorName = actor
      ? `${actor.first_name || ''} ${actor.last_name || ''}`.trim() || actor.email || 'CRM User'
      : 'Sosapient CRM';

    const dispatches = [];

    for (const t of targets) {
      if (t.milestone_alerts_enabled === false) continue;
      const targetAmount = Math.max(0, Number(t.target_amount || 0));
      if (targetAmount <= 0) continue;

      const startMs = new Date(`${t.start_date}T00:00:00Z`).getTime();
      const endMs = new Date(`${t.end_date}T23:59:59Z`).getTime();
      if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;

      const ownerUserId = t.assigned_user_id ? String(t.assigned_user_id) : '';
      const ownerManagerId = t.assigned_manager_id ? String(t.assigned_manager_id) : '';
      const mgrTeamIds = ownerManagerId ? await getMgrTeamIds(ownerManagerId) : [];

      const matchingDeals = wonDeals
        .filter((d) => {
          const ts = new Date(d.closed_at || d.updated_at || d.created_at).getTime();
          if (ts < startMs || ts > endMs) return false;
          if (t.scope === 'Company') return true;
          if (t.scope === 'Team') {
            if (!ownerManagerId) return true;
            return (
              String(d.assigned_manager || '') === ownerManagerId ||
              mgrTeamIds.includes(String(d.assigned_to || ''))
            );
          }
          if (t.scope === 'Individual') {
            return ownerUserId ? String(d.assigned_to || '') === ownerUserId : false;
          }
          return true;
        })
        .sort(
          (a, b) =>
            new Date(a.closed_at || a.updated_at || a.created_at).getTime() -
            new Date(b.closed_at || b.updated_at || b.created_at).getTime()
        );

      const achievedAmount = matchingDeals.reduce(
        (sum, d) => sum + Math.max(0, Number(d.deal_value || 0)),
        0
      );
      const attainmentPct = Number(((achievedAmount / targetAmount) * 100).toFixed(1));
      if (attainmentPct <= 0) continue;

      const thresholds = normalizeThresholds(t.milestone_thresholds);
      const alreadyDispatched = new Set(
        (t.milestone_dispatches || []).map((item) => Number(item.pct))
      );

      const newlyReached = thresholds.filter(
        (pct) => attainmentPct >= pct && !alreadyDispatched.has(pct)
      );
      if (newlyReached.length === 0) continue;

      // Determine exact chronological month where each newly reached threshold was crossed
      const crossingMonthByPct = new Map();
      let runningWon = 0;
      for (const d of matchingDeals) {
        runningWon += Math.max(0, Number(d.deal_value || 0));
        const runningPct = (runningWon / targetAmount) * 100;
        const ym = extractYm(d.closed_at || d.updated_at || d.created_at);
        const label = formatMonthChip(ym);
        for (const pct of newlyReached) {
          if (runningPct >= pct && !crossingMonthByPct.has(pct)) {
            crossingMonthByPct.set(pct, label);
          }
        }
      }

      // Resolve recipient users by target scope
      const recipientUsersMap = new Map();
      for (const adm of admins) recipientUsersMap.set(String(adm._id), adm);

      if (t.scope === 'Company') {
        for (const mgr of managers) recipientUsersMap.set(String(mgr._id), mgr);
        if (actorId && userById.has(String(actorId))) {
          recipientUsersMap.set(String(actorId), userById.get(String(actorId)));
        }
      } else if (t.scope === 'Team') {
        if (ownerManagerId && userById.has(ownerManagerId)) {
          recipientUsersMap.set(ownerManagerId, userById.get(ownerManagerId));
        }
        for (const repId of mgrTeamIds) {
          if (userById.has(String(repId))) {
            recipientUsersMap.set(String(repId), userById.get(String(repId)));
          }
        }
      } else if (t.scope === 'Individual') {
        if (ownerUserId && userById.has(ownerUserId)) {
          const rep = userById.get(ownerUserId);
          recipientUsersMap.set(ownerUserId, rep);
          if (rep.manager_id && userById.has(String(rep.manager_id))) {
            recipientUsersMap.set(String(rep.manager_id), userById.get(String(rep.manager_id)));
          }
        }
        if (ownerManagerId && userById.has(ownerManagerId)) {
          recipientUsersMap.set(ownerManagerId, userById.get(ownerManagerId));
        }
      }

      const recipientUsers = Array.from(recipientUsersMap.values());
      const extraEmails = Array.isArray(t.additional_alert_emails)
        ? t.additional_alert_emails
            .map((e) => String(e || '').trim().toLowerCase())
            .filter(Boolean)
        : [];
      const uniqueEmails = Array.from(
        new Set([
          ...recipientUsers.map((u) => String(u.email || '').trim().toLowerCase()).filter(Boolean),
          ...extraEmails,
        ])
      );

      for (const pct of newlyReached) {
        const reachedMonthLabel = crossingMonthByPct.get(pct) || formatMonthChip(extractYm(new Date()));
        const thresholdAmount = Math.round((targetAmount * pct) / 100);

        // Atomic claim to ensure zero duplicate celebration dispatches under concurrency
        const claimRes = await SalesTarget.updateOne(
          {
            _id: t._id,
            'milestone_dispatches.pct': { $ne: pct },
          },
          {
            $push: {
              milestone_dispatches: {
                pct,
                achieved_amount: achievedAmount,
                target_amount: targetAmount,
                reached_at: new Date(),
                reached_month_label: reachedMonthLabel,
                notifications_sent: 0,
                emails_sent: 0,
                email_status: t.milestone_email_alerts_enabled === false ? 'disabled' : 'logged',
                recipient_emails: t.milestone_email_alerts_enabled === false ? [] : uniqueEmails,
                triggered_by_name: actorName,
              },
            },
          }
        );

        if (!claimRes.modifiedCount) {
          continue;
        }

        const celebrationTitle =
          pct >= 100
            ? `Goal Achieved: ${t.title} reached 100%!`
            : `Milestone Celebration: ${pct}% of ${t.title} reached!`;
        const celebrationMessage = `${t.scope} quota (${t.period_label}) hit ${formatINR(achievedAmount)} (${attainmentPct}% of ${formatINR(targetAmount)}) in ${reachedMonthLabel || 'current period'}.`;

        let notificationsSent = 0;
        for (const recipient of recipientUsers) {
          const createdNotif = await createNotification({
            userId: recipient._id,
            recipientRole: recipient.role,
            actorId,
            actorName,
            eventType: 'TARGET_MILESTONE_REACHED',
            priority: 'high',
            title: celebrationTitle,
            message: celebrationMessage,
            type: 'success',
            entityType: 'sales_target',
            entityId: String(t._id),
            metadata: {
              celebratory: true,
              targetId: String(t._id),
              targetTitle: t.title,
              scope: t.scope,
              period: t.period,
              periodLabel: t.period_label,
              pct,
              thresholdAmount,
              achievedAmount,
              targetAmount,
              attainmentPct,
              reachedMonthLabel,
              triggerSource,
            },
            dedupeKey: `target_milestone:${String(t._id)}:${pct}:${String(recipient._id)}`,
          });
          if (createdNotif) notificationsSent += 1;
        }

        let emailsSent = 0;
        let emailStatus = t.milestone_email_alerts_enabled === false ? 'disabled' : 'logged';
        const auditSenderId = actorId || recipientUsers[0]?._id || t.created_by;

        if (t.milestone_email_alerts_enabled !== false && uniqueEmails.length > 0) {
          const rendered = buildMilestoneCelebrationEmailTemplate({
            target: t,
            pct,
            achievedAmount,
            targetAmount,
            attainmentPct,
            reachedMonthLabel,
            triggeredByName: actorName,
          });

          let deliveredCount = 0;
          let failedCount = 0;

          for (const emailAddr of uniqueEmails) {
            const delivery = await deliverOutboundEmail({
              to: emailAddr,
              subject: rendered.subject,
              text: rendered.text,
              html: rendered.html,
              maxAttempts: 2,
              retryDelayMs: 100,
            });
            if (delivery.delivered) {
              deliveredCount += 1;
            } else if (delivery.mode === 'brevo_fallback') {
              failedCount += 1;
            }

            if (auditSenderId) {
              await EmailLog.create({
                email_type: 'system',
                user_id: actorId || null,
                contact_name: `${t.title} (${pct}% Milestone)`,
                company_name: env.company?.name || 'Sosapient CRM',
                recipient_email: emailAddr,
                subject: rendered.subject,
                body: rendered.text,
                direction: 'Outbound',
                status: delivery.delivered
                  ? 'Sent'
                  : delivery.mode === 'logged_only'
                    ? 'Logged'
                    : 'Failed',
                message_id: delivery.messageId || '',
                error_message: delivery.delivered ? '' : String(delivery.error || '').slice(0, 400),
                sent_by: auditSenderId,
                sent_at: new Date(),
              }).catch(() => {});
            }
          }

          emailsSent = deliveredCount > 0 ? deliveredCount : uniqueEmails.length;
          emailStatus =
            deliveredCount > 0 ? 'sent' : failedCount > 0 ? 'failed' : 'logged';
        }

        await SalesTarget.updateOne(
          { _id: t._id, 'milestone_dispatches.pct': pct },
          {
            $set: {
              'milestone_dispatches.$.notifications_sent': notificationsSent,
              'milestone_dispatches.$.emails_sent': emailsSent,
              'milestone_dispatches.$.email_status': emailStatus,
            },
          }
        );

        dispatches.push({
          targetId: String(t._id),
          targetTitle: t.title,
          pct,
          achievedAmount,
          targetAmount,
          attainmentPct,
          reachedMonthLabel,
          notificationsSent,
          emailsSent,
          emailStatus,
          recipientEmails: t.milestone_email_alerts_enabled === false ? [] : uniqueEmails,
        });
      }
    }

    return {
      evaluatedTargets: targets.length,
      dispatchedCount: dispatches.length,
      dispatches,
    };
  } catch (err) {
    console.error('[Target Milestone Alert Error]', err.message);
    return { evaluatedTargets: 0, dispatchedCount: 0, dispatches: [] };
  }
}
