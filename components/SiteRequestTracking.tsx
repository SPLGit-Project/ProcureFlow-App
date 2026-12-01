import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { getSiteTrackingRows, SITE_TRACKING_PAGE_SIZE, type SiteTrackingRow } from '../services/siteRequestTrackingService.ts';

const statusLabel = (row: SiteTrackingRow) => row.status === 'ESCALATED' ? 'Escalated' : 'Pending approval';
const dateLabel = (row: SiteTrackingRow) => {
  if (!row.request_date) return 'Not recorded';
  const date = new Date(row.request_date);
  return Number.isNaN(date.valueOf()) ? 'Not recorded' : date.toLocaleDateString('en-AU');
};

type Result = { key: string; rows: SiteTrackingRow[]; error?: true };

export function SiteRequestTracking({
  userId, siteIds, visibleRequestIds, query,
}: {
  userId: string;
  siteIds: string[];
  visibleRequestIds: Set<string>;
  query: string;
}) {
  const selectedKey = [...new Set(siteIds)].sort().join(',');
  const [expanded, setExpanded] = useState(true);
  const [page, setPage] = useState({ scope: '', offset: 0 });
  const [refresh, setRefresh] = useState(0);
  const search = query.trim();
  const scope = JSON.stringify([userId, selectedKey, search]);
  const offset = page.scope === scope ? page.offset : 0;
  const key = JSON.stringify([scope, offset, refresh, expanded]);
  const [result, setResult] = useState<Result | null>(null);
  const current = result?.key === key ? result : null;

  useEffect(() => {
    if (!expanded || !selectedKey) return;
    const controller = new AbortController();
    // Debounce the shared Requests page search field, and ignore stale responses.
    const timeout = window.setTimeout(() => {
      void getSiteTrackingRows({ siteIds: selectedKey.split(','), query: search, offset }, controller.signal)
        .then(rows => {
          if (!controller.signal.aborted) setResult({ key, rows });
        }, () => {
          if (!controller.signal.aborted) setResult({ key, rows: [], error: true });
        });
    }, 180);
    return () => { window.clearTimeout(timeout); controller.abort(); };
  }, [expanded, key, offset, search, selectedKey]);

  if (!selectedKey) return null;
  const rows = current?.rows.slice(0, SITE_TRACKING_PAGE_SIZE).filter(row => !visibleRequestIds.has(row.id)) ?? [];
  const hasNext = (current?.rows.length ?? 0) > SITE_TRACKING_PAGE_SIZE;
  if (expanded && current && !current.error && rows.length === 0 && !hasNext && offset === 0 && !search) return null;

  return (
    <section aria-label="Site request tracking" className="shrink-0 border-b border-default bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)} className="font-semibold text-primary">
          {expanded ? 'Hide' : 'Show'} site request tracking
        </button>
        {expanded && <button type="button" onClick={() => setRefresh(value => value + 1)} className="text-sm text-primary underline">Refresh tracking</button>}
      </div>
      {expanded && <>
        <p className="mb-2 text-xs text-secondary">Read-only pending and escalated requests for your selected sites. Search by request number or site.</p>
        {!current && <p role="status" className="text-sm text-secondary">Loading site requests…</p>}
        {current?.error && <p role="status" className="text-sm text-secondary">Site tracking is unavailable. Use Refresh tracking to try again.</p>}
        {current && !current.error && rows.length === 0 && <p className="text-sm text-secondary">No additional requests on this page.</p>}
        {rows.length > 0 && <ul className="max-h-44 divide-y divide-default overflow-auto">
          {rows.map(row => <li key={row.id} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2 text-sm">
            <Link className="font-semibold text-primary underline" to={`/requests/${row.id}`}>{row.display_id || 'Open request'}</Link>
            <span>{row.site_name}</span><span>{statusLabel(row)}</span><span>{dateLabel(row)}</span>
          </li>)}
        </ul>}
        {(offset > 0 || hasNext) && <div className="mt-2 flex gap-4 text-sm">
          <button type="button" disabled={offset === 0 || !current} onClick={() => setPage({ scope, offset: Math.max(0, offset - SITE_TRACKING_PAGE_SIZE) })}>Previous</button>
          <button type="button" disabled={!hasNext || !current} onClick={() => setPage({ scope, offset: offset + SITE_TRACKING_PAGE_SIZE })}>Next</button>
        </div>}
      </>}
    </section>
  );
}

export function SiteRequestTrackingDetail({ userId, requestId }: { userId: string; requestId: string }) {
  const [refresh, setRefresh] = useState(0);
  const key = JSON.stringify([userId, requestId, refresh]);
  const [result, setResult] = useState<Result | null>(null);
  const current = result?.key === key ? result : null;
  useEffect(() => {
    const controller = new AbortController();
    void getSiteTrackingRows({ requestId }, controller.signal).then(rows => {
      if (!controller.signal.aborted) setResult({ key, rows });
    }, () => {
      if (!controller.signal.aborted) setResult({ key, rows: [], error: true });
    });
    return () => controller.abort();
  }, [key, requestId]);

  if (!current) return <p role="status" className="p-8 text-primary">Loading purchase request…</p>;
  if (current.error) return (
    <div className="p-8 text-primary">
      <p role="status">Request tracking is unavailable.</p>
      <button type="button" className="underline" onClick={() => setRefresh(value => value + 1)}>Try again</button>
    </div>
  );
  const row = current.rows[0];
  if (!row) return <p className="p-8 text-primary">PO Not Found</p>;

  return (
    <section aria-label="Read-only purchase request" className="mx-auto max-w-2xl space-y-5 p-6 text-primary">
      <Link className="text-sm underline" to="/requests">Back to Requests</Link>
      <div className="rounded-2xl border border-default bg-surface p-5 shadow-sm">
        <p className="text-sm text-secondary">Site request tracking · Read only</p>
        <h1 className="mt-1 text-2xl font-semibold">{row.display_id || 'Purchase request'}</h1>
        <dl className="mt-5 grid gap-4 sm:grid-cols-3">
          <div><dt className="text-sm text-secondary">Site</dt><dd>{row.site_name}</dd></div>
          <div><dt className="text-sm text-secondary">Status</dt><dd>{statusLabel(row)}</dd></div>
          <div><dt className="text-sm text-secondary">Request date</dt><dd>{dateLabel(row)}</dd></div>
        </dl>
        <p className="mt-5 text-sm text-secondary">Only the assigned approver can action this request.</p>
      </div>
    </section>
  );
}
