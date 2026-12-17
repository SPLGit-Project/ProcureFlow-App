import { createClient } from "jsr:@supabase/supabase-js@2"
import { claimRequesterApprovalEmail, isRequesterPlaceholder } from "./requesterApproval.ts";

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
}

const VERSION = "1.2.0";

console.log(`send-notification-email function v${VERSION} initialized.`);

Deno.serve(async (req) => {
  // CORS handling
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  // Diagnostic endpoint
  if (req.method === 'GET') {
    return new Response(JSON.stringify({ 
      status: 'online', 
      function: 'send-notification-email',
      version: VERSION,
      timestamp: new Date().toISOString(),
      env: {
        HAS_TENANT_ID: !!Deno.env.get('AZURE_TENANT_ID'),
        HAS_CLIENT_ID: !!Deno.env.get('AZURE_CLIENT_ID'),
        HAS_SENDER: !!Deno.env.get('SYSTEM_SENDER_EMAIL')
      }
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
  }

  let settleApproval: ((accepted: boolean) => Promise<void>) | undefined;
  try {
    const authHeader = req.headers.get('Authorization');
    const apikey = req.headers.get('apikey');

    if (!authHeader && !apikey) {
      return new Response(JSON.stringify({ error: 'Missing Authorization or apikey header' }), { 
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 401 
      });
    }

    interface EmailRequest {
      to?: string | string[];
      requester_approval_po_id?: string;
      subject?: string;
      html?: string;
      from_email?: string;
      reply_to?: string;
    }

    const body: EmailRequest = await req.json();
    const { to, from_email } = body;
    let { subject, html } = body;

    let recipientList: string[];
    const isRequesterApproval = body.requester_approval_po_id !== undefined;
    const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
      status, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

    if (isRequesterApproval) {
      const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
      const claim = await claimRequesterApprovalEmail(db, authHeader, body.requester_approval_po_id);
      if (claim.outcome === 'denied') return json({ error: claim.reason }, claim.status);
      if (claim.outcome === 'held') return json({ success: false, status: 'HELD', reason: claim.reason });
      if (claim.outcome === 'duplicate') return json({ success: true, status: 'DUPLICATE' });

      recipientList = [claim.address];
      subject = claim.subject;
      html = claim.html;
      settleApproval = async (accepted) => {
        try {
          const { error } = await db.from('site_workflow_notification_outbox').update({
            status: accepted ? 'DELIVERED' : 'FAILED',
            delivered_at: accepted ? new Date().toISOString() : null,
            last_error: accepted ? null : 'GRAPH_SUBMISSION_UNCONFIRMED',
          }).eq('id', claim.id);
          if (error) console.error('[send-notification-email] Could not record approval email outcome', claim.id);
        } catch {
          console.error('[send-notification-email] Could not record approval email outcome', claim.id);
        }
      };
    } else {
      if (!to) throw new Error("Target recipient email ('to') is required.");
      if (!subject) throw new Error("Email 'subject' is required.");
      if (!html) throw new Error("Email 'html' content is required.");
      recipientList = Array.isArray(to) ? to : [to];
      if (recipientList.some(isRequesterPlaceholder)) return json({ error: 'REQUESTER_EMAIL_INVALID' }, 422);
    }

    // Microsoft Graph Integration & Sender Resolution
    const tenantId = Deno.env.get('AZURE_TENANT_ID');
    const clientId = Deno.env.get('AZURE_CLIENT_ID');
    const clientSecret = Deno.env.get('AZURE_CLIENT_SECRET');
    const envSender = Deno.env.get('SYSTEM_SENDER_EMAIL');

    const senderToUse = isRequesterApproval ? 'Procurement@splservices.com.au' : from_email || envSender || 'Procurement@splservices.com.au';

    if (!tenantId || !clientId || !clientSecret) {
      throw new Error("Email service misconfigured: Missing Azure tenant secrets (AZURE_TENANT_ID, AZURE_CLIENT_ID, AZURE_CLIENT_SECRET).");
    }

    console.log(`[send-notification-email] Authenticating with Microsoft Graph for sender: ${senderToUse}...`);
    const tokenUrl = `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`;
    const tokenResp = await fetch(tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: clientId,
        client_secret: clientSecret,
        scope: 'https://graph.microsoft.com/.default'
      })
    });

    if (!tokenResp.ok) {
      const errText = await tokenResp.text();
      console.error("[send-notification-email] Azure OAuth Token Error:", errText);
      throw new Error(`Azure Token Acquisition Failed: ${tokenResp.status} ${tokenResp.statusText} - ${errText}`);
    }

    const { access_token } = await tokenResp.json();

    // Construct Microsoft Graph Mail Message
    const emailRequest = {
      message: {
        subject,
        body: {
          contentType: 'HTML',
          content: html,
        },
        toRecipients: recipientList.map(addr => ({ emailAddress: { address: addr.trim() } })),
      },
      saveToSentItems: 'false',
    };

    console.log(`[send-notification-email] Dispatching email to ${recipientList.length} recipient(s) via ${senderToUse}...`);
    const sendUrl = `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(senderToUse)}/sendMail`;
    const emailResp = await fetch(sendUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${access_token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(emailRequest),
    });

    if (!emailResp.ok) {
      const graphError = await emailResp.text();
      console.error("[send-notification-email] Microsoft Graph sendMail Error:", graphError);
      throw new Error(`Microsoft Graph API Error: ${emailResp.status} ${emailResp.statusText} - ${graphError}`);
    }

    console.log(`[send-notification-email] Graph accepted email for ${recipientList.length} recipient(s).`);
    if (settleApproval) {
      await settleApproval(true);
      return json({ success: true, status: 'ACCEPTED' });
    }

    return new Response(JSON.stringify({ 
      success: true, 
      recipients: recipientList,
      sender: senderToUse,
      timestamp: new Date().toISOString()
    }), { 
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 200 
    });

  } catch (error: any) {
    if (settleApproval) await settleApproval(false);
    console.error("[send-notification-email] Error:", error.message);
    return new Response(JSON.stringify({ error: error.message }), { 
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 400 
    });
  }
});
