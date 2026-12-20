-- Reviewed originals remain in the supplier ingestion bucket.
-- Only inspected original workbooks are registered with their verified digests.
create table public.supplier_source_reports (
    id uuid primary key references public.email_ingestion_queue (id) on delete cascade,
    supplier_id uuid not null references public.suppliers (id),
    supplier_name text not null check (length(trim(supplier_name)) between 1 and 160),
    attachment_name text not null
        check (attachment_name ~* '^[A-Z0-9][A-Z0-9 ._()-]{0,149}[.]xlsx$'),
    report_date date,
    received_at timestamptz not null,
    content_sha256 text not null check (content_sha256 ~ '^[a-f0-9]{64}$'),
    byte_size integer not null check (byte_size between 1 and 15000000),
    reviewed_at timestamptz not null,
    reviewed_by uuid references public.users (id),
    review_basis text not null default 'Inspect source bytes and workbook structure',
    revoked_at timestamptz
);

revoke all on public.supplier_source_reports from public, anon, authenticated;
grant select (id, supplier_id, supplier_name, attachment_name, report_date, received_at)
    on public.supplier_source_reports to authenticated;
grant select, insert, update on public.supplier_source_reports to service_role;
alter table public.supplier_source_reports enable row level security;

create function public.can_view_supplier_source_reports()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
    select exists (
        select 1 from public.users u
        where u.auth_user_id = (select auth.uid())
            and u.status = 'APPROVED'
            and u.role_id = 'ADMIN'
    );
$$;

revoke all on function public.can_view_supplier_source_reports() from public, anon;
grant execute on function public.can_view_supplier_source_reports() to authenticated;

create policy supplier_source_reports_reviewed_admin_select
    on public.supplier_source_reports
    for select to authenticated
    using (revoked_at is null and (select public.can_view_supplier_source_reports()));

-- The 14 December HOST workbook was inspected against these exact bytes.
-- Seed only when the already-retained queue record matches the reviewed file.
-- Other environments and absent or changed queue records remain empty.
insert into public.supplier_source_reports
    (id, supplier_id, supplier_name, attachment_name, report_date, received_at,
     content_sha256, byte_size, reviewed_at, review_basis)
select q.id, q.detected_supplier_id, 'HOST Supplies', q.attachment_name,
       q.report_date, q.received_at,
       '51fff49fbea4d79259561569601b732fce3760630d667850e6fccb28e4bf709a',
       43863, now(), 'Inspected retained workbook and exact SHA-256 before release'
from public.email_ingestion_queue q
where q.id = 'ec5148dc-0732-4adb-aaa1-7ec0b187bd26'::uuid
  and q.detected_supplier_id = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'::uuid
  and q.attachment_name = 'HOST SOH REPORT - 14.12.2026.xlsx'
  and q.report_date = date '2026-12-14'
  and q.received_at = timestamptz '2026-12-13 22:36:14+00'
  and q.status = 'PROCESSED'
  and nullif(trim(q.storage_path), '') is not null;
