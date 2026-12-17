import { createClient } from "jsr:@supabase/supabase-js@2";
import { claimRequesterApprovalEmail } from "./requesterApproval.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

const VERSION = "1.2.1";
const SENDER = "Procurement@splservices.com.au";
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status,
  headers: { ...corsHeaders, "Content-Type": "application/json" },
});

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
  if (req.method === "GET") return json({ status: "online", function: "send-notification-email", version: VERSION });
  if (req.method !== "POST") return json({ error: "METHOD_NOT_ALLOWED" }, 405);

  const authorization = req.headers.get("Authorization");
  if (!authorization?.match(/^Bearer (\S+)$/i)) return json({ error: "AUTHENTICATION_REQUIRED" }, 401);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ error: "INVALID_REQUEST" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "INVALID_REQUEST" }, 400);
  // General-purpose callers supply their own envelope. Hold them until a
  // specific server-authorized event can derive recipients, sender and content.
  if (!("requester_approval_po_id" in body)) return json({ error: "LEGACY_MAIL_HELD" }, 403);

  let settleApproval: ((accepted: boolean) => Promise<void>) | undefined;
  try {
    const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const claim = await claimRequesterApprovalEmail(db, authorization, body.requester_approval_po_id);
    if (claim.outcome === "denied") return json({ error: claim.reason }, claim.status);
    if (claim.outcome === "held") return json({ success: false, status: "HELD", reason: claim.reason });
    if (claim.outcome === "duplicate") return json({ success: true, status: "DUPLICATE" });

    settleApproval = async (accepted) => {
      try {
        const { error } = await db.from("site_workflow_notification_outbox").update({
          status: accepted ? "DELIVERED" : "FAILED",
          delivered_at: accepted ? new Date().toISOString() : null,
          last_error: accepted ? null : "GRAPH_SUBMISSION_UNCONFIRMED",
        }).eq("id", claim.id);
        if (error) console.error("[send-notification-email] Could not record approval email outcome", claim.id);
      } catch {
        console.error("[send-notification-email] Could not record approval email outcome", claim.id);
      }
    };

    const tenantId = Deno.env.get("AZURE_TENANT_ID");
    const clientId = Deno.env.get("AZURE_CLIENT_ID");
    const clientSecret = Deno.env.get("AZURE_CLIENT_SECRET");
    if (!tenantId || !clientId || !clientSecret) throw new Error("GRAPH_CONFIGURATION_UNAVAILABLE");

    const tokenResp = await fetch(`https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
        scope: "https://graph.microsoft.com/.default",
      }),
    });
    if (!tokenResp.ok) throw new Error("GRAPH_AUTHENTICATION_FAILED");

    const { access_token } = await tokenResp.json();
    if (typeof access_token !== "string" || !access_token) throw new Error("GRAPH_AUTHENTICATION_FAILED");
    const emailResp = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(SENDER)}/sendMail`, {
      method: "POST",
      headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        message: {
          subject: claim.subject,
          body: { contentType: "HTML", content: claim.html },
          toRecipients: [{ emailAddress: { address: claim.address } }],
        },
        saveToSentItems: false,
      }),
    });
    if (!emailResp.ok) throw new Error("GRAPH_SUBMISSION_UNCONFIRMED");

    await settleApproval(true);
    return json({ success: true, status: "ACCEPTED" });
  } catch {
    if (settleApproval) await settleApproval(false);
    console.error("[send-notification-email] Approval email could not be confirmed.");
    return json({ error: "APPROVAL_EMAIL_UNAVAILABLE" }, 502);
  }
});
