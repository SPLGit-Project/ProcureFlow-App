import { createHash, randomUUID } from 'node:crypto';
import { getGraphToken, pgrstService, readJsonBody, requireSessionOrService, sendJson } from './_helpers.mjs';

export async function handleDirectorySuggest(req, res, session, config) {
  if (!requireSessionOrService(req, res, session, config)) return;
  try {
    const { query } = await readJsonBody(req);
    const trimmed = String(query || '').trim();
    if (trimmed.length < 2) return sendJson(res, 200, []);

    // Primary fast path: query synced public.directory_users table on DB01 (1,006+ SPL Entra users)
    const cleanPattern = trimmed.toLowerCase().replace(/[*%,()]/g, ' ').trim();
    if (cleanPattern) {
      try {
        const dbRows = await pgrstService(
          config,
          `directory_users?select=entra_oid,display_name,email,upn,job_title,department&search_text=ilike.*${encodeURIComponent(cleanPattern)}*&order=display_name.asc&limit=10`
        );
        if (Array.isArray(dbRows) && dbRows.length > 0) {
          return sendJson(
            res,
            200,
            dbRows.map((u) => ({
              id: u.entra_oid,
              name: u.display_name,
              email: u.email || u.upn,
              jobTitle: u.job_title,
              department: u.department,
            }))
          );
        }
      } catch {
        // Fall through to live Graph lookup if local directory_users query fails
      }
    }

    // Secondary fallback: live Microsoft Graph lookup (if app has User.Read.All)
    try {
      const token = await getGraphToken(config);
      const escaped = trimmed.replace(/"/g, '\\"');
      const url = `https://graph.microsoft.com/v1.0/users?$search="displayName:${escaped}" OR "mail:${escaped}"&$select=id,displayName,mail,userPrincipalName,jobTitle,department,officeLocation&$top=10`;
      const resp = await fetch(url, {
        headers: { Authorization: `Bearer ${token}`, ConsistencyLevel: 'eventual' },
      });
      if (resp.ok) {
        const { value = [] } = await resp.json();
        return sendJson(
          res,
          200,
          value.map((u) => ({
            id: u.id,
            name: u.displayName,
            email: u.mail || u.userPrincipalName,
            jobTitle: u.jobTitle,
            department: u.department || u.officeLocation,
          }))
        );
      }
    } catch {
      // Return empty results rather than 400 when Graph User.Read.All is not granted
    }

    return sendJson(res, 200, []);
  } catch (err) {
    return sendJson(res, 400, { error: err.message });
  }
}

export async function sendGraphEmail(config, { to, subject, html, from_email }) {
  const recipients = Array.isArray(to) ? to : [to];
  const sender = from_email || process.env.SYSTEM_SENDER_EMAIL || 'Procurement@splservices.com.au';
  const token = await getGraphToken(config);
  const resp = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(sender)}/sendMail`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        subject,
        body: { contentType: 'HTML', content: html },
        toRecipients: recipients.map((addr) => ({ emailAddress: { address: String(addr).trim() } })),
      },
      saveToSentItems: 'false',
    }),
  });
  if (!resp.ok) {
    const errText = await resp.text().catch(() => '');
    throw new Error(`Graph sendMail failed (${resp.status}): ${errText.slice(0, 200)}`);
  }
  return { success: true, recipients, sender, timestamp: new Date().toISOString() };
}

export async function handleSendNotificationEmail(req, res, session, config) {
  if (req.method === 'GET') {
    return sendJson(res, 200, { status: 'online', function: 'send-notification-email', backend: 'selfhost' });
  }
  if (!requireSessionOrService(req, res, session, config)) return;
  try {
    const body = await readJsonBody(req);
    if (!body.to || !body.subject || !body.html) {
      return sendJson(res, 400, { error: 'Fields to, subject, and html are required' });
    }
    const result = await sendGraphEmail(config, body);
    return sendJson(res, 200, result);
  } catch (err) {
    return sendJson(res, 400, { error: err.message });
  }
}

export async function handleSendInviteEmail(req, res, session, config) {
  if (req.method === 'GET') {
    return sendJson(res, 200, { status: 'online', function: 'send-invite-email', backend: 'selfhost' });
  }
  if (!requireSessionOrService(req, res, session, config)) return;
  try {
    const body = await readJsonBody(req);
    const { email, from_email, site_id, subject, html } = body;
    if (!email) return sendJson(res, 400, { error: 'Target email is required' });

    if (session?.userId) {
      const users = await pgrstService(config, `users?select=id,role_id&id=eq.${encodeURIComponent(session.userId)}&limit=1`);
      const dbUser = users?.[0];
      const roles = dbUser
        ? await pgrstService(config, `user_roles?select=role_id&user_id=eq.${encodeURIComponent(dbUser.id)}`)
        : [];
      const roleSet = new Set([dbUser?.role_id, ...(roles || []).map((r) => r.role_id)]);
      if (!['ADMIN', 'SITE_ADMIN', 'OWNER'].some((r) => roleSet.has(r))) {
        return sendJson(res, 403, { error: 'Insufficient permissions to send invitations' });
      }
      const tokenHash = createHash('sha256').update(randomUUID()).digest('hex');
      await pgrstService(config, 'invites', {
        method: 'POST',
        body: {
          email,
          site_id: site_id || null,
          token_hash: tokenHash,
          invited_by: dbUser.id,
          expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
        },
      }).catch(() => {});
    }

    const result = await sendGraphEmail(config, {
      to: email,
      from_email,
      subject: subject || 'You are invited to ProcureFlow',
      html: html || `<p>You have been invited to ProcureFlow. Sign in at <a href="${config.publicOrigin}">${config.publicOrigin}</a>.</p>`,
    });
    return sendJson(res, 200, result);
  } catch (err) {
    return sendJson(res, 400, { error: err.message });
  }
}

export async function dispatchTeamsNotification(config, { recipientEmail, recipientName, siteId, eventType, title, card }) {
  if (!card) throw new Error("Adaptive Card payload ('card') is required.");

  const botAppId = process.env.TEAMS_BOT_APP_ID || '';
  const botAppSecret = process.env.TEAMS_BOT_APP_SECRET || '';
  if (botAppId && botAppSecret && recipientEmail) {
    const installs = await pgrstService(
      config,
      `teams_bot_installations?select=conversation_id,service_url&user_email=eq.${encodeURIComponent(recipientEmail.toLowerCase())}&limit=1`
    ).catch(() => []);
    const install = installs?.[0];
    if (install?.conversation_id && install?.service_url) {
      const botToken = await getGraphToken(config, 'https://api.botframework.com/.default', {
        clientId: botAppId,
        clientSecret: botAppSecret,
      });
      const base = String(install.service_url).replace(/\/+$/, '');
      const resp = await fetch(`${base}/v3/conversations/${encodeURIComponent(install.conversation_id)}/activities`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${botToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'message', attachments: card?.attachments || [] }),
      });
      if (resp.ok) {
        await pgrstService(config, 'notification_delivery_logs', {
          method: 'POST',
          body: {
            event_type: eventType || 'TEAMS_NOTIFICATION',
            channel: 'TEAMS',
            recipient: recipientEmail,
            status: 'DELIVERED',
            title: title || 'ProcureFlow Approval Notification',
            payload: { mode: 'CUSTOM_BOT', siteId: siteId || null, httpStatus: resp.status },
          },
        }).catch(() => {});
        return { success: true, mode: 'CUSTOM_BOT', recipientEmail, status: resp.status };
      }
    }
  }

  const configs = await pgrstService(config, 'app_config?select=key,value&key=in.(teams_config,teams_webhook_url)');
  let directBotUrl = '';
  let cooEscUrl = '';
  let defaultUrl = '';
  let siteWebhooks = {};
  for (const row of configs || []) {
    if (row.key === 'teams_webhook_url' && typeof row.value === 'string') defaultUrl = row.value;
    if (row.key === 'teams_config' && row.value) {
      if (row.value.directBotWebhookUrl) directBotUrl = row.value.directBotWebhookUrl;
      if (row.value.cooEscalationWebhookUrl) cooEscUrl = row.value.cooEscalationWebhookUrl;
      if (row.value.webhookUrl) defaultUrl = row.value.webhookUrl;
      if (row.value.siteWebhooks && typeof row.value.siteWebhooks === 'object') siteWebhooks = row.value.siteWebhooks;
    }
  }

  const isEscalation =
    eventType === 'PO_ESCALATED_TO_COO' ||
    eventType === 'PO_ESCALATED_48H_INTERMEDIATE' ||
    eventType === 'ESCALATION_MANAGER_ALERT';
  let targetUrl = '';
  let resolvedMode = 'CHANNEL_WEBHOOK';
  if (directBotUrl && recipientEmail) {
    targetUrl = directBotUrl;
    resolvedMode = 'DIRECT_BOT';
  } else if (isEscalation) {
    targetUrl = cooEscUrl;
  } else if (siteId && siteWebhooks[siteId]) {
    targetUrl = siteWebhooks[siteId];
  } else {
    targetUrl = defaultUrl;
  }

  if (!targetUrl) {
    return { success: false, status: 400, error: 'No approved Teams destination configured' };
  }

  const outbound =
    resolvedMode === 'DIRECT_BOT'
      ? { recipientEmail: recipientEmail || '', recipientName: recipientName || '', siteId: siteId || '', eventType: eventType || 'SITE_MANAGER_APPROVAL_REQUIRED', title: title || 'ProcureFlow Approval Notification', card }
      : card;

  const resp = await fetch(targetUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(outbound),
  });
  await pgrstService(config, 'notification_delivery_logs', {
    method: 'POST',
    body: {
      event_type: eventType || 'TEAMS_NOTIFICATION',
      channel: 'TEAMS',
      recipient: recipientEmail || siteId || 'channel',
      status: resp.ok ? 'DELIVERED' : 'FAILED',
      title: title || 'ProcureFlow Notification',
      payload: { mode: resolvedMode, siteId: siteId || null, httpStatus: resp.status },
      error_message: resp.ok ? null : `Teams webhook HTTP ${resp.status}`,
    },
  }).catch(() => {});

  return { success: resp.ok, mode: resolvedMode, recipientEmail: recipientEmail || null, status: resp.status };
}

export async function handleSendTeamsNotification(req, res, session, config) {
  if (req.method === 'GET') {
    return sendJson(res, 200, { status: 'online', function: 'send-teams-notification', backend: 'selfhost' });
  }
  if (!requireSessionOrService(req, res, session, config)) return;
  try {
    const body = await readJsonBody(req);
    const result = await dispatchTeamsNotification(config, body);
    return sendJson(res, result.success ? 200 : result.status || 502, result);
  } catch (err) {
    return sendJson(res, 500, { success: false, error: err.message });
  }
}

export async function handleTeamsBotWebhook(req, res, _session, config) {
  if (req.method === 'GET') {
    return sendJson(res, 200, {
      status: 'online',
      function: 'teams-bot-webhook',
      backend: 'selfhost',
      hasBotConfig: Boolean(process.env.TEAMS_BOT_APP_ID),
    });
  }
  try {
    const botAppId = process.env.TEAMS_BOT_APP_ID || '';
    const authHeader = String(req.headers.authorization || '');
    if (botAppId) {
      if (!authHeader.startsWith('Bearer ')) return sendJson(res, 401, { error: 'Missing Bot Framework Bearer token' });
      const parts = authHeader.slice(7).split('.');
      const claims = parts.length === 3 ? JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) : null;
      const iss = String(claims?.iss || '');
      const validIssuer =
        iss.startsWith('https://api.botframework.com') ||
        iss.startsWith('https://sts.windows.net/') ||
        iss.startsWith('https://login.microsoftonline.com/');
      if (!claims || !validIssuer || String(claims.aud || '') !== botAppId || Number(claims.exp || 0) * 1000 < Date.now()) {
        return sendJson(res, 401, { error: 'Invalid Bot Framework token claims' });
      }
    }

    const activity = await readJsonBody(req);
    const serviceUrl = String(activity?.serviceUrl || '').replace(/\/+$/, '') + '/';
    const conversationId = String(activity?.conversation?.id || '');
    const tenantId = String(activity?.channelData?.tenant?.id || activity?.conversation?.tenantId || process.env.AZURE_TENANT_ID || '');
    const aadObjectId = String(activity?.from?.aadObjectId || activity?.membersAdded?.[0]?.aadObjectId || '');

    if (serviceUrl !== '/' && conversationId && aadObjectId) {
      let userEmail = null;
      try {
        const token = await getGraphToken(config);
        const uResp = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(aadObjectId)}?$select=mail,userPrincipalName`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (uResp.ok) {
          const uj = await uResp.json();
          userEmail = (uj.mail || uj.userPrincipalName || '').toLowerCase() || null;
        }
      } catch {}

      if (userEmail) {
        await pgrstService(config, 'teams_bot_installations?on_conflict=user_email', {
          method: 'POST',
          prefer: 'resolution=merge-duplicates',
          body: {
            user_email: userEmail,
            aad_object_id: aadObjectId,
            tenant_id: tenantId,
            conversation_id: conversationId,
            service_url: serviceUrl,
            updated_at: new Date().toISOString(),
          },
        });
      }
    }
    return sendJson(res, 200, { ok: true });
  } catch (err) {
    return sendJson(res, 500, { error: err.message });
  }
}
