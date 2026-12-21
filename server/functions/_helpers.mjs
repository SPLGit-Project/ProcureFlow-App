import { timingSafeEqual } from 'node:crypto';
import { mintPostgrestJwt, mintServiceRoleJwt } from '../auth.mjs';

export function sendJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

export async function readJsonBody(req, maxBytes = 5 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('PAYLOAD_TOO_LARGE');
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  return text ? JSON.parse(text) : {};
}

export function isCronOrServiceRequest(req, config) {
  const expected = config.internalCronSecret || process.env.PROCUREFLOW_INTERNAL_CRON_SECRET || '';
  if (!expected) return false;
  const auth = String(req.headers.authorization || '');
  if (!auth.startsWith('Bearer ')) return false;
  const supplied = auth.slice(7);
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function requireSessionOrService(req, res, session, config) {
  if (session || isCronOrServiceRequest(req, config)) return true;
  sendJson(res, 401, { error: 'Authentication required' });
  return false;
}

export async function getGraphToken(config, scope = 'https://graph.microsoft.com/.default', overrideApp = null) {
  const tenantId = config.entraTenantId || process.env.AZURE_TENANT_ID;
  const clientId = overrideApp?.clientId || config.entraClientId || process.env.AZURE_CLIENT_ID;
  const clientSecret = overrideApp?.clientSecret || config.entraClientSecret || process.env.AZURE_CLIENT_SECRET;
  if (!tenantId || !clientId || !clientSecret) {
    throw new Error('Missing Azure Entra credentials (AZURE_TENANT_ID / AZURE_CLIENT_ID / AZURE_CLIENT_SECRET)');
  }
  const resp = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: clientId,
      client_secret: clientSecret,
      scope,
    }),
  });
  if (!resp.ok) {
    throw new Error(`Azure OAuth token failed (HTTP ${resp.status})`);
  }
  const json = await resp.json();
  if (!json.access_token) throw new Error('Azure OAuth response missing access_token');
  return json.access_token;
}

export async function pgrstService(config, pathWithQuery, { method = 'GET', body, prefer } = {}) {
  const jwt = mintServiceRoleJwt(config.postgrestJwtSecret, 60);
  const headers = { Authorization: `Bearer ${jwt}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const url = `${config.postgrestUrl.replace(/\/$/, '')}/${pathWithQuery.replace(/^\//, '')}`;
  const resp = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!resp.ok) {
    throw new Error(`PostgREST ${method} ${pathWithQuery} failed (${resp.status}): ${typeof data === 'string' ? data : data?.message || resp.statusText}`);
  }
  return data;
}

export async function pgrstAsUser(config, session, pathWithQuery, { method = 'GET', body, prefer } = {}) {
  const jwt = mintPostgrestJwt(session, config.postgrestJwtSecret, 60);
  const headers = { Authorization: `Bearer ${jwt}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (prefer) headers.Prefer = prefer;
  const url = `${config.postgrestUrl.replace(/\/$/, '')}/${pathWithQuery.replace(/^\//, '')}`;
  const resp = await fetch(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!resp.ok) {
    throw new Error(`PostgREST user ${method} ${pathWithQuery} failed (${resp.status}): ${typeof data === 'string' ? data : data?.message || resp.statusText}`);
  }
  return data;
}
