import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const hour = 60 * 60 * 1000;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;
const defaultAppBaseUrl = "https://procureflow-app-spl.azurewebsites.net";
const defaultEscalationSenderEmail = "Procurement@splservices.com.au";
const procureflowLogoUrl = "https://procureflow-app-spl.azurewebsites.net/Procureflow_Logo.png";

type EscalationStage = "INTERMEDIATE" | "FINAL";

interface SavedNotificationTemplate {
  template_key: string;
  name?: string;
  channels?: {
    email?: { enabled?: boolean; subject?: string; html_body?: string; cta_label?: string };
    teams?: { enabled?: boolean; title?: string; subtitle?: string; cta_label?: string; color?: string };
    in_app?: { enabled?: boolean; title?: string; body?: string; severity?: string };
  };
}

function interpolateTemplate(
  text: string,
  variables: Record<string, string | number | undefined | null>,
): string {
  if (!text) return "";
  return text.replace(/\{\{(\w+)\}\}/g, (match, key) => {
    const val = variables[key];
    return val !== undefined && val !== null ? String(val) : match;
  });
}

function stripLeadingProcureFlow(title: string): string {
  return title.replace(/^procureflow\s*[:\-–—|]?\s*/i, "").trim() || title;
}

function buildBrandedEmailShell(params: {
  headerTitle: string;
  accentColor: string;
  bodyHtml: string;
  senderEmail: string;
}): string {
  const cleanHeaderTitle = stripLeadingProcureFlow(params.headerTitle);
  return `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:24px 12px;background-color:#f1f5f9;font-family:'Segoe UI',Arial,sans-serif;color:#1e293b;">
  <table role="presentation" style="max-width:620px;width:100%;margin:0 auto;border-collapse:collapse;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e2e8f0;box-shadow:0 4px 12px rgba(15,23,42,0.06);">
    <tr>
      <td style="border-top:4px solid ${params.accentColor};background:#ffffff;padding:18px 24px;border-bottom:1px solid #e2e8f0;">
        <table role="presentation" style="border-collapse:collapse;">
          <tr>
            <td style="vertical-align:middle;padding-right:14px;">
              <img src="${procureflowLogoUrl}" alt="ProcureFlow" style="height:28px;width:auto;max-width:165px;display:block;" />
            </td>
            <td style="vertical-align:middle;border-left:1px solid #cbd5e1;padding-left:14px;">
              <span style="font-size:16px;font-weight:800;color:#0f172a;letter-spacing:-0.01em;">${cleanHeaderTitle}</span>
            </td>
          </tr>
        </table>
      </td>
    </tr>
    <tr>
      <td style="padding:24px;color:#1e293b;font-size:14px;line-height:1.6;">
        ${params.bodyHtml}
      </td>
    </tr>
    <tr>
      <td style="background:#f8fafc;padding:14px 24px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;">
        Sent automatically via ${params.senderEmail} &bull; SPL ProcureFlow
      </td>
    </tr>
  </table>
</body>
</html>`.trim();
}

function buildEscalationTeamsCard(params: {
  stage: EscalationStage;
  poId: string;
  displayId: string;
  siteName: string;
  requesterName: string;
  totalAmount: number;
  primaryApproverName: string;
  recipientName: string;
  finalApproverName: string;
  template?: SavedNotificationTemplate | null;
}) {
  const isFinal = params.stage === "FINAL";
  const appBase = (Deno.env.get("PROCUREFLOW_APP_URL") || defaultAppBaseUrl).replace(/\/+$/, "");
  const actionUrl = `${appBase}/requests/${encodeURIComponent(params.poId)}`;
  const formattedTotal = `$${Number(params.totalAmount || 0).toLocaleString("en-AU", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} AUD`;
  const vars = {
    po_number: params.displayId,
    site_name: params.siteName,
    requester_name: params.requesterName || "Site Staff",
    total_amount: formattedTotal,
    primary_approver_name: params.primaryApproverName || "Site Approving Manager",
    recipient_name: params.recipientName,
    final_approver_name: params.finalApproverName,
    action_url: actionUrl,
  };
  const teamsTpl = params.template?.channels?.teams;
  const title = teamsTpl?.title
    ? interpolateTemplate(teamsTpl.title, vars)
    : isFinal
      ? `🚨 72h Final Escalation Approval Required: ${params.displayId}`
      : `⏱️ 48h Escalation Approval Required: ${params.displayId}`;
  const subtitle = teamsTpl?.subtitle
    ? interpolateTemplate(teamsTpl.subtitle, vars)
    : isFinal
      ? `${params.siteName} • 72h Final Executive Escalation • ProcureFlow Approvals`
      : `${params.siteName} • 48h Intermediate Escalation • ProcureFlow Approvals`;
  const ctaLabel = teamsTpl?.cta_label
    ? interpolateTemplate(teamsTpl.cta_label, vars)
    : "Review & Approve in ProcureFlow";
  const bodyText = isFinal
    ? `Purchase Order ${params.displayId} for ${params.siteName} (${formattedTotal}) has exceeded 72 hours without approval and has been escalated to ${params.recipientName} for final executive decision.`
    : `Purchase Order ${params.displayId} for ${params.siteName} (${formattedTotal}) has been awaiting ${params.primaryApproverName}'s approval for over 48 hours and has been escalated to ${params.recipientName} for intermediate approval (72h final escalation: ${params.finalApproverName}).`;

  return {
    title,
    card: {
      type: "message",
      attachments: [
        {
          contentType: "application/vnd.microsoft.card.adaptive",
          content: {
            $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
            type: "AdaptiveCard",
            version: "1.4",
            body: [
              {
                type: "TextBlock",
                text: title,
                weight: "Bolder",
                size: "Medium",
                color: isFinal ? "Attention" : "Warning",
                wrap: true,
              },
              {
                type: "TextBlock",
                text: subtitle,
                isSubtle: true,
                spacing: "None",
                size: "Small",
                wrap: true,
              },
              {
                type: "TextBlock",
                text: bodyText,
                wrap: true,
                spacing: "Medium",
              },
              {
                type: "FactSet",
                spacing: "Medium",
                facts: [
                  { title: "PO Reference", value: params.displayId },
                  { title: "Facility", value: params.siteName },
                  { title: "Requester", value: params.requesterName || "Site Staff" },
                  { title: "Total Value", value: formattedTotal },
                  { title: "Escalation Stage", value: isFinal ? "72h Final Escalation" : "48h Intermediate Escalation" },
                  { title: "Primary Approver", value: params.primaryApproverName || "Site Approving Manager" },
                  { title: "Assigned To", value: params.recipientName },
                ],
              },
            ],
            actions: [
              {
                type: "Action.OpenUrl",
                title: ctaLabel,
                url: actionUrl,
              },
            ],
          },
        },
      ],
    },
  };
}

async function dispatchEscalationTeamsNotification(params: {
  supabaseAdmin: ReturnType<typeof createClient>;
  supabaseUrl: string;
  serviceRoleKey: string;
  poId: string;
  siteId: string;
  stage: EscalationStage;
}): Promise<"DELIVERED" | "FAILED"> {
  const { supabaseAdmin, supabaseUrl, serviceRoleKey, poId, siteId, stage } = params;
  const markNotice = async (status: "DELIVERED" | "FAILED", errorMessage: string | null) => {
    try {
      await supabaseAdmin
        .from("po_escalation_stage_notices")
        .update({
          delivery_status: status,
          delivered_at: status === "DELIVERED" ? new Date().toISOString() : null,
          delivery_error: errorMessage,
        })
        .eq("po_id", poId)
        .eq("stage", stage)
        .eq("channel", "TEAMS");
    } catch {
      // Notice telemetry update must never fail the sweep after claim commit.
    }
  };

  try {
    const templateKey = stage === "FINAL" ? "PO_ESCALATED_72H_FINAL" : "PO_ESCALATED_48H_INTERMEDIATE";
    const [{ data: po }, { data: wf }, { data: tpl }] = await Promise.all([
      supabaseAdmin
        .from("po_requests")
        .select("display_id, total_amount, requester_name, assigned_approver_id, approval_escalation_assignee_name")
        .eq("id", poId)
        .maybeSingle(),
      supabaseAdmin
        .from("site_approval_workflows")
        .select("site_name, approval_manager_name, escalation_manager_name")
        .eq("site_id", siteId)
        .maybeSingle(),
      supabaseAdmin
        .from("notification_templates")
        .select("template_key, name, channels")
        .eq("template_key", templateKey)
        .maybeSingle(),
    ]);

    if ((tpl as SavedNotificationTemplate | null)?.channels?.teams?.enabled === false) {
      await markNotice("DELIVERED", null);
      return "DELIVERED";
    }

    if (!po?.assigned_approver_id) {
      await markNotice("FAILED", "Missing assigned escalation approver on PO");
      return "FAILED";
    }

    const { data: recipient } = await supabaseAdmin
      .from("users")
      .select("name, email")
      .eq("id", po.assigned_approver_id)
      .maybeSingle();

    if (!recipient?.email) {
      await markNotice("FAILED", "Escalation recipient email not found");
      return "FAILED";
    }

    const recipientName = recipient.name || po.approval_escalation_assignee_name || "Approving Manager";
    const displayId = po.display_id || poId;
    const siteName = wf?.site_name || "SPL Facility";
    const { title, card } = buildEscalationTeamsCard({
      stage,
      poId,
      displayId,
      siteName,
      requesterName: po.requester_name || "Site Staff",
      totalAmount: Number(po.total_amount || 0),
      primaryApproverName: wf?.approval_manager_name || "Site Approving Manager",
      recipientName,
      finalApproverName: wf?.escalation_manager_name || "Ebrahim Mokhtari",
      template: (tpl as SavedNotificationTemplate | null) || null,
    });

    const endpoint = `${supabaseUrl.replace(/\/+$/, "")}/functions/v1/send-teams-notification`;
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${serviceRoleKey}`,
      },
      body: JSON.stringify({
        siteId,
        poId,
        recipientEmail: recipient.email,
        recipientName,
        eventType: stage === "FINAL" ? "PO_ESCALATED_TO_COO" : "PO_ESCALATED_48H_INTERMEDIATE",
        title,
        card,
      }),
    });

    if (!resp.ok) {
      await markNotice("FAILED", `send-teams-notification HTTP ${resp.status}`);
      return "FAILED";
    }

    await markNotice("DELIVERED", null);
    return "DELIVERED";
  } catch (err: unknown) {
    await markNotice("FAILED", err instanceof Error ? err.message : "Teams dispatch exception");
    return "FAILED";
  }
}

function buildEscalationEmailHtml(params: {
  stage: EscalationStage;
  poId: string;
  displayId: string;
  siteName: string;
  requesterName: string;
  totalAmount: number;
  primaryApproverName: string;
  recipientName: string;
  finalApproverName: string;
  senderEmail: string;
  template?: SavedNotificationTemplate | null;
}) {
  const isFinal = params.stage === "FINAL";
  const appBase = (Deno.env.get("PROCUREFLOW_APP_URL") || defaultAppBaseUrl).replace(/\/+$/, "");
  const actionUrl = `${appBase}/requests/${encodeURIComponent(params.poId)}`;
  const formattedTotal = `$${Number(params.totalAmount || 0).toLocaleString("en-AU", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })} AUD`;
  const accentColor = isFinal ? "#dc2626" : "#d97706";
  const headerTitle = isFinal ? "Approval Escalation (72h Final)" : "Approval Escalation (48h)";
  const stageLabel = isFinal ? "72-Hour Final Executive Escalation" : "48-Hour Intermediate Escalation";
  const vars = {
    po_number: params.displayId,
    site_name: params.siteName,
    requester_name: params.requesterName || "Site Staff",
    total_amount: formattedTotal,
    primary_approver_name: params.primaryApproverName || "Site Approving Manager",
    recipient_name: params.recipientName,
    final_approver_name: params.finalApproverName,
    action_url: actionUrl,
  };
  const emailTpl = params.template?.channels?.email;
  const subject = emailTpl?.subject
    ? interpolateTemplate(emailTpl.subject, vars)
    : isFinal
      ? `72H FINAL ESCALATION: Purchase Order Approval Required — ${params.displayId} (${params.siteName})`
      : `48H ESCALATION: Purchase Order Approval Required — ${params.displayId} (${params.siteName})`;
  const defaultBody = `
    <p style="margin-top:0;">Dear ${params.recipientName},</p>
    <p>${
      isFinal
        ? `Purchase Order <strong>${params.displayId}</strong> for <strong>${params.siteName}</strong> (${formattedTotal}) has exceeded <strong>72 hours</strong> awaiting approval and has been escalated to you for final executive decision.`
        : `Purchase Order <strong>${params.displayId}</strong> for <strong>${params.siteName}</strong> (${formattedTotal}) has been awaiting <strong>${params.primaryApproverName}</strong>'s approval for over <strong>48 hours</strong> and has been escalated to you for intermediate approval (72h final escalation: ${params.finalApproverName}).`
    }</p>
    <table style="width:100%;border-collapse:collapse;margin:18px 0;background:#f8fafc;border-radius:8px;overflow:hidden;border:1px solid #e2e8f0;">
      <tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">PO Reference</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">${params.displayId}</td></tr>
      <tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">Facility</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">${params.siteName}</td></tr>
      <tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">Requester</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">${params.requesterName || "Site Staff"}</td></tr>
      <tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">Total Value</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">${formattedTotal}</td></tr>
      <tr><td style="padding:8px 12px;color:#64748b;border-bottom:1px solid #e2e8f0;">Primary Approver</td><td style="padding:8px 12px;font-weight:700;border-bottom:1px solid #e2e8f0;">${params.primaryApproverName || "Site Approving Manager"}</td></tr>
      <tr><td style="padding:8px 12px;color:#64748b;">Escalation Stage</td><td style="padding:8px 12px;font-weight:700;color:${accentColor};">${stageLabel}</td></tr>
    </table>
    <div style="margin:24px 0 8px;">
      <a href="${actionUrl}" style="display:inline-block;background:#0284c7;color:#ffffff;text-decoration:none;padding:12px 22px;border-radius:8px;font-weight:700;font-size:14px;">Review &amp; Approve in ProcureFlow</a>
    </div>`.trim();

  const bodyHtml = emailTpl?.html_body
    ? interpolateTemplate(emailTpl.html_body, vars)
    : defaultBody;
  const html = buildBrandedEmailShell({
    headerTitle: params.template?.name || headerTitle,
    accentColor,
    bodyHtml,
    senderEmail: params.senderEmail,
  });

  return { subject, html };
}

async function dispatchEscalationEmailNotification(params: {
  supabaseAdmin: ReturnType<typeof createClient>;
  supabaseUrl: string;
  serviceRoleKey: string;
  poId: string;
  siteId: string;
  stage: EscalationStage;
}): Promise<"DELIVERED" | "FAILED"> {
  const { supabaseAdmin, supabaseUrl, serviceRoleKey, poId, siteId, stage } = params;
  const markNotice = async (status: "DELIVERED" | "FAILED", errorMessage: string | null) => {
    try {
      await supabaseAdmin
        .from("po_escalation_stage_notices")
        .update({
          delivery_status: status,
          delivered_at: status === "DELIVERED" ? new Date().toISOString() : null,
          delivery_error: errorMessage,
        })
        .eq("po_id", poId)
        .eq("stage", stage)
        .eq("channel", "EMAIL");
    } catch {
      // Notice telemetry update must never fail the sweep after claim commit.
    }
  };

  try {
    const templateKey = stage === "FINAL" ? "PO_ESCALATED_72H_FINAL" : "PO_ESCALATED_48H_INTERMEDIATE";
    const [{ data: po }, { data: wf }, { data: tpl }] = await Promise.all([
      supabaseAdmin
        .from("po_requests")
        .select("display_id, total_amount, requester_name, assigned_approver_id, approval_escalation_assignee_name")
        .eq("id", poId)
        .maybeSingle(),
      supabaseAdmin
        .from("site_approval_workflows")
        .select("site_name, approval_manager_name, escalation_manager_name")
        .eq("site_id", siteId)
        .maybeSingle(),
      supabaseAdmin
        .from("notification_templates")
        .select("template_key, name, channels")
        .eq("template_key", templateKey)
        .maybeSingle(),
    ]);

    if ((tpl as SavedNotificationTemplate | null)?.channels?.email?.enabled === false) {
      await markNotice("DELIVERED", null);
      return "DELIVERED";
    }

    if (!po?.assigned_approver_id) {
      await markNotice("FAILED", "Missing assigned escalation approver on PO");
      return "FAILED";
    }

    const { data: recipient } = await supabaseAdmin
      .from("users")
      .select("name, email")
      .eq("id", po.assigned_approver_id)
      .maybeSingle();

    if (!recipient?.email) {
      await markNotice("FAILED", "Escalation recipient email not found");
      return "FAILED";
    }

    const recipientName = recipient.name || po.approval_escalation_assignee_name || "Approving Manager";
    const displayId = po.display_id || poId;
    const siteName = wf?.site_name || "SPL Facility";
    const senderEmail = Deno.env.get("SYSTEM_SENDER_EMAIL") || defaultEscalationSenderEmail;
    const { subject, html } = buildEscalationEmailHtml({
      stage,
      poId,
      displayId,
      siteName,
      requesterName: po.requester_name || "Site Staff",
      totalAmount: Number(po.total_amount || 0),
      primaryApproverName: wf?.approval_manager_name || "Site Approving Manager",
      recipientName,
      finalApproverName: wf?.escalation_manager_name || "Ebrahim Mokhtari",
      senderEmail,
      template: (tpl as SavedNotificationTemplate | null) || null,
    });

    const endpoint = `${supabaseUrl.replace(/\/+$/, "")}/functions/v1/send-notification-email`;
    const resp = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${serviceRoleKey}`,
      },
      body: JSON.stringify({
        to: recipient.email,
        from_email: senderEmail,
        subject,
        html,
      }),
    });

    if (!resp.ok) {
      await markNotice("FAILED", `send-notification-email HTTP ${resp.status}`);
      return "FAILED";
    }

    await markNotice("DELIVERED", null);
    return "DELIVERED";
  } catch (err: unknown) {
    await markNotice("FAILED", err instanceof Error ? err.message : "Email dispatch exception");
    return "FAILED";
  }
}

type SiteRead =
  | { siteId: string; status: "checked"; eligibleCount: number; missingPendingClockCount: number; heldOldEpochCount: number }
  | { siteId: string; status: "excluded" | "paused" | "read_failed" };

function bearer(authorization: string | null): string | null {
  const match = /^Bearer ([^\s]+)$/i.exec(authorization ?? "");
  return match && match[1].length <= 16_384 ? match[1] : null;
}

async function serviceBearerMatches(
  token: string | null,
  expected: string,
): Promise<boolean> {
  if (!token || !expected) return false;
  const sha = async (value: string) =>
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
    );
  const [left, right] = await Promise.all([sha(token), sha(expected)]);
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left[i] ^ right[i];
  return mismatch === 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const schedulerBearer = Deno.env.get("PROCUREFLOW_PO_ESCALATION_BEARER") ?? "";
    if (req.method !== "POST" || !await serviceBearerMatches(bearer(req.headers.get("Authorization")), schedulerBearer)) {
      return Response.json({ error: "NOT_AUTHORIZED" }, { status: 401, headers: corsHeaders });
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (!supabaseUrl || !serviceRoleKey || await serviceBearerMatches(schedulerBearer, serviceRoleKey)) {
      return Response.json({ success: false, error: "SWEEP_CONFIGURATION_INVALID" }, {
        headers: corsHeaders,
        status: 503,
      });
    }
    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    const { data: workflows, error: workflowError } = await supabaseAdmin
      .from("site_approval_workflows")
      .select("site_id, escalation_sla_hours")
      .eq("is_active", true)
      .eq("escalation_mode", "AUTO");
    if (workflowError || workflows === null) {
      return Response.json({ success: false, error: "WORKFLOW_READ_FAILED" }, {
        headers: corsHeaders,
        status: 503,
      });
    }

    const { data: routes, error: routeError } = await supabaseAdmin
      .from("po_escalation_stage_routes")
      .select("site_id, enabled, enabled_at");
    if (routeError || routes === null) {
      return Response.json({ success: false, error: "STAGED_ROUTE_READ_FAILED" }, {
        headers: corsHeaders,
        status: 503,
      });
    }

    const now = new Date();
    const workflowBySite = new Map(workflows.map((workflow) => [workflow.site_id, workflow]));
    const enabledAtBySite = new Map<string, string>();
    const pausedSites = new Set<string>();
    for (const route of routes) {
      if (route.enabled === false) {
        pausedSites.add(route.site_id);
        continue;
      }
      const fence = route.enabled_at;
      // Keep the original timestamp precision for equality and cutoff predicates.
      if (route.enabled !== true || typeof fence !== "string" ||
        !timestampPattern.test(fence) || !Number.isFinite(Date.parse(fence)) ||
        Date.parse(fence) > now.getTime()) {
        return Response.json({ success: false, error: "STAGED_ROUTE_CUTOVER_INVALID" }, {
          headers: corsHeaders,
          status: 503,
        });
      }
      const workflow = workflowBySite.get(route.site_id);
      if (!workflow) {
        return Response.json({ success: false, error: "STAGED_ROUTE_WITHOUT_ACTIVE_AUTO_WORKFLOW" }, {
          headers: corsHeaders,
          status: 503,
        });
      }
      if (workflow.escalation_sla_hours !== 72) {
        return Response.json({ success: false, error: "STAGED_ROUTE_REQUIRES_72_HOUR_FINAL_SLA" }, {
          headers: corsHeaders,
          status: 503,
        });
      }
      enabledAtBySite.set(route.site_id, fence);
    }

    const cutoff48 = new Date(now.valueOf() - 48 * hour).toISOString();
    const cutoff72 = new Date(now.valueOf() - 72 * hour).toISOString();
    const siteReads: SiteRead[] = [];
    const siteClaims: Array<{ siteId: string; orders: Array<{ id: string }> }> = [];

    // Complete every enabled site's coverage and candidate reads before taking any claim.
    for (const { site_id: siteId } of workflows) {
      const fence = enabledAtBySite.get(siteId);
      if (fence === undefined) {
        siteReads.push({ siteId, status: pausedSites.has(siteId) ? "paused" : "excluded" });
        continue;
      }

      const pending = (countOnly: boolean) => supabaseAdmin.from("po_requests")
        .select("id", countOnly ? { count: "exact", head: true } : undefined)
        .eq("site_id", siteId)
        .eq("status", "PENDING_APPROVAL")
        .is("escalated_at", null);
      const [missing, held, candidates] = await Promise.all([
        pending(true).is("approval_pending_since", null),
        pending(true)
          .not("approval_pending_since", "is", null)
          .or("approval_escalation_enabled_at.is.null,approval_escalation_enabled_at.neq." + fence +
            ",approval_pending_since.lt." + fence),
        pending(false)
          .eq("approval_escalation_enabled_at", fence)
          .gte("approval_pending_since", fence)
          .lt("approval_pending_since", cutoff48)
          .or("approval_escalation_stage.is.null,and(approval_escalation_stage.eq.INTERMEDIATE,approval_pending_since.lt." +
            cutoff72 + ")"),
      ]);

      if (missing.error || typeof missing.count !== "number" ||
        held.error || typeof held.count !== "number" || candidates.error || candidates.data === null) {
        siteReads.push({ siteId, status: "read_failed" });
        continue;
      }

      siteReads.push({
        siteId,
        status: "checked",
        eligibleCount: candidates.data.length,
        missingPendingClockCount: missing.count,
        heldOldEpochCount: held.count,
      });
      if (candidates.data.length > 0) siteClaims.push({ siteId, orders: candidates.data });
    }

    if (siteReads.some((site) => site.status === "read_failed")) {
      return Response.json({ success: false, error: "SITE_PO_READ_FAILED", siteReads }, {
        headers: corsHeaders,
        status: 503,
      });
    }

    let intermediateCount = 0;
    let escalatedCount = 0;
    let teamsDeliveredCount = 0;
    let teamsFailedCount = 0;
    let emailDeliveredCount = 0;
    let emailFailedCount = 0;
    const failedClaimSites = new Set<string>();
    const checkedAt = now.toISOString();
    for (const { siteId, orders } of siteClaims) {
      for (const { id } of orders) {
        const { data: stage, error } = await supabaseAdmin.rpc("claim_po_escalation_stage_v1", {
          p_po_id: id,
          p_site_id: siteId,
          p_checked_at: checkedAt,
        });
        if (error) {
          failedClaimSites.add(siteId);
        } else if (stage === "INTERMEDIATE" || stage === "FINAL") {
          if (stage === "INTERMEDIATE") intermediateCount++;
          else escalatedCount++;
          const [teamsResult, emailResult] = await Promise.all([
            dispatchEscalationTeamsNotification({
              supabaseAdmin,
              supabaseUrl,
              serviceRoleKey,
              poId: id,
              siteId,
              stage,
            }),
            dispatchEscalationEmailNotification({
              supabaseAdmin,
              supabaseUrl,
              serviceRoleKey,
              poId: id,
              siteId,
              stage,
            }),
          ]);
          if (teamsResult === "DELIVERED") teamsDeliveredCount++;
          else teamsFailedCount++;
          if (emailResult === "DELIVERED") emailDeliveredCount++;
          else emailFailedCount++;
        }
      }
    }

    let outcome = "SWEEP_COMPLETE";
    if (failedClaimSites.size > 0) outcome = "PO_CLAIM_FAILED";
    else if (workflows.length === 0) outcome = "NO_ACTIVE_AUTO_WORKFLOWS";
    else if (enabledAtBySite.size === 0) outcome = "NO_ENABLED_STAGED_ROUTES";
    else if (siteReads.some((site) => site.status === "checked" &&
      (site.missingPendingClockCount > 0 || site.heldOldEpochCount > 0))) {
      outcome = "PENDING_CLOCK_RECONCILIATION_REQUIRED";
    } else if (siteClaims.length === 0) outcome = "NO_ELIGIBLE_POS";

    return Response.json({
      success: failedClaimSites.size === 0,
      outcome,
      siteReads,
      failedClaimSiteCount: failedClaimSites.size,
      intermediateCount,
      escalatedCount,
      teamsDeliveredCount,
      teamsFailedCount,
      emailDeliveredCount,
      emailFailedCount,
      checkedAt,
    }, { headers: corsHeaders, status: failedClaimSites.size > 0 ? 503 : 200 });
  } catch (err: unknown) {
    console.error("[escalate-overdue-pos] Unexpected sweep failure", err instanceof Error ? err.name : "UnknownError");
    return Response.json({ success: false, error: "SWEEP_FAILED" }, {
      headers: corsHeaders,
      status: 500,
    });
  }
});
