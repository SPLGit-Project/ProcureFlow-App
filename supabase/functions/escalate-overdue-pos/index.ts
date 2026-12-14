import { createClient } from "jsr:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const hour = 60 * 60 * 1000;
const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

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
    const failedClaimSites = new Set<string>();
    const checkedAt = now.toISOString();
    for (const { siteId, orders } of siteClaims) {
      for (const { id } of orders) {
        const { data: stage, error } = await supabaseAdmin.rpc("claim_po_escalation_stage_v1", {
          p_po_id: id,
          p_site_id: siteId,
          p_checked_at: checkedAt,
        });
        if (error) failedClaimSites.add(siteId);
        else if (stage === "INTERMEDIATE") intermediateCount++;
        else if (stage === "FINAL") escalatedCount++;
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
