-- 03_schema_grants.sql
-- Run inside target database (procureflow / procureflow_dev) AFTER restoring sanitized public schema.

GRANT USAGE ON SCHEMA public TO procureflow_anon, procureflow_authenticated, procureflow_service_role, procureflow_ro;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO procureflow_authenticated, procureflow_service_role;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO procureflow_anon, procureflow_ro;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO procureflow_authenticated, procureflow_service_role;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA public TO procureflow_authenticated, procureflow_service_role;

ALTER DEFAULT PRIVILEGES FOR ROLE procureflow_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO procureflow_authenticated, procureflow_service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE procureflow_owner IN SCHEMA public
  GRANT SELECT ON TABLES TO procureflow_ro;
ALTER DEFAULT PRIVILEGES FOR ROLE procureflow_owner IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO procureflow_authenticated, procureflow_service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE procureflow_owner IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO procureflow_authenticated, procureflow_service_role;

-- Re-assert least-privilege revocations on service-role-only / restricted tables & RPCs (PR #12-#35)
DO $$
BEGIN
  -- Tables completely restricted from authenticated & anon (service_role only)
  IF to_regclass('public.po_escalation_stage_decisions') IS NOT NULL THEN
    REVOKE ALL ON public.po_escalation_stage_decisions FROM PUBLIC, procureflow_anon, procureflow_authenticated;
  END IF;
  IF to_regclass('public.po_escalation_stage_notices') IS NOT NULL THEN
    REVOKE ALL ON public.po_escalation_stage_notices FROM PUBLIC, procureflow_anon, procureflow_authenticated;
  END IF;
  IF to_regclass('public.teams_approval_dispatch_claims') IS NOT NULL THEN
    REVOKE ALL ON public.teams_approval_dispatch_claims FROM PUBLIC, procureflow_anon, procureflow_authenticated;
  END IF;

  -- Tables that allow authenticated SELECT only (mutations via SECURITY DEFINER RPC or service_role)
  IF to_regclass('public.po_escalation_stage_routes') IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.po_escalation_stage_routes FROM PUBLIC, procureflow_anon, procureflow_authenticated;
    REVOKE ALL ON public.po_escalation_stage_routes FROM procureflow_anon;
  END IF;
  IF to_regclass('public.supplier_source_reports') IS NOT NULL THEN
    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.supplier_source_reports FROM PUBLIC, procureflow_anon, procureflow_authenticated;
    REVOKE ALL ON public.supplier_source_reports FROM procureflow_anon;
  END IF;

  -- Internal trigger & service-role-only functions
  IF to_regprocedure('public.capture_po_approval_entry_v1()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.capture_po_approval_entry_v1() FROM PUBLIC, procureflow_anon, procureflow_authenticated;
  END IF;
  IF to_regprocedure('public.claim_po_escalation_stage_v1(uuid, uuid, timestamp with time zone)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.claim_po_escalation_stage_v1(uuid, uuid, timestamp with time zone) FROM PUBLIC, procureflow_anon, procureflow_authenticated;
  END IF;
  IF to_regprocedure('public.guard_po_escalation_stage_write_v1()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.guard_po_escalation_stage_write_v1() FROM PUBLIC, procureflow_anon, procureflow_authenticated;
  END IF;
  IF to_regprocedure('public.guard_po_stage_notice_recipient_v1()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.guard_po_stage_notice_recipient_v1() FROM PUBLIC, procureflow_anon, procureflow_authenticated;
  END IF;
  IF to_regprocedure('public.register_reviewed_supplier_source(uuid, jsonb)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.register_reviewed_supplier_source(uuid, jsonb) FROM PUBLIC, procureflow_anon, procureflow_authenticated;
  END IF;
  IF to_regprocedure('public.stamp_po_escalation_route_activation_v1()') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.stamp_po_escalation_route_activation_v1() FROM PUBLIC, procureflow_anon, procureflow_authenticated;
  END IF;

  -- Mirror Supabase private schema grants for public RPC wrappers (Supplier Stock, Concur linking, SOH)
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'private') THEN
    REVOKE ALL ON SCHEMA private FROM PUBLIC, procureflow_anon;
    REVOKE ALL ON ALL FUNCTIONS IN SCHEMA private FROM PUBLIC, procureflow_anon, procureflow_authenticated;
    GRANT USAGE ON SCHEMA private TO procureflow_authenticated, procureflow_service_role;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA private TO procureflow_service_role;

    IF to_regprocedure('private.get_supplier_stock_allocations()') IS NOT NULL THEN
      GRANT EXECUTE ON FUNCTION private.get_supplier_stock_allocations() TO procureflow_authenticated;
    END IF;
    IF to_regprocedure('private.link_concur_po_number(uuid, text)') IS NOT NULL THEN
      GRANT EXECUTE ON FUNCTION private.link_concur_po_number(uuid, text) TO procureflow_authenticated;
    END IF;
    IF to_regprocedure('private.link_concur_request_number(uuid, text)') IS NOT NULL THEN
      GRANT EXECUTE ON FUNCTION private.link_concur_request_number(uuid, text) TO procureflow_authenticated;
    END IF;
    IF to_regprocedure('private.re_reserve_po_stock(uuid, text)') IS NOT NULL THEN
      GRANT EXECUTE ON FUNCTION private.re_reserve_po_stock(uuid, text) TO procureflow_authenticated;
    END IF;
    IF to_regprocedure('private.replace_stock_snapshot(uuid, text, jsonb, boolean)') IS NOT NULL THEN
      GRANT EXECUTE ON FUNCTION private.replace_stock_snapshot(uuid, text, jsonb, boolean) TO procureflow_authenticated;
    END IF;
  END IF;
END $$;
