import { createHash, randomBytes } from 'node:crypto';
import { parseCookies, signHs256Jwt, verifyHs256Jwt } from './jwt.mjs';

export const SESSION_COOKIE = 'pf_session';
const OAUTH_COOKIE = 'pf_oauth_tx';

const b64url = (buf) =>
  buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

export function getSessionFromRequest(req, sessionSecret) {
  const cookies = parseCookies(req.headers.cookie || '');
  const token = cookies[SESSION_COOKIE];
  if (!token) return null;
  const claims = verifyHs256Jwt(token, sessionSecret);
  if (!claims?.userId || !claims?.email) return null;
  return claims;
}

export function mintPostgrestJwt(session, postgrestJwtSecret, ttlSeconds = 60) {
  return signHs256Jwt(
    {
      role: 'procureflow_authenticated',
      sub: session.userId,
      email: session.email,
      aud: 'authenticated',
    },
    postgrestJwtSecret,
    ttlSeconds
  );
}

export function mintServiceRoleJwt(postgrestJwtSecret, ttlSeconds = 60) {
  return signHs256Jwt(
    {
      role: 'procureflow_service_role',
      aud: 'authenticated',
    },
    postgrestJwtSecret,
    ttlSeconds
  );
}

export function createSessionCookieHeader(sessionPayload, sessionSecret, { secure = true, maxAge = 28800 } = {}) {
  const token = signHs256Jwt(sessionPayload, sessionSecret, maxAge);
  const attrs = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`,
  ];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export function clearSessionCookieHeader({ secure = true } = {}) {
  const attrs = [`${SESSION_COOKIE}=`, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=0'];
  if (secure) attrs.push('Secure');
  return attrs.join('; ');
}

export async function handleAuthRoute(req, res, pathname, url, config) {
  const {
    sessionSecret,
    postgrestJwtSecret,
    postgrestUrl,
    entraTenantId,
    entraClientId,
    entraClientSecret,
    publicOrigin,
    secureCookies = true,
  } = config;

  const json = (status, body, extraHeaders = {}) => {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    });
    res.end(JSON.stringify(body));
  };

  const readJson = async () => {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > 256 * 1024) throw new Error('Payload too large');
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8').trim();
    return text ? JSON.parse(text) : {};
  };

  const fetchUserPreferences = async (userId) => {
    if (!postgrestUrl || !postgrestJwtSecret) return {};
    try {
      const svcJwt = mintServiceRoleJwt(postgrestJwtSecret, 30);
      const r = await fetch(
        `${postgrestUrl.replace(/\/$/, '')}/users?select=preferences&id=eq.${encodeURIComponent(userId)}&limit=1`,
        { headers: { Authorization: `Bearer ${svcJwt}` }, signal: AbortSignal.timeout(4000) }
      );
      if (!r.ok) return {};
      const rows = await r.json();
      const prefs = rows?.[0]?.preferences;
      return prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
    } catch {
      return {};
    }
  };

  if (pathname === '/api/auth/session' && req.method === 'GET') {
    const session = getSessionFromRequest(req, sessionSecret);
    if (!session) return json(401, { user: null, session: null });
    const prefs = await fetchUserPreferences(session.userId);
    const userMetadata = { full_name: session.name || session.email, ...prefs };
    return json(200, {
      user: {
        id: session.userId,
        email: session.email,
        user_metadata: userMetadata,
      },
      session: {
        expires_at: session.exp,
        user: { id: session.userId, email: session.email, user_metadata: userMetadata },
      },
    });
  }

  if (pathname === '/api/auth/user' && (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH')) {
    const session = getSessionFromRequest(req, sessionSecret);
    if (!session) return json(401, { error: 'Authentication required' });
    try {
      const body = await readJson();
      const updates = body?.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : {};
      const existingPrefs = await fetchUserPreferences(session.userId);
      const mergedPrefs = { ...existingPrefs, ...updates };
      const svcJwt = mintServiceRoleJwt(postgrestJwtSecret, 30);
      const patchRes = await fetch(
        `${postgrestUrl.replace(/\/$/, '')}/users?id=eq.${encodeURIComponent(session.userId)}`,
        {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${svcJwt}`,
            'Content-Type': 'application/json',
            Prefer: 'return=representation',
          },
          body: JSON.stringify({ preferences: mergedPrefs }),
          signal: AbortSignal.timeout(5000),
        }
      );
      if (!patchRes.ok) {
        const errText = await patchRes.text().catch(() => '');
        return json(502, { error: `Failed to persist user preferences (${patchRes.status}): ${errText.slice(0, 160)}` });
      }
      const userMetadata = { full_name: session.name || session.email, ...mergedPrefs };
      return json(200, {
        user: {
          id: session.userId,
          email: session.email,
          user_metadata: userMetadata,
        },
      });
    } catch (err) {
      return json(400, { error: err?.message || 'Unable to update user preferences' });
    }
  }

  if (pathname === '/api/auth/logout' && (req.method === 'POST' || req.method === 'GET')) {
    return json(200, { ok: true }, { 'Set-Cookie': clearSessionCookieHeader({ secure: secureCookies }) });
  }

  if (pathname === '/api/auth/login' && req.method === 'GET') {
    if (!entraTenantId || !entraClientId) {
      return json(503, { error: 'Entra ID OIDC is not configured on this host' });
    }
    const returnTo = url.searchParams.get('returnTo') || '/';
    const safeReturnTo = returnTo.startsWith('/') && !returnTo.startsWith('//') ? returnTo : '/';
    const state = b64url(randomBytes(24));
    const codeVerifier = b64url(randomBytes(32));
    const codeChallenge = b64url(createHash('sha256').update(codeVerifier).digest());

    const txCookie = signHs256Jwt({ state, codeVerifier, returnTo: safeReturnTo }, sessionSecret, 600);
    const redirectUri = `${publicOrigin}/api/auth/callback`;
    const authUrl = new URL(`https://login.microsoftonline.com/${encodeURIComponent(entraTenantId)}/oauth2/v2.0/authorize`);
    authUrl.searchParams.set('client_id', entraClientId);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('response_mode', 'query');
    authUrl.searchParams.set('scope', 'openid profile email User.Read');
    authUrl.searchParams.set('state', state);
    authUrl.searchParams.set('code_challenge', codeChallenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');

    const attrs = [`${OAUTH_COOKIE}=${encodeURIComponent(txCookie)}`, 'Path=/api/auth', 'HttpOnly', 'SameSite=Lax', 'Max-Age=600'];
    if (secureCookies) attrs.push('Secure');
    res.writeHead(302, { Location: authUrl.toString(), 'Set-Cookie': attrs.join('; ') });
    res.end();
    return;
  }

  if (pathname === '/api/auth/callback' && req.method === 'GET') {
    const code = url.searchParams.get('code');
    const state = url.searchParams.get('state');
    const cookies = parseCookies(req.headers.cookie || '');
    const tx = verifyHs256Jwt(cookies[OAUTH_COOKIE], sessionSecret);
    if (!code || !state || !tx || tx.state !== state) {
      return json(400, { error: 'Invalid or expired OAuth state' });
    }

    const redirectUri = `${publicOrigin}/api/auth/callback`;
    const tokenRes = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(entraTenantId)}/oauth2/v2.0/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: entraClientId,
        client_secret: entraClientSecret,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: tx.codeVerifier,
      }),
    });

    if (!tokenRes.ok) {
      return json(502, { error: 'Entra ID token exchange failed' });
    }
    const tokenBody = await tokenRes.json();
    const idTokenParts = String(tokenBody.id_token || '').split('.');
    if (idTokenParts.length !== 3) return json(502, { error: 'Missing Entra id_token' });
    const claims = JSON.parse(Buffer.from(idTokenParts[1], 'base64url').toString('utf8'));
    const email = String(claims.preferred_username || claims.email || '').trim().toLowerCase();
    const name = String(claims.name || email);
    if (!email) return json(403, { error: 'Entra token missing email claim' });

    // Resolve canonical public.users.id via PostgREST service role
    const svcJwt = mintServiceRoleJwt(postgrestJwtSecret, 30);
    const userRes = await fetch(
      `${postgrestUrl}/users?select=id,email,name,status&email=ilike.${encodeURIComponent(email)}&limit=1`,
      { headers: { Authorization: `Bearer ${svcJwt}` } }
    );
    const rows = userRes.ok ? await userRes.json() : [];
    const matched = Array.isArray(rows) && rows[0] ? rows[0] : null;
    if (!matched) {
      return json(403, { error: 'No ProcureFlow user profile found for this Entra account' });
    }

    const sessionCookie = createSessionCookieHeader(
      { userId: matched.id, email: matched.email, name: matched.name || name, oid: claims.oid || '' },
      sessionSecret,
      { secure: secureCookies }
    );
    const clearTx = `${OAUTH_COOKIE}=; Path=/api/auth; HttpOnly; SameSite=Lax; Max-Age=0${secureCookies ? '; Secure' : ''}`;
    res.writeHead(302, {
      Location: tx.returnTo || '/',
      'Set-Cookie': [sessionCookie, clearTx],
    });
    res.end();
    return;
  }

  return json(404, { error: 'Auth route not found' });
}
