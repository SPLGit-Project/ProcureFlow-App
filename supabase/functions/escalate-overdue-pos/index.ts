import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const APP_BASE_URL = "https://procureflow-app-spl.azurewebsites.net";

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
    const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
    if (req.method !== "POST" || !await serviceBearerMatches(bearer(req.headers.get("Authorization")), serviceRoleKey)) {
      return Response.json({ error: "NOT_AUTHORIZED" }, { status: 401, headers: corsHeaders });
    }
    const supabaseAdmin = createClient(supabaseUrl, serviceRoleKey);

    // 1. Load active AUTO escalation site workflows
    const { data: workflows, error: wfError } = await supabaseAdmin
      .from("site_approval_workflows")
      .select("*")
      .eq("is_active", true)
      .eq("escalation_mode", "AUTO");

    if (wfError || workflows === null) {
      console.error("[escalate-overdue-pos] Workflow read failed");
      return Response.json({ success: false, error: "WORKFLOW_READ_FAILED" }, {
        headers: corsHeaders,
        status: 503,
      });
    }

    const { data: stageRoutes, error: routeError } = await supabaseAdmin
      .from("po_escalation_stage_routes")
      .select("site_id, enabled");
    if (routeError || stageRoutes === null) {
      return Response.json({ success: false, error: "STAGED_ROUTE_READ_FAILED" }, {
        headers: corsHeaders,
        status: 503,
      });
    }
    const stagedRoutes = stageRoutes.filter((route) => route.enabled);
    const stagedSiteIds = new Set(stagedRoutes.map((route) => route.site_id));
    const pausedSiteIds = new Set(stageRoutes.filter((route) => !route.enabled).map((route) => route.site_id));
    const workflowBySite = new Map(workflows.map((workflow) => [workflow.site_id, workflow]));
    if (stagedRoutes.some((route) => !workflowBySite.has(route.site_id))) {
      return Response.json({ success: false, error: "STAGED_ROUTE_WITHOUT_ACTIVE_AUTO_WORKFLOW" }, {
        headers: corsHeaders,
        status: 503,
      });
    }

    if (stagedRoutes.some((route) => workflowBySite.get(route.site_id)?.escalation_sla_hours !== 72)) {
      return Response.json({ success: false, error: "STAGED_ROUTE_REQUIRES_72_HOUR_FINAL_SLA" }, {
        headers: corsHeaders,
        status: 503,
      });
    }

    const now = new Date();
    const escalatedIds: string[] = [];
    let intermediateCount = 0;
    const failedClaimSites = new Set<string>();
    const deliveryFailures: Array<{ displayId: string; channel: string; error: string }> = [];

    const siteReads: Array<
      | { siteId: string; status: "checked"; eligibleCount: number; missingPendingClockCount?: number }
      | { siteId: string; status: "paused" | "read_failed" }
    > = [];
    const sitesWithWork: Array<{
      workflow: (typeof workflows)[number];
      slaHours: number;
      cutoffIso: string;
      staged: boolean;
      orders: Array<{ id: string; display_id: string | null; total_amount: number | null }>;
    }> = [];

    // Complete every site read before claiming any order. A failed read leaves the sweep untouched.
    for (const wf of workflows) {
      if (pausedSiteIds.has(wf.site_id)) {
        siteReads.push({ siteId: wf.site_id, status: "paused" });
        continue;
      }

      const staged = stagedSiteIds.has(wf.site_id);
      const slaHours = staged ? 48 : Number(wf.escalation_sla_hours) || 72;
      const cutoffIso = new Date(now.getTime() - slaHours * 60 * 60 * 1000).toISOString();

      let missingPendingClockCount: number | undefined;
      if (staged) {
        const { count, error: clockReadError } = await supabaseAdmin
          .from("po_requests")
          .select("id", { count: "exact", head: true })
          .eq("site_id", wf.site_id)
          .eq("status", "PENDING_APPROVAL")
          .is("escalated_at", null)
          .is("approval_pending_since", null);
        if (clockReadError || typeof count !== "number") {
          siteReads.push({ siteId: wf.site_id, status: "read_failed" });
          continue;
        }
        missingPendingClockCount = count;
      }

      // Existing non-opted routes keep their configured legacy SLA.
      const candidateQuery = supabaseAdmin
        .from("po_requests")
        .select("id, display_id, site_id, total_amount, requester_id, created_at")
        .eq("site_id", wf.site_id)
        .eq("status", "PENDING_APPROVAL")
        .is("escalated_at", null)
        .lt(staged ? "approval_pending_since" : "created_at", cutoffIso);

      const finalCutoffIso = new Date(now.getTime() - 72 * 60 * 60 * 1000).toISOString();
      const { data: overduePOs, error: poErr } = await (staged
        ? candidateQuery.or(`approval_escalation_stage.is.null,and(approval_escalation_stage.eq.INTERMEDIATE,approval_pending_since.lt.${finalCutoffIso})`)
        : candidateQuery.is("approval_escalation_stage", null));

      if (poErr || overduePOs === null) {
        siteReads.push({ siteId: wf.site_id, status: "read_failed" });
        continue;
      }

      siteReads.push({
        siteId: wf.site_id,
        status: "checked",
        eligibleCount: overduePOs.length,
        ...(missingPendingClockCount === undefined ? {} : { missingPendingClockCount }),
      });
      if (overduePOs.length > 0) {
        sitesWithWork.push({ workflow: wf, slaHours, cutoffIso, staged, orders: overduePOs });
      }
    }

    const failedSiteIds = siteReads.filter((site) => site.status === "read_failed").map((site) => site.siteId);
    if (failedSiteIds.length > 0) {
      console.error("[escalate-overdue-pos] PO read failed for sites:", failedSiteIds);
      return Response.json({ success: false, error: "SITE_PO_READ_FAILED", siteReads }, {
        headers: corsHeaders,
        status: 503,
      });
    }

    for (const { workflow: wf, slaHours, cutoffIso, staged, orders: overduePOs } of sitesWithWork) {
      for (const po of overduePOs) {
        if (staged) {
          const { data: stage, error: stageError } = await supabaseAdmin.rpc("claim_po_escalation_stage_v1", {
            p_po_id: po.id,
            p_site_id: wf.site_id,
            p_checked_at: now.toISOString(),
          });
          if (stageError) failedClaimSites.add(wf.site_id);
          else if (stage === "INTERMEDIATE") intermediateCount++;
          else if (stage === "FINAL") escalatedIds.push(po.display_id || po.id);
          continue;
        }

        // 4. Atomically transition status to ESCALATED and assign to COO
        const { data: updated, error: updErr } = await supabaseAdmin
          .from("po_requests")
          .update({
            status: "ESCALATED",
            escalated_at: now.toISOString(),
            assigned_approver_id: wf.escalation_manager_id,
            updated_at: now.toISOString(),
          })
          .eq("id", po.id)
          .eq("site_id", wf.site_id)
          .eq("status", "PENDING_APPROVAL")
          .is("escalated_at", null)
          .is("approval_escalation_stage", null)
          .lt("created_at", cutoffIso)
          .select("id")
          .maybeSingle();

        if (updErr) failedClaimSites.add(wf.site_id);
        if (updErr || !updated) continue;

        const displayId = po.display_id || po.id;
        const escalationEmail = wf.escalation_manager_email || "ebrahim.mokhtari@splservices.com.au";
        const escalationName = wf.escalation_manager_name || "Ebrahim Mokhtari";
        const escalationId = wf.escalation_manager_id || "9e97d720-3bf0-4451-b739-9fd87d27686c";
        const approvalUrl = `${APP_BASE_URL}/requests/${po.id}`;
        const amountStr = `$${Number(po.total_amount || 0).toLocaleString("en-AU", {
          minimumFractionDigits: 2,
        })} AUD`;
        const nowIso = now.toISOString();

        // 5a. In-App Notification for COO only (schema-compliant: is_read, category, severity)
        const inAppTitle = `Escalated PO Approval Required: ${displayId}`;
        const inAppMsg = `${displayId} (${wf.site_name}, ${amountStr}) exceeded the ${slaHours}h SLA and is now in your exclusive COO queue.`;
        const { error: inAppErr } = await supabaseAdmin.from("user_notifications").insert({
          user_id: escalationId,
          title: inAppTitle,
          message: inAppMsg,
          category: "APPROVAL",
          severity: "WARNING",
          is_read: false,
          action_url: `/requests/${po.id}`,
          created_at: nowIso,
        });

        await supabaseAdmin.from("site_workflow_notification_outbox").insert({
          idempotency_key: `esc_${po.id}_IN_APP_${escalationId}`,
          po_id: po.id,
          display_id: displayId,
          site_id: wf.site_id,
          recipient_id: escalationId,
          recipient_name: escalationName,
          recipient_email: escalationEmail,
          channel: "IN_APP",
          status: inAppErr ? "FAILED" : "DELIVERED",
          title: inAppTitle,
          body: inAppMsg,
          retry_count: 0,
          max_retries: 3,
          last_error: inAppErr ? inAppErr.message : null,
          created_at: nowIso,
          delivered_at: inAppErr ? null : nowIso,
        });
        if (inAppErr) deliveryFailures.push({ displayId, channel: "IN_APP", error: inAppErr.message });

        // 5b. Email Notification via send-notification-email
        const emailSubject = `ESCALATED (${slaHours}h SLA): PO Approval Required — ${displayId} (${wf.site_name})`;
        const { error: emailErr } = await supabaseAdmin.functions.invoke("send-notification-email", {
          body: {
            to: escalationEmail,
            subject: emailSubject,
            html: `
              <p>Dear ${escalationName},</p>
              <p>Purchase requisition <strong>${displayId}</strong> for <strong>${wf.site_name}</strong> (${amountStr}) did not receive a site manager decision within ${slaHours} hours and has been escalated exclusively to you for COO approval.</p>
              <p><a href="${approvalUrl}">Review & Approve in ProcureFlow</a></p>
            `,
          },
        });

        await supabaseAdmin.from("site_workflow_notification_outbox").insert({
          idempotency_key: `esc_${po.id}_EMAIL_${escalationId}`,
          po_id: po.id,
          display_id: displayId,
          site_id: wf.site_id,
          recipient_id: escalationId,
          recipient_name: escalationName,
          recipient_email: escalationEmail,
          channel: "EMAIL",
          status: emailErr ? "FAILED" : "DELIVERED",
          title: emailSubject,
          body: inAppMsg,
          retry_count: 0,
          max_retries: 3,
          last_error: emailErr ? emailErr.message : null,
          created_at: nowIso,
          delivered_at: emailErr ? null : nowIso,
        });
        if (emailErr) deliveryFailures.push({ displayId, channel: "EMAIL", error: emailErr.message });

        // 5c. Teams 1:1 Notification (Custom ProcureFlow Approval Bot priority -> Power Automate fallback)
        let teamsStatus: "DELIVERED" | "FAILED" = "FAILED";
        let teamsError: string | null = null;
        let teamsHttpStatus: number | null = null;
        let teamsMode = "CUSTOM_BOT";

        const card = {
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
                    type: "Container",
                    style: "emphasis",
                    items: [
                      {
                        type: "ColumnSet",
                        columns: [
                          {
                            type: "Column",
                            width: "auto",
                            verticalContentAlignment: "Center",
                            items: [
                              {
                                type: "Image",
                                url: `${APP_BASE_URL}/Procureflow_Icon.png`,
                                size: "Small",
                                width: "36px",
                                height: "36px",
                                altText: "ProcureFlow Approval Bot",
                              },
                            ],
                          },
                          {
                            type: "Column",
                            width: "stretch",
                            items: [
                              {
                                type: "TextBlock",
                                text: "ProcureFlow Approval Bot",
                                weight: "Bolder",
                                size: "Small",
                                color: "Attention",
                                spacing: "None",
                                wrap: true,
                              },
                              {
                                type: "TextBlock",
                                text: `🚨 Escalated PO Approval Required: ${displayId}`,
                                weight: "Bolder",
                                size: "Medium",
                                color: "Attention",
                                spacing: "None",
                                wrap: true,
                              },
                              {
                                type: "TextBlock",
                                text: `${wf.site_name} • COO Exclusive Escalation (${slaHours}h SLA)`,
                                isSubtle: true,
                                size: "Small",
                                spacing: "None",
                                wrap: true,
                              },
                            ],
                          },
                        ],
                      },
                    ],
                  },
                  {
                    type: "TextBlock",
                    text: `Assigned Escalation Authority: <at>${escalationName}</at>`,
                    weight: "Bolder",
                    size: "Small",
                    wrap: true,
                  },
                  {
                    type: "FactSet",
                    facts: [
                      { title: "Requisition ID", value: displayId },
                      { title: "Facility", value: wf.site_name },
                      { title: "Total Value", value: amountStr },
                      { title: "SLA Breached", value: `${slaHours} hours` },
                    ],
                  },
                ],
                actions: [
                  {
                    type: "Action.OpenUrl",
                    title: "Approve in ProcureFlow",
                    url: approvalUrl,
                  },
                ],
                msteams: {
                  entities: [
                    {
                      type: "mention",
                      text: `<at>${escalationName}</at>`,
                      mentioned: {
                        id: escalationEmail,
                        name: escalationName,
                      },
                    },
                  ],
                },
              },
            },
          ],
        };

        try {
          const { data: teamsData, error: teamsErr } = await supabaseAdmin.functions.invoke(
            "send-teams-notification",
            {
              body: {
                poId: po.id,
                recipientEmail: escalationEmail,
                recipientName: escalationName,
                siteId: wf.site_id,
                eventType: "PO_ESCALATED_TO_COO",
                title: inAppTitle,
                card,
              },
            }
          );
          teamsHttpStatus = teamsData?.status || null;
          teamsMode = teamsData?.mode || "UNVERIFIED";
          if (!teamsErr && teamsData?.success) {
            teamsStatus = "DELIVERED";
          } else {
            teamsError = teamsErr?.message || teamsData?.error || "Teams dispatch failed";
          }
        } catch (fetchErr: unknown) {
          teamsError = fetchErr instanceof Error ? fetchErr.message : "Teams invoke exception";
        }

        await supabaseAdmin.from("site_workflow_notification_outbox").insert({
          idempotency_key: `esc_${po.id}_TEAMS_${escalationId}`,
          po_id: po.id,
          display_id: displayId,
          site_id: wf.site_id,
          recipient_id: escalationId,
          recipient_name: escalationName,
          recipient_email: escalationEmail,
          channel: "TEAMS",
          status: teamsStatus,
          title: inAppTitle,
          body: inAppMsg,
          retry_count: 0,
          max_retries: 3,
          last_error: teamsError,
          created_at: nowIso,
          delivered_at: teamsStatus === "DELIVERED" ? nowIso : null,
        });

        await supabaseAdmin.from("notification_delivery_logs").insert({
          event_type: "PO_ESCALATED_TO_COO",
          channel: "TEAMS",
          recipient: escalationEmail,
          status: teamsStatus,
          title: inAppTitle,
          payload: {
            mode: teamsMode,
            siteId: wf.site_id,
            displayId,
            httpStatus: teamsHttpStatus,
          },
          error_message: teamsError,
        });

        if (teamsError) deliveryFailures.push({ displayId, channel: "TEAMS", error: teamsError });
        escalatedIds.push(displayId);
      }
    }

    let outcome = "SWEEP_COMPLETE";
    if (failedClaimSites.size > 0) outcome = "PO_CLAIM_FAILED";
    else if (workflows.length === 0) outcome = "NO_ACTIVE_AUTO_WORKFLOWS";
    else if (siteReads.some((site) => site.status === "checked" && (site.missingPendingClockCount ?? 0) > 0)) {
      outcome = "PENDING_CLOCK_RECONCILIATION_REQUIRED";
    } else if (sitesWithWork.length === 0) outcome = "NO_ELIGIBLE_POS";

    return new Response(
      JSON.stringify({
        success: failedClaimSites.size === 0,
        outcome,
        siteReads,
        failedClaimSiteIds: Array.from(failedClaimSites),
        intermediateCount,
        escalatedCount: escalatedIds.length,
        escalatedIds,
        deliveryFailuresCount: deliveryFailures.length,
        checkedAt: now.toISOString(),
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: failedClaimSites.size > 0 ? 503 : 200 }
    );
  } catch (err: unknown) {
    console.error("[escalate-overdue-pos] Unexpected sweep failure", err instanceof Error ? err.name : "UnknownError");
    return new Response(JSON.stringify({ success: false, error: "SWEEP_FAILED" }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }
});
