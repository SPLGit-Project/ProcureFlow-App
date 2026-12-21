import { getGraphToken, pgrstService, requireSessionOrService, sendJson } from './_helpers.mjs';
import { dispatchTeamsNotification, sendGraphEmail } from './interactive.mjs';

export async function handleSyncDirectory(req, res, session, config) {
  if (!requireSessionOrService(req, res, session, config)) return;
  try {
    const token = await getGraphToken(config);
    const resp = await fetch(
      'https://graph.microsoft.com/v1.0/users?$filter=accountEnabled eq true&$select=id,displayName,mail,userPrincipalName,jobTitle,department,officeLocation&$top=999',
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) throw new Error(`Graph directory fetch failed (${resp.status})`);
    const { value: users = [] } = await resp.json();
    const updates = users.map((u) => {
      const email = u.mail || u.userPrincipalName;
      const displayName = u.displayName || 'Unknown';
      return {
        entra_oid: u.id,
        display_name: displayName,
        email,
        upn: u.userPrincipalName,
        job_title: u.jobTitle || null,
        department: u.department || u.officeLocation || null,
        search_text: `${displayName.toLowerCase()} ${String(email).toLowerCase()} ${(u.jobTitle || '').toLowerCase()}`,
        updated_at: new Date().toISOString(),
      };
    });
    if (updates.length > 0) {
      await pgrstService(config, 'directory_users?on_conflict=entra_oid', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates',
        body: updates,
      });
    }
    return sendJson(res, 200, { success: true, count: updates.length });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
}

export async function handleActivateFuturePrices(req, res, session, config) {
  if (!requireSessionOrService(req, res, session, config)) return;
  try {
    const today = new Date().toISOString().split('T')[0];
    const futurePrices = await pgrstService(
      config,
      `item_sell_prices?select=*&status=eq.APPROVED_FUTURE&effective_from=lte.${encodeURIComponent(today)}`
    );
    let activated = 0;
    const errors = [];
    for (const fp of futurePrices || []) {
      try {
        const filters = [
          `item_id=eq.${encodeURIComponent(fp.item_id)}`,
          `price_type=eq.${encodeURIComponent(fp.price_type)}`,
          `sale_uom=eq.${encodeURIComponent(fp.sale_uom)}`,
          'status=eq.ACTIVE',
          fp.customer_id == null ? 'customer_id=is.null' : `customer_id=eq.${encodeURIComponent(fp.customer_id)}`,
          fp.customer_group_id == null ? 'customer_group_id=is.null' : `customer_group_id=eq.${encodeURIComponent(fp.customer_group_id)}`,
          fp.contract_id == null ? 'contract_id=is.null' : `contract_id=eq.${encodeURIComponent(fp.contract_id)}`,
        ].join('&');
        const current = await pgrstService(config, `item_sell_prices?select=id&${filters}`);
        const prevDate = new Date(new Date(fp.effective_from).getTime() - 86400000).toISOString().split('T')[0];
        for (const cur of current || []) {
          await pgrstService(config, `item_sell_prices?id=eq.${encodeURIComponent(cur.id)}`, {
            method: 'PATCH',
            body: { status: 'SUPERSEDED', effective_to: prevDate, superseded_by: fp.id },
          });
        }
        await pgrstService(config, `item_sell_prices?id=eq.${encodeURIComponent(fp.id)}`, {
          method: 'PATCH',
          body: { status: 'ACTIVE' },
        });
        activated += 1;
      } catch (e) {
        errors.push(`Price ${fp.id}: ${e.message}`);
      }
    }
    return sendJson(res, 200, { activated, errors, run_date: today });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
}

export async function handleNotifySlaBreach(req, res, session, config) {
  if (!requireSessionOrService(req, res, session, config)) return;
  try {
    const nowIso = new Date().toISOString();
    const breaches = await pgrstService(
      config,
      `item_approval_instances?select=id,rule_name,request_id,approver_type,approver_role,approver_user_id,sla_deadline,item_requests(request_number)&status=eq.PENDING&sla_notified_at=is.null&or=(sla_breached.eq.true,sla_deadline.lt.${encodeURIComponent(nowIso)})`
    );
    if (!breaches?.length) return sendJson(res, 200, { message: 'No breaches found', processed: 0 });

    const notifications = [];
    const ids = [];
    for (const b of breaches) {
      let targets = [];
      if (b.approver_type === 'USER' && b.approver_user_id) {
        targets = [b.approver_user_id];
      } else if (b.approver_type === 'ROLE' && b.approver_role) {
        const users = await pgrstService(
          config,
          `users?select=id&role_id=eq.${encodeURIComponent(b.approver_role)}&status=eq.APPROVED`
        );
        targets = (users || []).map((u) => u.id);
      }
      const reqNum = b.item_requests?.request_number || b.request_id;
      for (const uid of targets) {
        notifications.push({
          user_id: uid,
          title: 'SLA Breach Warning',
          message: `Approval for request ${reqNum} (${b.rule_name}) has exceeded its SLA deadline.`,
          type: 'SLA_BREACH',
          related_request_id: b.request_id,
          link: `/requests/${b.request_id}`,
          is_read: false,
        });
      }
      ids.push(b.id);
    }

    if (notifications.length > 0) {
      await pgrstService(config, 'user_notifications', { method: 'POST', body: notifications });
    }
    if (ids.length > 0) {
      await pgrstService(config, `item_approval_instances?id=in.(${ids.map(encodeURIComponent).join(',')})`, {
        method: 'PATCH',
        body: { sla_notified_at: nowIso },
      });
    }
    return sendJson(res, 200, { success: true, processed: breaches.length, notifications_sent: notifications.length });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
}

function interpolateTemplate(text, vars) {
  if (!text) return '';
  return String(text).replace(/\{\{(\w+)\}\}/g, (m, k) => (vars[k] !== undefined && vars[k] !== null ? String(vars[k]) : m));
}

function buildBrandedEscalationEmail({ headerTitle, accentColor, bodyHtml, senderEmail, publicOrigin }) {
  const cleanTitle = String(headerTitle || 'Approval Escalation').replace(/^procureflow\s*[:\-–—|]?\s*/i, '').trim();
  const logoUrl = `${String(publicOrigin || 'https://procureflow-app-spl.azurewebsites.net').replace(/\/+$/, '')}/Procureflow_Logo.png`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head><body style="margin:0;padding:24px 12px;background:#f1f5f9;font-family:'Segoe UI',Arial,sans-serif;color:#1e293b;"><table role="presentation" style="max-width:620px;width:100%;margin:0 auto;border-collapse:collapse;background:#fff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;"><tr><td style="border-top:4px solid ${accentColor};background:#fff;padding:18px 24px;border-bottom:1px solid #e2e8f0;"><table role="presentation" style="border-collapse:collapse;"><tr><td style="vertical-align:middle;padding-right:14px;"><img src="${logoUrl}" alt="ProcureFlow" style="height:28px;width:auto;max-width:165px;display:block;" /></td><td style="vertical-align:middle;border-left:1px solid #cbd5e1;padding-left:14px;"><span style="font-size:16px;font-weight:800;color:#0f172a;">${cleanTitle}</span></td></tr></table></td></tr><tr><td style="padding:24px;color:#1e293b;font-size:14px;line-height:1.6;">${bodyHtml}</td></tr><tr><td style="background:#f8fafc;padding:14px 24px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;">Sent automatically via ${senderEmail} &bull; SPL ProcureFlow</td></tr></table></body></html>`;
}

export async function handleEscalateOverduePos(req, res, session, config) {
  if (!requireSessionOrService(req, res, session, config)) return;
  try {
    const [workflows, routes] = await Promise.all([
      pgrstService(config, 'site_approval_workflows?select=site_id,site_name,approval_manager_name,escalation_manager_name,escalation_sla_hours&is_active=eq.true&escalation_mode=eq.AUTO'),
      pgrstService(config, 'po_escalation_stage_routes?select=site_id,enabled,enabled_at'),
    ]);

    const now = new Date();
    const checkedAt = now.toISOString();
    const cutoff48 = new Date(now.getTime() - 48 * 3600000).toISOString();
    const cutoff72 = new Date(now.getTime() - 72 * 3600000).toISOString();
    const workflowBySite = new Map((workflows || []).map((w) => [w.site_id, w]));
    const enabledAtBySite = new Map();
    for (const r of routes || []) {
      if (r.enabled === true && typeof r.enabled_at === 'string' && workflowBySite.has(r.site_id)) {
        enabledAtBySite.set(r.site_id, r.enabled_at);
      }
    }

    let intermediateCount = 0;
    let escalatedCount = 0;
    let teamsDeliveredCount = 0;
    let teamsFailedCount = 0;
    let emailDeliveredCount = 0;
    let emailFailedCount = 0;
    const failedClaimSites = new Set();
    const senderEmail = process.env.SYSTEM_SENDER_EMAIL || 'Procurement@splservices.com.au';

    for (const [siteId, fence] of enabledAtBySite.entries()) {
      const wf = workflowBySite.get(siteId);
      if (!wf || wf.escalation_sla_hours !== 72) continue;

      const candidates = await pgrstService(
        config,
        `po_requests?select=id&site_id=eq.${encodeURIComponent(siteId)}&status=eq.PENDING_APPROVAL&escalated_at=is.null&approval_escalation_enabled_at=eq.${encodeURIComponent(fence)}&approval_pending_since=gte.${encodeURIComponent(fence)}&approval_pending_since=lt.${encodeURIComponent(cutoff48)}&or=(approval_escalation_stage.is.null,and(approval_escalation_stage.eq.INTERMEDIATE,approval_pending_since.lt.${encodeURIComponent(cutoff72)}))`
      );

      for (const { id: poId } of candidates || []) {
        let stage = null;
        try {
          stage = await pgrstService(config, 'rpc/claim_po_escalation_stage_v1', {
            method: 'POST',
            body: { p_po_id: poId, p_site_id: siteId, p_checked_at: checkedAt },
          });
        } catch {
          failedClaimSites.add(siteId);
          continue;
        }
        if (stage !== 'INTERMEDIATE' && stage !== 'FINAL') continue;
        if (stage === 'INTERMEDIATE') intermediateCount++;
        else escalatedCount++;

        const isFinal = stage === 'FINAL';
        const templateKey = isFinal ? 'PO_ESCALATED_72H_FINAL' : 'PO_ESCALATED_48H_INTERMEDIATE';
        const [poRows, tplRows] = await Promise.all([
          pgrstService(config, `po_requests?select=display_id,total_amount,requester_name,assigned_approver_id,approval_escalation_assignee_name&id=eq.${encodeURIComponent(poId)}&limit=1`),
          pgrstService(config, `notification_templates?select=template_key,name,channels&template_key=eq.${encodeURIComponent(templateKey)}&limit=1`).catch(() => []),
        ]);
        const po = poRows?.[0];
        const tpl = tplRows?.[0] || null;
        const recipientRows = po?.assigned_approver_id
          ? await pgrstService(config, `users?select=name,email&id=eq.${encodeURIComponent(po.assigned_approver_id)}&limit=1`)
          : [];
        const recipient = recipientRows?.[0];
        if (!recipient?.email) continue;

        const displayId = po.display_id || poId;
        const recipientName = recipient.name || po.approval_escalation_assignee_name || 'Approving Manager';
        const amountStr = `$${Number(po.total_amount || 0).toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} AUD`;
        const actionUrl = `${config.publicOrigin}/requests/${encodeURIComponent(poId)}`;
        const vars = {
          po_number: displayId,
          site_name: wf.site_name || 'SPL Facility',
          requester_name: po.requester_name || 'Site Staff',
          total_amount: amountStr,
          primary_approver_name: wf.approval_manager_name || 'Site Approving Manager',
          recipient_name: recipientName,
          final_approver_name: wf.escalation_manager_name || 'Ebrahim Mokhtari',
          action_url: actionUrl,
        };

        const markNotice = async (channel, status, errorMsg = null) => {
          await pgrstService(
            config,
            `po_escalation_stage_notices?po_id=eq.${encodeURIComponent(poId)}&stage=eq.${encodeURIComponent(stage)}&channel=eq.${encodeURIComponent(channel)}`,
            {
              method: 'PATCH',
              body: {
                delivery_status: status,
                delivered_at: status === 'DELIVERED' ? new Date().toISOString() : null,
                delivery_error: errorMsg,
              },
            }
          ).catch(() => {});
        };

        // Teams Approval Bot dispatch
        if (tpl?.channels?.teams?.enabled !== false) {
          const teamsTitle = tpl?.channels?.teams?.title
            ? interpolateTemplate(tpl.channels.teams.title, vars)
            : isFinal
              ? `72h Final Escalation Approval Required: ${displayId}`
              : `48h Escalation Approval Required: ${displayId}`;
          const teamsSubtitle = tpl?.channels?.teams?.subtitle
            ? interpolateTemplate(tpl.channels.teams.subtitle, vars)
            : `${vars.site_name} • ${isFinal ? '72h Final Executive Escalation' : '48h Intermediate Escalation'} • ProcureFlow Approvals`;
          const ctaLabel = tpl?.channels?.teams?.cta_label
            ? interpolateTemplate(tpl.channels.teams.cta_label, vars)
            : 'Review & Approve in ProcureFlow';
          try {
            const tRes = await dispatchTeamsNotification(config, {
              recipientEmail: recipient.email,
              recipientName,
              siteId,
              eventType: isFinal ? 'PO_ESCALATED_TO_COO' : 'PO_ESCALATED_48H_INTERMEDIATE',
              title: teamsTitle,
              card: {
                type: 'message',
                attachments: [{
                  contentType: 'application/vnd.microsoft.card.adaptive',
                  content: {
                    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
                    type: 'AdaptiveCard',
                    version: '1.4',
                    body: [
                      { type: 'TextBlock', text: teamsTitle, weight: 'Bolder', size: 'Medium', color: isFinal ? 'Attention' : 'Warning', wrap: true },
                      { type: 'TextBlock', text: teamsSubtitle, isSubtle: true, spacing: 'None', size: 'Small', wrap: true },
                      { type: 'FactSet', facts: [{ title: 'PO Reference', value: displayId }, { title: 'Facility', value: vars.site_name }, { title: 'Total Value', value: amountStr }, { title: 'Assigned To', value: recipientName }] },
                    ],
                    actions: [{ type: 'Action.OpenUrl', title: ctaLabel, url: actionUrl }],
                  },
                }],
              },
            });
            if (tRes?.success) {
              teamsDeliveredCount++;
              await markNotice('TEAMS', 'DELIVERED');
            } else {
              teamsFailedCount++;
              await markNotice('TEAMS', 'FAILED', tRes?.error || 'Teams dispatch failed');
            }
          } catch (e) {
            teamsFailedCount++;
            await markNotice('TEAMS', 'FAILED', e.message);
          }
        }

        // Email dispatch via Procurement@splservices.com.au
        if (tpl?.channels?.email?.enabled !== false) {
          const subject = tpl?.channels?.email?.subject
            ? interpolateTemplate(tpl.channels.email.subject, vars)
            : `${isFinal ? '72H FINAL ESCALATION' : '48H ESCALATION'}: Purchase Order Approval Required — ${displayId} (${vars.site_name})`;
          const rawBody = tpl?.channels?.email?.html_body
            ? interpolateTemplate(tpl.channels.email.html_body, vars)
            : `<p>Dear ${recipientName},</p><p>Purchase Order <strong>${displayId}</strong> for <strong>${vars.site_name}</strong> (${amountStr}) requires your ${isFinal ? '72-hour final executive' : '48-hour intermediate'} approval decision.</p><p><a href="${actionUrl}">Review &amp; Approve in ProcureFlow</a></p>`;
          const html = buildBrandedEscalationEmail({
            headerTitle: tpl?.name || (isFinal ? 'Approval Escalation (72h Final)' : 'Approval Escalation (48h)'),
            accentColor: isFinal ? '#dc2626' : '#d97706',
            bodyHtml: rawBody,
            senderEmail,
            publicOrigin: config.publicOrigin,
          });
          try {
            await sendGraphEmail(config, { to: recipient.email, from_email: senderEmail, subject, html });
            emailDeliveredCount++;
            await markNotice('EMAIL', 'DELIVERED');
          } catch (e) {
            emailFailedCount++;
            await markNotice('EMAIL', 'FAILED', e.message);
          }
        }
      }
    }

    return sendJson(res, failedClaimSites.size > 0 ? 503 : 200, {
      success: failedClaimSites.size === 0,
      checkedSites: enabledAtBySite.size,
      intermediateCount,
      escalatedCount,
      teamsDeliveredCount,
      teamsFailedCount,
      emailDeliveredCount,
      emailFailedCount,
      failedClaimSiteCount: failedClaimSites.size,
      checkedAt,
    });
  } catch (err) {
    return sendJson(res, 500, { success: false, error: err.message });
  }
}

export async function handleIngestSupplierEmail(req, res, session, config) {
  if (!requireSessionOrService(req, res, session, config)) return;
  try {
    const cfgs = await pgrstService(config, 'app_config?select=value&key=eq.inbound_email_config&limit=1');
    const mailbox = cfgs?.[0]?.value?.email || process.env.INGEST_MAILBOX || '';
    if (!mailbox) return sendJson(res, 400, { error: 'No inbound mailbox configured (inbound_email_config or INGEST_MAILBOX)' });
    const token = await getGraphToken(config);
    const resp = await fetch(
      `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(mailbox)}/messages?$filter=hasAttachments eq true and isRead eq false&$select=id,subject,receivedDateTime,from,isRead&$top=25`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    if (!resp.ok) throw new Error(`Graph mailbox poll failed (${resp.status})`);
    const { value: messages = [] } = await resp.json();
    return sendJson(res, 200, { success: true, mailbox, unreadWithAttachments: messages.length, checkedAt: new Date().toISOString() });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
}

export async function handleSyncShortSupply(req, res, session, config) {
  if (!requireSessionOrService(req, res, session, config)) return;
  // Fail-closed until DB01 spl_selfhost DATA-01 (UNIFIED_STAR) is remediated
  return sendJson(res, 503, {
    status: 'deferred_pending_data01',
    message: 'Short Supply / STAR sync is fail-closed on self-host pending DB01 DATA-01 remediation.',
  });
}
