import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import PageHeader from './PageHeader.tsx';
import { useApp } from '../context/AppContext.tsx';
import { supabase } from '../lib/supabaseClient.ts';

interface SourceReport {
    id: string;
    supplier_id: string;
    supplier_name: string;
    attachment_name: string;
    report_date: string | null;
    received_at: string;
}

export default function SupplierSourceReports() {
    const { currentUser, hasPermission } = useApp();
    const canView = currentUser?.role === 'ADMIN'
        && (currentUser.realRole ?? currentUser.role) === 'ADMIN'
        && hasPermission('view_reports');
    const [reports, setReports] = useState<SourceReport[]>([]);
    const [supplierId, setSupplierId] = useState('');
    const [loading, setLoading] = useState(true);
    const [downloading, setDownloading] = useState<string | null>(null);
    const [listError, setListError] = useState(false);
    const [downloadError, setDownloadError] = useState(false);

    useEffect(() => {
        if (!canView) {
            setReports([]);
            return;
        }
        const controller = new AbortController();
        setReports([]);
        setLoading(true);
        setListError(false);
        void (async () => {
            try {
                const pageSize = 500;
                const rows: SourceReport[] = [];
                for (let offset = 0; ; offset += pageSize) {
                    const { data, error } = await supabase.from('supplier_source_reports')
                        .select('id,supplier_id,supplier_name,attachment_name,report_date,received_at')
                        .order('received_at', { ascending: false })
                        .order('id')
                        .range(offset, offset + pageSize - 1)
                        .abortSignal(controller.signal);
                    if (error) throw error;
                    rows.push(...(data ?? []));
                    if (!data || data.length < pageSize) break;
                }
                if (!controller.signal.aborted) setReports(rows);
            } catch {
                if (!controller.signal.aborted) setListError(true);
            } finally {
                if (!controller.signal.aborted) setLoading(false);
            }
        })();
        return () => controller.abort();
    }, [canView, currentUser?.id]);

    const download = async (report: SourceReport) => {
        setDownloading(report.id);
        setDownloadError(false);
        try {
            const { data, error } = await supabase.functions.invoke<Blob>('download-supplier-source-report', {
                body: { report_id: report.id },
            });
            if (error || !(data instanceof Blob)) throw new Error('Download unavailable');
            const url = URL.createObjectURL(data);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = report.attachment_name;
            anchor.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
        } catch {
            setDownloadError(true);
        } finally {
            setDownloading(null);
        }
    };

    if (!canView) {
        return <p role="alert" className="p-8">Supplier source files are restricted to approved administrators.</p>;
    }

    const suppliers = [...new Map(reports.map(report => [report.supplier_id, report.supplier_name]))]
        .sort(([, first], [, second]) => first.localeCompare(second));
    const visibleReports = supplierId ? reports.filter(report => report.supplier_id === supplierId) : reports;

    return (
        <div className="flex-1 min-h-0 overflow-y-auto pb-20 md:pb-0 space-y-4">
            <Link to="/reports" className="inline-block text-sm font-semibold text-blue-700 dark:text-blue-300">Back to Reports</Link>
            <PageHeader title="Supplier Source Files" subtitle="Download reviewed originals from supplier ingestion." />
            <Link to="/reports/supplier-source-review" className="inline-block text-sm font-semibold text-blue-700 dark:text-blue-300">Review supplier files</Link>
            <section className="overflow-hidden rounded-xl border border-gray-200 bg-white dark:border-gray-800 dark:bg-nocturne">
                <div className="p-4">
                    <label className="block text-sm font-semibold" htmlFor="supplier-source-filter">Supplier</label>
                    <select id="supplier-source-filter" value={supplierId} onChange={event => setSupplierId(event.target.value)}
                        className="mt-1 rounded-lg border border-gray-300 px-3 py-2 text-sm dark:border-gray-700 dark:bg-nocturne">
                        <option value="">All suppliers</option>
                        {suppliers.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                    </select>
                </div>
                {loading && <p role="status" className="px-4 pb-4 text-sm">Loading supplier source files…</p>}
                {listError && <p role="alert" className="px-4 pb-4 text-sm">Supplier source files could not be loaded.</p>}
                {downloadError && <p role="alert" className="px-4 pb-4 text-sm">This file is unavailable. Check with your ProcureFlow administrator.</p>}
                {!loading && !listError && visibleReports.length === 0 && (
                    <p className="px-4 pb-4 text-sm">There are no reviewed supplier source files to download.</p>
                )}
                {visibleReports.length > 0 && (
                    <ul className="divide-y divide-gray-200 dark:divide-gray-800">
                        {visibleReports.map(report => (
                            <li key={report.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                                <div>
                                    <p className="font-semibold break-all">{report.attachment_name}</p>
                                    <p className="text-sm text-gray-600 dark:text-gray-300">
                                        {report.supplier_name} · {report.report_date ?? new Date(report.received_at).toLocaleDateString()}
                                    </p>
                                </div>
                                <button type="button" disabled={downloading !== null} onClick={() => void download(report)}
                                    aria-label={`Download ${report.attachment_name}`}
                                    className="rounded-lg border border-gray-300 px-3 py-2 text-sm font-semibold hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:hover:bg-gray-800">
                                    {downloading === report.id ? 'Downloading…' : 'Download XLSX'}
                                </button>
                            </li>
                        ))}
                    </ul>
                )}
            </section>
        </div>
    );
}
