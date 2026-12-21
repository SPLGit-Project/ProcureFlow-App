import { createHash } from 'node:crypto';
import { readStorageObjectBuffer } from '../storage.mjs';
import { pgrstAsUser, pgrstService, readJsonBody, sendJson } from './_helpers.mjs';

const UUID_PATTERN = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const SAFE_ATTACHMENT_NAME = /^[a-z0-9][a-z0-9 ._()-]{0,149}[.]xlsx$/i;
const NOT_FOR_USE = /(?:^|[^a-z0-9])do[\s._-]*not[\s._-]*use(?:[^a-z0-9]|$)/i;
const MAX_WORKBOOK_BYTES = 15_000_000;

function nameKey(name) {
  return typeof name === 'string' ? name.trim().replace(/\s+/g, ' ').toLowerCase() : '';
}

function sha256Hex(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export async function handleDownloadSupplierSourceReport(req, res, session, config) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  if (!session?.userId) return sendJson(res, 401, { error: 'AUTHENTICATION_REQUIRED' });

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { error: 'INVALID_REQUEST' });
  }
  const reportId = body?.report_id;
  if (typeof reportId !== 'string' || !UUID_PATTERN.test(reportId)) {
    return sendJson(res, 400, { error: 'INVALID_REQUEST' });
  }

  try {
    // Enforce the same authenticated RLS visibility check as the Reports list.
    const visibleRows = await pgrstAsUser(
      config,
      session,
      `supplier_source_reports?select=id,supplier_id,attachment_name&id=eq.${encodeURIComponent(reportId)}&limit=1`
    );
    const visible = Array.isArray(visibleRows) ? visibleRows[0] : null;
    if (!visible || !SAFE_ATTACHMENT_NAME.test(visible.attachment_name || '')) {
      return sendJson(res, 404, { error: 'NOT_AVAILABLE' });
    }

    const [reviewRows, originalRows] = await Promise.all([
      pgrstService(
        config,
        `supplier_source_reports?select=content_sha256,byte_size&id=eq.${encodeURIComponent(visible.id)}&supplier_id=eq.${encodeURIComponent(visible.supplier_id)}&attachment_name=eq.${encodeURIComponent(visible.attachment_name)}&revoked_at=is.null&limit=1`
      ),
      pgrstService(
        config,
        `email_ingestion_queue?select=storage_path&id=eq.${encodeURIComponent(visible.id)}&detected_supplier_id=eq.${encodeURIComponent(visible.supplier_id)}&attachment_name=eq.${encodeURIComponent(visible.attachment_name)}&status=eq.PROCESSED&limit=1`
      ),
    ]);
    const review = Array.isArray(reviewRows) ? reviewRows[0] : null;
    const original = Array.isArray(originalRows) ? originalRows[0] : null;
    if (!review || !original?.storage_path) {
      return sendJson(res, 404, { error: 'NOT_AVAILABLE' });
    }

    const bytes = await readStorageObjectBuffer(config, 'supplier-inbox', original.storage_path);
    if (!bytes || bytes.length !== Number(review.byte_size) || sha256Hex(bytes) !== String(review.content_sha256).toLowerCase()) {
      return sendJson(res, 404, { error: 'NOT_AVAILABLE' });
    }

    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': bytes.length,
      'Content-Disposition': `attachment; filename="${visible.attachment_name}"`,
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(bytes);
  } catch {
    return sendJson(res, 503, { error: 'UNAVAILABLE' });
  }
}

export async function handleReviewSupplierSourceReport(req, res, session, config) {
  if (req.method !== 'POST') return sendJson(res, 405, { error: 'METHOD_NOT_ALLOWED' });
  if (!session?.userId) return sendJson(res, 401, { error: 'AUTHENTICATION_REQUIRED' });

  let input;
  try {
    input = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { error: 'INVALID_REQUEST' });
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return sendJson(res, 400, { error: 'INVALID_REQUEST' });
  }

  try {
    const allowed = await pgrstAsUser(config, session, 'rpc/can_view_supplier_source_reports', {
      method: 'POST',
      body: {},
    });
    if (!allowed) return sendJson(res, 403, { error: 'ACCESS_DENIED' });

    if (input.action === 'list') {
      const offset = input.offset ?? 0;
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > 100_000) {
        return sendJson(res, 400, { error: 'INVALID_REQUEST' });
      }
      const rows = await pgrstService(
        config,
        `email_ingestion_queue?select=id,detected_supplier_id,detected_supplier_name,attachment_name,report_date,received_at&status=eq.PROCESSED&detected_supplier_id=not.is.null&storage_path=not.is.null&attachment_name=ilike.*.xlsx&order=received_at.desc,id.asc&offset=${offset}&limit=100`
      );
      const list = Array.isArray(rows) ? rows : [];
      const ids = [...new Set(list.map((r) => r.detected_supplier_id).filter(Boolean))];
      const suppliers = ids.length
        ? await pgrstService(config, `suppliers?select=id,name&id=in.(${ids.map(encodeURIComponent).join(',')})`)
        : [];
      const names = new Map((suppliers || []).map((s) => [s.id, s.name]));
      return sendJson(res, 200, {
        reports: list
          .filter((r) => SAFE_ATTACHMENT_NAME.test(r.attachment_name || ''))
          .map((r) => ({
            id: r.id,
            detected_supplier_id: r.detected_supplier_id,
            detected_supplier_name: r.detected_supplier_name,
            canonical_supplier_name: names.get(r.detected_supplier_id) ?? null,
            attachment_name: r.attachment_name,
            report_date: r.report_date,
            received_at: r.received_at,
          })),
        has_more: list.length === 100,
      });
    }

    if (!input.report_id || !UUID_PATTERN.test(input.report_id) || !['inspect', 'publish'].includes(input.action ?? '')) {
      return sendJson(res, 400, { error: 'INVALID_REQUEST' });
    }

    const sourceRows = await pgrstService(
      config,
      `email_ingestion_queue?select=id,detected_supplier_id,detected_supplier_name,attachment_name,report_date,received_at,storage_path&id=eq.${encodeURIComponent(input.report_id)}&status=eq.PROCESSED&limit=1`
    );
    const source = Array.isArray(sourceRows) ? sourceRows[0] : null;
    if (!source?.detected_supplier_id || !source.storage_path || !SAFE_ATTACHMENT_NAME.test(source.attachment_name || '')) {
      return sendJson(res, 404, { error: 'NOT_AVAILABLE' });
    }

    if (input.action === 'publish') {
      const review = input.review;
      if (NOT_FOR_USE.test(source.attachment_name)) return sendJson(res, 409, { error: 'FILE_NOT_FOR_USE' });
      if (!review || review.content !== true || review.supplier_and_date !== true || review.suitable !== true) {
        return sendJson(res, 400, { error: 'REVIEW_REQUIRED' });
      }
      const supplierRows = await pgrstService(
        config,
        `suppliers?select=name&id=eq.${encodeURIComponent(source.detected_supplier_id)}&limit=1`
      );
      const supplier = Array.isArray(supplierRows) ? supplierRows[0] : null;
      if (!nameKey(source.detected_supplier_name) || nameKey(source.detected_supplier_name) !== nameKey(supplier?.name)) {
        return sendJson(res, 409, { error: 'SUPPLIER_MISMATCH' });
      }
      if (
        review.supplier_id !== source.detected_supplier_id ||
        review.canonical_supplier_name !== supplier?.name ||
        review.detected_supplier_name !== source.detected_supplier_name ||
        review.report_date !== source.report_date ||
        review.received_at !== source.received_at ||
        review.attachment_name !== source.attachment_name
      ) {
        return sendJson(res, 409, { error: 'METADATA_CHANGED' });
      }
    }

    const buffer = await readStorageObjectBuffer(config, 'supplier-inbox', source.storage_path);
    if (!buffer || buffer.length < 1 || buffer.length > MAX_WORKBOOK_BYTES) {
      return sendJson(res, 404, { error: 'NOT_AVAILABLE' });
    }

    if (input.action === 'inspect') {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': buffer.length,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(buffer);
      return;
    }

    if (!input.digest || !/^[a-f0-9]{64}$/.test(input.digest)) {
      return sendJson(res, 400, { error: 'INVALID_REQUEST' });
    }
    const digest = sha256Hex(buffer);
    if (digest !== input.digest) {
      return sendJson(res, 409, { error: 'FILE_CHANGED' });
    }

    const result = await pgrstService(config, 'rpc/register_reviewed_supplier_source', {
      method: 'POST',
      body: {
        p_actor_auth_id: session.authUserId || session.userId,
        p_review: {
          ...input.review,
          report_id: source.id,
          storage_path: source.storage_path,
          digest,
          size: buffer.length,
        },
      },
    });
    if (result === 'ACCESS_DENIED') return sendJson(res, 403, { error: result });
    if (result !== 'REGISTERED') return sendJson(res, 409, { error: result || 'REVIEW_CHANGED' });
    return sendJson(res, 200, { status: 'REGISTERED' });
  } catch {
    return sendJson(res, 503, { error: 'UNAVAILABLE' });
  }
}
