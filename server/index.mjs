import { createServer } from 'node:http';
import { createReadStream, realpathSync } from 'node:fs';
import { stat, realpath } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getSessionFromRequest, handleAuthRoute, mintPostgrestJwt } from './auth.mjs';
import { handleStorageRoute } from './storage.mjs';
import { NotificationSseHub } from './realtime.mjs';
import { DEFAULT_FUNCTION_HANDLERS } from './functions/index.mjs';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../dist');
const contentTypes = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2',
  '.ttf': 'font/ttf', '.pdf': 'application/pdf', '.mp4': 'video/mp4', '.webm': 'video/webm',
  '.zip': 'application/zip', '.txt': 'text/plain; charset=utf-8',
};

async function proxyToPostgrest(req, res, url, session, postgrestUrl, postgrestJwtSecret) {
  if (!session) {
    res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ message: 'Authentication required' }));
    return;
  }

  const upstreamPath = url.pathname.replace(/^\/rest\/v1/, '') || '/';
  const targetUrl = `${postgrestUrl.replace(/\/$/, '')}${upstreamPath}${url.search}`;
  const jwt = mintPostgrestJwt(session, postgrestJwtSecret, 60);

  const headers = { Authorization: `Bearer ${jwt}` };
  for (const h of ['accept', 'content-type', 'prefer', 'range', 'accept-profile', 'content-profile']) {
    if (req.headers[h]) headers[h] = req.headers[h];
  }

  let body;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    body = Buffer.concat(chunks);
  }

  const upstream = await fetch(targetUrl, { method: req.method, headers, body });
  const respHeaders = { 'Cache-Control': 'no-store' };
  for (const h of ['content-type', 'content-range', 'preference-applied', 'location']) {
    const v = upstream.headers.get(h);
    if (v) respHeaders[h] = v;
  }
  const respBuf = Buffer.from(await upstream.arrayBuffer());
  res.writeHead(upstream.status, respHeaders);
  res.end(req.method === 'HEAD' ? undefined : respBuf);
}

export function createSelfHostServer(options = {}) {
  const staticRoot = realpathSync.native(options.root || defaultRoot);
  const insideRoot = (p) => p.startsWith(staticRoot + sep);
  const sseHub = options.sseHub || new NotificationSseHub();

  const config = {
    sessionSecret: options.sessionSecret || process.env.PROCUREFLOW_SESSION_SECRET || '',
    postgrestJwtSecret: options.postgrestJwtSecret || process.env.POSTGREST_JWT_SECRET || '',
    postgrestUrl: options.postgrestUrl || process.env.POSTGREST_URL || 'http://127.0.0.1:3001',
    storageRoot: resolve(options.storageRoot || process.env.PROCUREFLOW_STORAGE_ROOT || './tmp/procureflow-storage'),
    entraTenantId: options.entraTenantId || process.env.AZURE_TENANT_ID || '',
    entraClientId: options.entraClientId || process.env.AZURE_CLIENT_ID || '',
    entraClientSecret: options.entraClientSecret || process.env.AZURE_CLIENT_SECRET || '',
    publicOrigin: options.publicOrigin || process.env.PROCUREFLOW_PUBLIC_ORIGIN || 'https://procureflow-app-spl.azurewebsites.net',
    internalCronSecret: options.internalCronSecret || process.env.PROCUREFLOW_INTERNAL_CRON_SECRET || '',
    secureCookies: options.secureCookies ?? (process.env.NODE_ENV === 'production'),
    functionHandlers: { ...DEFAULT_FUNCTION_HANDLERS, ...(options.functionHandlers || {}) },
  };

  const sendError = (response, status, message, head = false) => {
    response.writeHead(status, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(head ? undefined : message);
  };

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const pathname = decodeURIComponent(url.pathname);

      // 1. Health & Cutover Readiness Probe
      if (pathname === '/healthz' && (request.method === 'GET' || request.method === 'HEAD')) {
        let postgrestStatus = 'unconfigured';
        try {
          const r = await fetch(`${config.postgrestUrl.replace(/\/$/, '')}/`, { signal: AbortSignal.timeout(2500) });
          postgrestStatus = r.ok ? 'ok' : `http_${r.status}`;
        } catch {
          postgrestStatus = 'unreachable';
        }
        const body = JSON.stringify({
          status: postgrestStatus === 'ok' ? 'ok' : 'degraded',
          backend: 'selfhost-db01',
          postgrest: postgrestStatus,
          sse_users_connected: sseHub.clientsByUser.size,
          timestamp: new Date().toISOString(),
        });
        response.writeHead(postgrestStatus === 'ok' ? 200 : 503, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        response.end(request.method === 'HEAD' ? undefined : body);
        return;
      }

      // 2. Auth endpoints (Entra ID OIDC + Session)
      if (pathname.startsWith('/api/auth/')) {
        await handleAuthRoute(request, response, pathname, url, config);
        return;
      }

      const session = config.sessionSecret ? getSessionFromRequest(request, config.sessionSecret) : null;

      // 3. PostgREST Data API Proxy (/rest/v1/*)
      if (pathname.startsWith('/rest/v1/')) {
        await proxyToPostgrest(request, response, url, session, config.postgrestUrl, config.postgrestJwtSecret);
        return;
      }

      // 4. Authenticated Storage Proxy (/api/storage/:bucket/*)
      if (pathname.startsWith('/api/storage/')) {
        await handleStorageRoute(request, response, pathname, session, config.storageRoot);
        return;
      }

      // 5. Realtime SSE Notifications (/api/realtime/notifications)
      if (pathname === '/api/realtime/notifications' && request.method === 'GET') {
        sseHub.attach(request, response, session);
        return;
      }

      // 6. Ported Edge Function Routes (/api/functions/:name)
      if (pathname.startsWith('/api/functions/')) {
        const fnName = pathname.replace(/^\/api\/functions\//, '').split('/')[0];
        if (fnName === 'azure-db-proxy') {
          response.writeHead(410, { 'Content-Type': 'application/json; charset=utf-8' });
          response.end(JSON.stringify({ error: 'azure-db-proxy retired (Azure SQL decommissioned 2026-11-18)' }));
          return;
        }
        const handler = config.functionHandlers[fnName];
        if (typeof handler === 'function') {
          await handler(request, response, session, config);
          return;
        }
        response.writeHead(session ? 501 : 401, { 'Content-Type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ error: session ? `Function handler '${fnName}' not registered` : 'Authentication required' }));
        return;
      }

      // 7. Static SPA Hosting (strict asset vs navigation separation)
      const head = request.method === 'HEAD';
      if (request.method !== 'GET' && !head) {
        response.setHeader('Allow', 'GET, HEAD');
        sendError(response, 405, 'Method not allowed');
        return;
      }
      if (pathname.includes('\\') || pathname.includes('\0') || pathname.split('/').some((part) => part.startsWith('.'))) {
        sendError(response, 404, 'Not found', head);
        return;
      }
      let file = resolve(staticRoot, '.' + (pathname === '/' ? '/index.html' : pathname));
      if (!insideRoot(file)) {
        sendError(response, 404, 'Not found', head);
        return;
      }
      let details;
      try { details = await stat(file); } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      }
      if (!details?.isFile()) {
        const isNavigation = request.headers.accept?.includes('text/html') && !extname(pathname)
          && !/^\/(assets|icons|api|rest)(\/|$)/.test(pathname);
        if (!isNavigation) {
          sendError(response, 404, 'Not found', head);
          return;
        }
        file = resolve(staticRoot, 'index.html');
        details = await stat(file);
      }
      if (!insideRoot(await realpath(file))) {
        sendError(response, 404, 'Not found', head);
        return;
      }
      const extension = extname(file).toLowerCase();
      const immutableAsset = pathname.startsWith('/assets/') && /\.[A-Za-z0-9_-]{8,}\.[^.]+$/.test(pathname);
      response.setHeader('Content-Type', contentTypes[extension] || 'application/octet-stream');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Cache-Control', immutableAsset ? 'public, max-age=31536000, immutable' : 'no-store');
      response.setHeader('Content-Length', details.size);
      response.writeHead(200);
      if (head || details.size === 0) { response.end(); return; }
      createReadStream(file).pipe(response);
    } catch (error) {
      if (!response.headersSent) sendError(response, error instanceof URIError ? 400 : 500, 'Unable to serve request');
      else response.destroy();
    }
  });

  server.sseHub = sseHub;
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT || 8080);
  createSelfHostServer().listen(port, '0.0.0.0', () => console.log(`ProcureFlow Self-Host BFF listening on port ${port}`));
}
