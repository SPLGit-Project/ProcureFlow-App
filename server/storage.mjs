import { mkdir, readFile, realpath, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, extname, resolve, sep } from 'node:path';

const ALLOWED_BUCKETS = new Set(['supplier-inbox', 'feature-updates']);
const CONTAINER_PREFIX = process.env.PROCUREFLOW_STORAGE_CONTAINER_PREFIX || 'procureflow-';

export async function readStorageObjectBuffer(config, bucket, objectPath) {
  if (!ALLOWED_BUCKETS.has(bucket) || !objectPath || objectPath.includes('..') || objectPath.includes('\0')) {
    return null;
  }
  const storageAccount = config?.storageAccount || process.env.PROCUREFLOW_STORAGE_ACCOUNT || '';
  if (storageAccount) {
    const container = `${CONTAINER_PREFIX}${bucket}`;
    const encodedPath = objectPath.split('/').map(encodeURIComponent).join('/');
    const blobUrl = `https://${storageAccount}.blob.core.windows.net/${container}/${encodedPath}`;
    const token = await getAzureBlobBearerToken();
    const upstream = await fetch(blobUrl, {
      headers: { Authorization: `Bearer ${token}`, 'x-ms-version': '2023-11-03' },
    });
    if (!upstream.ok) return null;
    return Buffer.from(await upstream.arrayBuffer());
  }
  const rootDir = resolve(config?.storageRoot || process.env.PROCUREFLOW_STORAGE_ROOT || 'storage_data');
  const bucketDir = resolve(rootDir, bucket);
  const fullPath = resolve(bucketDir, objectPath);
  if (!fullPath.startsWith(bucketDir + sep)) return null;
  try {
    const st = await stat(fullPath);
    if (!st.isFile()) return null;
    return await readFile(fullPath);
  } catch {
    return null;
  }
}
const MIME = {
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.csv': 'text/csv; charset=utf-8',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.json': 'application/json; charset=utf-8',
};

let cachedBlobToken = { token: '', expiresAt: 0 };

async function getAzureBlobBearerToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedBlobToken.token && cachedBlobToken.expiresAt - 60 > now) {
    return cachedBlobToken.token;
  }
  const endpoint = process.env.IDENTITY_ENDPOINT;
  const header = process.env.IDENTITY_HEADER;
  if (!endpoint || !header) {
    throw new Error('Azure Managed Identity environment (IDENTITY_ENDPOINT/IDENTITY_HEADER) not available');
  }
  const url = `${endpoint}?api-version=2019-08-01&resource=${encodeURIComponent('https://storage.azure.com/')}`;
  const resp = await fetch(url, { headers: { 'X-IDENTITY-HEADER': header } });
  if (!resp.ok) throw new Error(`Managed Identity token request failed (${resp.status})`);
  const data = await resp.json();
  cachedBlobToken = { token: data.access_token, expiresAt: Number(data.expires_on || now + 300) };
  return cachedBlobToken.token;
}

async function readBodyBuffer(req, maxBytes = 25 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('PAYLOAD_TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function handleAzureBlobStorage(req, res, bucket, objectPath, storageAccount, send) {
  const container = `${CONTAINER_PREFIX}${bucket}`;
  const encodedPath = objectPath.split('/').map(encodeURIComponent).join('/');
  const blobUrl = `https://${storageAccount}.blob.core.windows.net/${container}/${encodedPath}`;
  const token = await getAzureBlobBearerToken();
  const baseHeaders = { Authorization: `Bearer ${token}`, 'x-ms-version': '2023-11-03' };

  if (req.method === 'GET') {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    const forceDownload = reqUrl.searchParams.get('download') === '1' || reqUrl.searchParams.get('download') === 'true';
    const rangeHeader = req.headers.range;
    const getHeaders = rangeHeader ? { ...baseHeaders, Range: rangeHeader } : baseHeaders;
    const upstream = await fetch(blobUrl, { headers: getHeaders });
    if (upstream.status === 404) return send(404, { error: 'Object not found' });
    if (!upstream.ok && upstream.status !== 206) return send(502, { error: `Blob GET failed (${upstream.status})` });
    const data = Buffer.from(await upstream.arrayBuffer());
    const outHeaders = {
      'Content-Type': upstream.headers.get('content-type') || MIME[extname(objectPath).toLowerCase()] || 'application/octet-stream',
      'Content-Length': data.length,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    };
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) outHeaders['Content-Range'] = contentRange;
    if (forceDownload) {
      const fileName = objectPath.split('/').pop()?.replace(/["\\]/g, '_') || 'download';
      outHeaders['Content-Disposition'] = `attachment; filename="${fileName}"`;
    }
    res.writeHead(upstream.status === 206 ? 206 : 200, outHeaders);
    res.end(data);
    return;
  }

  if (req.method === 'POST' || req.method === 'PUT') {
    const buf = await readBodyBuffer(req);
    const upstream = await fetch(blobUrl, {
      method: 'PUT',
      headers: {
        ...baseHeaders,
        'x-ms-blob-type': 'BlockBlob',
        'Content-Type': MIME[extname(objectPath).toLowerCase()] || 'application/octet-stream',
        'Content-Length': String(buf.length),
      },
      body: buf,
    });
    if (!upstream.ok) return send(502, { error: `Blob PUT failed (${upstream.status})` });
    return send(200, { ok: true, bucket, path: objectPath, bytes: buf.length });
  }

  if (req.method === 'DELETE') {
    const upstream = await fetch(blobUrl, { method: 'DELETE', headers: baseHeaders });
    if (upstream.status === 404) return send(404, { error: 'Object not found' });
    if (!upstream.ok) return send(502, { error: `Blob DELETE failed (${upstream.status})` });
    return send(200, { ok: true });
  }

  return send(405, { error: 'Method not allowed' });
}

export async function handleStorageRoute(req, res, pathname, session, storageRoot) {
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  if (!session) return send(401, { error: 'Authentication required' });

  const rel = pathname.replace(/^\/api\/storage\//, '');
  const slashIdx = rel.indexOf('/');
  if (slashIdx === -1) return send(400, { error: 'Bucket and object path required' });
  const bucket = rel.slice(0, slashIdx);
  const objectPath = decodeURIComponent(rel.slice(slashIdx + 1));

  if (!ALLOWED_BUCKETS.has(bucket)) return send(404, { error: 'Unknown storage bucket' });
  if (!objectPath || objectPath.includes('..') || objectPath.includes('\\') || objectPath.includes('\0')) {
    return send(400, { error: 'Invalid object path' });
  }

  const storageAccount = process.env.PROCUREFLOW_STORAGE_ACCOUNT || '';
  if (storageAccount) {
    try {
      await handleAzureBlobStorage(req, res, bucket, objectPath, storageAccount, send);
    } catch (err) {
      send(err?.message === 'PAYLOAD_TOO_LARGE' ? 413 : 502, { error: err?.message || 'Blob storage error' });
    }
    return;
  }

  const bucketRoot = resolve(storageRoot, bucket);
  const targetPath = resolve(bucketRoot, objectPath);
  if (!targetPath.startsWith(bucketRoot + sep)) return send(403, { error: 'Path traversal blocked' });

  if (req.method === 'GET') {
    try {
      const info = await stat(targetPath);
      if (!info.isFile()) return send(404, { error: 'Object not found' });
      const resolvedReal = await realpath(targetPath);
      if (!resolvedReal.startsWith((await realpath(bucketRoot)) + sep)) {
        return send(403, { error: 'Path traversal blocked' });
      }
      const data = await readFile(resolvedReal);
      res.writeHead(200, {
        'Content-Type': MIME[extname(resolvedReal).toLowerCase()] || 'application/octet-stream',
        'Content-Length': data.length,
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(data);
    } catch (err) {
      return send(err?.code === 'ENOENT' ? 404 : 500, { error: 'Unable to read object' });
    }
    return;
  }

  if (req.method === 'POST' || req.method === 'PUT') {
    try {
      const buf = await readBodyBuffer(req);
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, buf);
      return send(200, { ok: true, bucket, path: objectPath, bytes: buf.length });
    } catch (err) {
      return send(err?.message === 'PAYLOAD_TOO_LARGE' ? 413 : 500, { error: err?.message || 'Upload failed' });
    }
  }

  if (req.method === 'DELETE') {
    try {
      await unlink(targetPath);
      return send(200, { ok: true });
    } catch (err) {
      return send(err?.code === 'ENOENT' ? 404 : 500, { error: 'Delete failed' });
    }
  }

  return send(405, { error: 'Method not allowed' });
}
