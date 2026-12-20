-- Only the trusted edge function may register a digest it computed from storage.
-- All mutable database evidence is locked and checked in the insertion transaction.
create function public.register_reviewed_supplier_source(p_actor_auth_id uuid, p_review jsonb)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  q public.email_ingestion_queue%rowtype;
  actor public.users%rowtype;
  supplier public.suppliers%rowtype;
begin
  select * into actor from public.users
    where auth_user_id = p_actor_auth_id and role_id = 'ADMIN' and status = 'APPROVED'
    for share;
  if not found then return 'ACCESS_DENIED'; end if;
  select * into q from public.email_ingestion_queue where id = (p_review->>'report_id')::uuid for update;
  if not found then return 'REVIEW_CHANGED'; end if;
  select * into supplier from public.suppliers where id = q.detected_supplier_id for share;
  if not found then return 'REVIEW_CHANGED'; end if;
  if q.status is distinct from 'PROCESSED' or q.storage_path is distinct from p_review->>'storage_path'
    or q.detected_supplier_id::text is distinct from p_review->>'supplier_id'
    or q.detected_supplier_name is distinct from p_review->>'detected_supplier_name'
    or supplier.name is distinct from p_review->>'canonical_supplier_name'
    or q.attachment_name is distinct from p_review->>'attachment_name'
    or q.report_date::text is distinct from p_review->>'report_date'
    or q.received_at is distinct from (p_review->>'received_at')::timestamptz
    or nullif(trim(q.storage_path), '') is null
    or nullif(trim(supplier.name), '') is null
    or nullif(trim(q.detected_supplier_name), '') is null
    or lower(regexp_replace(trim(q.detected_supplier_name), '\s+', ' ', 'g')) <> lower(regexp_replace(trim(supplier.name), '\s+', ' ', 'g'))
    or q.attachment_name ~* '(^|[^a-z0-9])do[ ._-]*not[ ._-]*use([^a-z0-9]|$)'
    or p_review->'content' is distinct from 'true'::jsonb
    or p_review->'supplier_and_date' is distinct from 'true'::jsonb
    or p_review->'suitable' is distinct from 'true'::jsonb
    or coalesce(p_review->>'digest','') !~ '^[a-f0-9]{64}$'
    or coalesce((p_review->>'size')::integer, 0) not between 1 and 15000000
  then return 'REVIEW_CHANGED'; end if;
  insert into public.supplier_source_reports
    (id, supplier_id, supplier_name, attachment_name, report_date, received_at, content_sha256, byte_size, reviewed_at, reviewed_by, review_basis)
  values (q.id, supplier.id, supplier.name, q.attachment_name, q.report_date, q.received_at,
    p_review->>'digest', (p_review->>'size')::integer, now(), actor.id,
    'Administrator attested workbook inspection, supplier and date, and suitability for use');
  return 'REGISTERED';
exception when unique_violation then return 'ALREADY_REGISTERED';
end;
$$;
revoke all on function public.register_reviewed_supplier_source(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.register_reviewed_supplier_source(uuid, jsonb) to service_role;
