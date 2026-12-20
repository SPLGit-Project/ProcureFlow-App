import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import PageHeader from './PageHeader.tsx';
import { useApp } from '../context/AppContext.tsx';
import { supabase } from '../lib/supabaseClient.ts';

interface Candidate {
  id: string;
  detected_supplier_id: string;
  detected_supplier_name: string | null;
  canonical_supplier_name: string | null;
  attachment_name: string;
  report_date: string | null;
  received_at: string;
}

const normalName = (name: string | null) => (name ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const isBlocked = (candidate: Candidate) => !normalName(candidate.detected_supplier_name) ||
  normalName(candidate.detected_supplier_name) !== normalName(candidate.canonical_supplier_name) ||
  /(?:^|[^a-z0-9])do[\s._-]*not[\s._-]*use(?:[^a-z0-9]|$)/i.test(candidate.attachment_name);

export default function SupplierSourceReview() {
  const { currentUser, hasPermission } = useApp();
  const canReview = currentUser?.role === 'ADMIN'
    && (currentUser.realRole ?? currentUser.role) === 'ADMIN' && hasPermission('view_reports');
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [offset, setOffset] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [selected, setSelected] = useState<Candidate | null>(null);
  const [digest, setDigest] = useState('');
  const [contentChecked, setContentChecked] = useState(false);
  const [metadataChecked, setMetadataChecked] = useState(false);
  const [suitableChecked, setSuitableChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    if (!canReview) return;
    let cancelled = false;
    setMessage('');
    void supabase.functions.invoke('review-supplier-source-report', { body: { action: 'list', offset } })
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) setMessage('Supplier files could not be loaded.');
        else { setCandidates(data?.reports ?? []); setHasMore(data?.has_more === true); }
      });
    return () => { cancelled = true; };
  }, [canReview, offset, currentUser?.id]);

  async function inspect(candidate: Candidate) {
    setSelected(null); setDigest(''); setContentChecked(false); setMetadataChecked(false); setSuitableChecked(false); setMessage(''); setBusy(true);
    try {
      const { data, error } = await supabase.functions.invoke<Blob>('review-supplier-source-report', {
        body: { action: 'inspect', report_id: candidate.id },
      });
      if (error || !(data instanceof Blob)) throw new Error('Cannot download');
      const buffer = await data.arrayBuffer();
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', buffer)), b => b.toString(16).padStart(2, '0')).join('');
      const url = URL.createObjectURL(data);
      const anchor = document.createElement('a');
      anchor.href = url; anchor.download = candidate.attachment_name; anchor.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
      setSelected(candidate); setDigest(hash);
    } catch {
      setMessage('The workbook could not be opened for review.');
    } finally { setBusy(false); }
  }

  async function publish() {
    if (!selected || !digest || !contentChecked || !metadataChecked || !suitableChecked || isBlocked(selected)) return;
    setBusy(true); setMessage('');
    try {
      const { error } = await supabase.functions.invoke('review-supplier-source-report', {
        body: { action: 'publish', report_id: selected.id, digest, review: {
          supplier_id: selected.detected_supplier_id, canonical_supplier_name: selected.canonical_supplier_name,
          detected_supplier_name: selected.detected_supplier_name, report_date: selected.report_date,
          received_at: selected.received_at, attachment_name: selected.attachment_name,
          content: contentChecked, supplier_and_date: metadataChecked, suitable: suitableChecked,
        } },
      });
      if (error) throw error;
      setMessage('The reviewed workbook is now available in Supplier Source Files.');
      setSelected(null); setDigest(''); setContentChecked(false); setMetadataChecked(false); setSuitableChecked(false);
    } catch {
      setMessage('The workbook could not be published. It may have changed or already been published.');
    } finally { setBusy(false); }
  }

  if (!canReview) return <p role="alert" className="p-8">Supplier source review is restricted to approved administrators.</p>;
  return (
    <div className="space-y-4 pb-20">
      <Link to="/reports/supplier-source-files" className="text-sm font-semibold text-blue-700 dark:text-blue-300">Back to Supplier Source Files</Link>
      <PageHeader title="Review supplier files" subtitle="Inspect an original workbook before making it available." />
      <p className="text-sm">Open the workbook and review all sheets, hidden content and external links. Publish it only when its contents are suitable for the administrator audience.</p>
      {message && <p role="status" className="text-sm">{message}</p>}
      {selected && (
        <section className="rounded-xl border border-gray-200 p-4 dark:border-gray-800">
          <p className="font-semibold break-all">{selected.attachment_name}</p>
          <p className="text-sm">Assigned supplier: {selected.canonical_supplier_name || 'Unknown'} · Detected supplier: {selected.detected_supplier_name || 'Unknown'}</p>
          <p className="text-sm">Report date: {selected.report_date || 'Unknown'} · Received: {selected.received_at}</p>
          {isBlocked(selected) && <p role="alert" className="text-sm text-red-700">Publication blocked: supplier names do not match, a supplier is unknown, or the filename says DO NOT USE. Resolve the source record first.</p>}
          <label className="mt-3 flex items-start gap-2 text-sm">
            <input type="checkbox" checked={contentChecked} onChange={event => setContentChecked(event.target.checked)} />
            I inspected this workbook, including hidden sheets, links and unrelated or sensitive content.
          </label>
          <label className="mt-3 flex items-start gap-2 text-sm">
            <input type="checkbox" checked={metadataChecked} onChange={event => setMetadataChecked(event.target.checked)} />
            I verified the supplier and report date shown above against the workbook, including any unknown date.
          </label>
          <label className="mt-3 flex items-start gap-2 text-sm">
            <input type="checkbox" checked={suitableChecked} onChange={event => setSuitableChecked(event.target.checked)} />
            The workbook is suitable for use and does not contain a do-not-use warning.
          </label>
          <button type="button" disabled={!contentChecked || !metadataChecked || !suitableChecked || isBlocked(selected) || busy} onClick={() => void publish()} className="mt-3 rounded-lg bg-blue-700 px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">Publish reviewed file</button>
        </section>
      )}
      <ul className="divide-y divide-gray-200 rounded-xl border border-gray-200 dark:divide-gray-800 dark:border-gray-800">
        {candidates.map(candidate => (
          <li key={candidate.id} className="flex flex-wrap justify-between gap-3 p-4">
            <div><p className="font-semibold break-all">{candidate.attachment_name}</p>
              <p className="text-sm">Assigned: {candidate.canonical_supplier_name || 'Unknown'} · Detected: {candidate.detected_supplier_name || 'Unknown'} · Report date: {candidate.report_date || 'Unknown'} · Received: {candidate.received_at}</p></div>
            <button type="button" disabled={busy} onClick={() => void inspect(candidate)} className="rounded-lg border border-gray-300 px-3 py-2 text-sm font-semibold disabled:opacity-50">Download for review</button>
          </li>
        ))}
      </ul>
      <div className="flex gap-3">
        <button type="button" disabled={offset === 0 || busy} onClick={() => setOffset(Math.max(0, offset - 100))} className="rounded-lg border px-3 py-2 text-sm disabled:opacity-50">Previous</button>
        <button type="button" disabled={!hasMore || busy} onClick={() => setOffset(offset + 100)} className="rounded-lg border px-3 py-2 text-sm disabled:opacity-50">Next</button>
      </div>
    </div>
  );
}
