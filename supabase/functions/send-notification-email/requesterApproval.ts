import type { SupabaseClient } from "jsr:@supabase/supabase-js@2";

const PO_ID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_APPROVAL_AGE_MS = 15 * 60 * 1000;

export const isRequesterPlaceholder = (address: unknown) =>
  typeof address === "string" && address.trim().toLowerCase() === "requester@splservices.com.au";

type ApprovalEmailClaim =
  | { outcome: "denied"; reason: string; status: number }
  | { outcome: "held"; reason: string }
  | { outcome: "duplicate" }
  | { outcome: "claimed"; id: string; address: string; subject: string; html: string };

const denied = (reason: string, status = 403): ApprovalEmailClaim => ({ outcome: "denied", reason, status });

const normalizedEmail = (value?: string | null) => value?.trim().toLowerCase() ?? "";

const escapeHtml = (value: string) => value
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;");

function isRecent(value: string | null, now: number) {
  const time = Date.parse(value ?? "");
  return time >= now - MAX_APPROVAL_AGE_MS && time <= now + 60_000;
}

export async function claimRequesterApprovalEmail(
  db: SupabaseClient,
  authorization: string | null,
  poId: unknown,
  now = Date.now(),
): Promise<ApprovalEmailClaim> {
  const token = authorization?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) return denied("AUTHENTICATION_REQUIRED", 401);
  if (typeof poId !== "string" || !PO_ID_PATTERN.test(poId)) return denied("INVALID_PO_ID", 400);

  const { data: auth, error: authError } = await db.auth.getUser(token);
  if (authError || !auth.user) return denied("AUTHENTICATION_REQUIRED", 401);

  const [{ data: actor, error: actorError }, { data: po, error: poError }] = await Promise.all([
    db.from("users").select("id, name, email").eq("auth_user_id", auth.user.id).eq("status", "APPROVED").maybeSingle(),
    db.from("po_requests")
      .select("id, display_id, site_id, requester_id, assigned_approver_id, approval_escalation_stage, status, approved_at")
      .eq("id", poId).maybeSingle(),
  ]);
  if (actorError || poError) return denied("APPROVAL_LOOKUP_FAILED", 503);
  if (!actor || !po || !po.site_id || po.requester_id === actor.id || po.approval_escalation_stage ||
    !["APPROVED_PENDING_CONCUR_REQUEST", "APPROVED_PENDING_CONCUR"].includes(po.status)) {
    return denied("APPROVAL_DISPATCH_NOT_AUTHORIZED");
  }

  const [{ data: workflow, error: workflowError }, { data: decision, error: decisionError }] = await Promise.all([
    db.from("site_approval_workflows").select("site_name, approval_manager_id, approval_manager_email")
      .eq("site_id", po.site_id).eq("is_active", true).maybeSingle(),
    db.from("po_approvals").select("approver_id, date").eq("po_request_id", po.id)
      .eq("action", "APPROVED").order("date", { ascending: false }).limit(1).maybeSingle(),
  ]);
  if (workflowError || decisionError) return denied("APPROVAL_LOOKUP_FAILED", 503);
  const actorEmail = normalizedEmail(actor.email);
  const isAssignedApprover = workflow && (
    po.assigned_approver_id === actor.id ||
    workflow.approval_manager_id === actor.id ||
    (actorEmail && normalizedEmail(workflow.approval_manager_email) === actorEmail)
  );
  // The normal approval screen stores a date-only event. Use the PO's
  // separate approved_at timestamp to distinguish a new decision from history.
  if (!isAssignedApprover || decision?.approver_id !== actor.id ||
    !isRecent(po.approved_at, now)) {
    return denied("APPROVAL_DISPATCH_NOT_AUTHORIZED");
  }

  const displayId = (po.display_id || po.id).replace(/[\r\n]+/g, " ");
  const subject = `PO Approved: ${displayId} — Proceed to Concur PR`;
  const html = `<p>Purchase requisition <strong>${escapeHtml(displayId)}</strong> for ` +
    `<strong>${escapeHtml(workflow.site_name || "your facility")}</strong> was approved by ` +
    `<strong>${escapeHtml(actor.name || "your site manager")}</strong>.</p>` +
    `<p>The 48-hour supplier stock reservation is active. Please raise the Concur Purchase Request ` +
    `and record its number in <a href="https://procureflow-app-spl.azurewebsites.net/requests/${poId}">ProcureFlow</a>.</p>`;

  // Older clients recorded their attempts after dispatch. Those notices require
  // separate reconciliation, even if the stored address or status was wrong.
  const { data: priorAttempts, error: priorError } = await db.from("site_workflow_notification_outbox")
    .select("id").eq("po_id", po.id).eq("channel", "EMAIL").like("title", "PO Approved:%Proceed to Concur PR").limit(1);
  if (priorError) return denied("APPROVAL_OUTBOX_UNAVAILABLE", 503);
  if (priorAttempts?.length) return { outcome: "duplicate" };

  const { data: requester, error: requesterError } = po.requester_id
    ? await db.from("users").select("id, name, email, auth_user_id, status").eq("id", po.requester_id).maybeSingle()
    : { data: null, error: null };
  let address = "";
  let reason = "REQUESTER_PROFILE_UNVERIFIED";
  if (requesterError) {
    reason = "REQUESTER_LOOKUP_FAILED";
  } else if (requester?.auth_user_id && requester.status === "APPROVED") {
    const email = normalizedEmail(requester.email);
    if (!email || isRequesterPlaceholder(email) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      reason = "REQUESTER_EMAIL_INVALID";
    } else {
      const { data: linked, error: linkedError } = await db.auth.admin.getUserById(requester.auth_user_id);
      if (linkedError) reason = "REQUESTER_LOOKUP_FAILED";
      else if (linked.user?.email_confirmed_at && normalizedEmail(linked.user.email) === email) address = email;
    }
  }

  // Claim the exact PO before invoking Graph. The unique key is stable across tabs,
  // retries and time buckets. Ambiguous sends are reconciled without resubmission.
  const { data: claim, error: claimError } = await db.from("site_workflow_notification_outbox").insert({
    idempotency_key: `requester_approval_email_v1:${po.id}`,
    po_id: po.id,
    display_id: po.display_id,
    site_id: po.site_id,
    recipient_id: po.requester_id ?? "",
    recipient_name: requester?.name ?? "Requester",
    // The legacy outbox can be read by authenticated users. Keep the verified
    // email address in this request and pass it directly to Graph.
    recipient_email: "",
    channel: "EMAIL",
    status: address ? "QUEUED" : "FAILED",
    title: subject,
    body: `Approval notice for ${po.display_id || po.id}`,
    html_payload: html,
    max_retries: 0,
    last_error: address ? null : reason,
  }).select("id").single();
  if (claimError?.code === "23505") return { outcome: "duplicate" };
  if (claimError || !claim) return denied("APPROVAL_OUTBOX_UNAVAILABLE", 503);

  return address ? { outcome: "claimed", id: claim.id, address, subject, html } : { outcome: "held", reason };
}
