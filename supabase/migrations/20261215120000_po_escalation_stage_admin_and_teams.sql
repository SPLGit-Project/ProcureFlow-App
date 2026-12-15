-- 20261215120000_po_escalation_stage_admin_and_teams.sql
-- Enables Admin UI visibility and management of 48h intermediate & 72h final
-- PO escalation routes across all sites, unlocks live Teams Approval Bot
-- delivery tracking on po_escalation_stage_notices, and activates staged
-- escalation across all 11 sites (epoch-fenced for new POs only).

-- 1. Allow authenticated approved users to read staged escalation routes in Admin UI
GRANT SELECT ON public.po_escalation_stage_routes TO authenticated;

DROP POLICY IF EXISTS po_escalation_stage_routes_authenticated_select ON public.po_escalation_stage_routes;
CREATE POLICY po_escalation_stage_routes_authenticated_select
    ON public.po_escalation_stage_routes
    FOR SELECT
    TO authenticated
    USING (
        EXISTS (
            SELECT 1
            FROM public.users AS u
            WHERE u.auth_user_id = auth.uid()
              AND u.status = 'APPROVED'
        )
    );

-- 2. Admin-only SECURITY DEFINER RPC to update per-site 48h/72h approvers & activation
CREATE OR REPLACE FUNCTION public.update_po_escalation_stage_route_v1(
    p_site_id uuid,
    p_intermediate_approver_id uuid,
    p_final_approver_id uuid,
    p_enabled boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $function$
DECLARE
    v_actor public.users%ROWTYPE;
    v_workflow public.site_approval_workflows%ROWTYPE;
    v_intermediate public.users%ROWTYPE;
    v_final public.users%ROWTYPE;
    v_route public.po_escalation_stage_routes%ROWTYPE;
BEGIN
    SELECT u.*
    INTO v_actor
    FROM public.users AS u
    WHERE u.auth_user_id = auth.uid()
      AND u.status = 'APPROVED'
      AND upper(coalesce(u.role, '')) = 'ADMIN'
    LIMIT 1;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Only approved system administrators can update escalation stage routes'
            USING ERRCODE = '42501';
    END IF;

    IF p_site_id IS NULL OR p_intermediate_approver_id IS NULL OR p_final_approver_id IS NULL OR p_enabled IS NULL THEN
        RAISE EXCEPTION 'Site, 48h approver, 72h approver, and enabled state are all required'
            USING ERRCODE = '22023';
    END IF;

    IF p_intermediate_approver_id = p_final_approver_id THEN
        RAISE EXCEPTION '48-hour intermediate approver and 72-hour final approver must be different users'
            USING ERRCODE = '22023';
    END IF;

    SELECT w.*
    INTO v_workflow
    FROM public.site_approval_workflows AS w
    WHERE w.site_id = p_site_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Site approval workflow not found for site %', p_site_id
            USING ERRCODE = '22023';
    END IF;

    IF v_workflow.approval_manager_id IS NOT NULL
       AND v_workflow.approval_manager_id IN (p_intermediate_approver_id, p_final_approver_id)
    THEN
        RAISE EXCEPTION 'Escalation approvers must be different from the primary Site Approval Manager'
            USING ERRCODE = '22023';
    END IF;

    SELECT u.*
    INTO v_intermediate
    FROM public.users AS u
    WHERE u.id = p_intermediate_approver_id
      AND u.status = 'APPROVED'
      AND u.auth_user_id IS NOT NULL
      AND p_site_id::text = ANY (u.site_ids)
      AND NULLIF(pg_catalog.btrim(u.email), '') IS NOT NULL
      AND NULLIF(pg_catalog.btrim(u.name), '') IS NOT NULL;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Selected 48-hour intermediate approver is not an approved user with access to this site'
            USING ERRCODE = '22023';
    END IF;

    SELECT u.*
    INTO v_final
    FROM public.users AS u
    WHERE u.id = p_final_approver_id
      AND u.status = 'APPROVED'
      AND u.auth_user_id IS NOT NULL
      AND p_site_id::text = ANY (u.site_ids)
      AND NULLIF(pg_catalog.btrim(u.email), '') IS NOT NULL
      AND NULLIF(pg_catalog.btrim(u.name), '') IS NOT NULL;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Selected 72-hour final approver is not an approved user with access to this site'
            USING ERRCODE = '22023';
    END IF;

    INSERT INTO public.po_escalation_stage_routes (
        site_id, intermediate_approver_id, final_approver_id, enabled
    ) VALUES (
        p_site_id, p_intermediate_approver_id, p_final_approver_id, p_enabled
    )
    ON CONFLICT (site_id) DO UPDATE
    SET intermediate_approver_id = EXCLUDED.intermediate_approver_id,
        final_approver_id = EXCLUDED.final_approver_id,
        enabled = EXCLUDED.enabled
    RETURNING * INTO v_route;

    IF v_workflow.escalation_manager_id IS DISTINCT FROM p_final_approver_id
       OR v_workflow.escalation_manager_name IS DISTINCT FROM v_final.name
       OR v_workflow.escalation_manager_email IS DISTINCT FROM v_final.email
    THEN
        UPDATE public.site_approval_workflows
        SET escalation_manager_id = p_final_approver_id,
            escalation_manager_name = v_final.name,
            escalation_manager_email = v_final.email,
            updated_at = pg_catalog.clock_timestamp()
        WHERE site_id = p_site_id;
    END IF;

    RETURN jsonb_build_object(
        'site_id', v_route.site_id,
        'intermediate_approver_id', v_route.intermediate_approver_id,
        'intermediate_approver_name', v_intermediate.name,
        'intermediate_approver_email', v_intermediate.email,
        'final_approver_id', v_route.final_approver_id,
        'final_approver_name', v_final.name,
        'final_approver_email', v_final.email,
        'enabled', v_route.enabled,
        'enabled_at', v_route.enabled_at
    );
END;
$function$;

REVOKE ALL ON FUNCTION public.update_po_escalation_stage_route_v1(uuid, uuid, uuid, boolean)
    FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.update_po_escalation_stage_route_v1(uuid, uuid, uuid, boolean)
    TO authenticated, service_role;

-- 3. Allow TEAMS and EMAIL delivery statuses to transition from HELD -> DELIVERED / FAILED / SKIPPED
DO $$
DECLARE
    v_constraint_name text;
BEGIN
    SELECT c.conname
    INTO v_constraint_name
    FROM pg_constraint AS c
    WHERE c.conrelid = 'public.po_escalation_stage_notices'::regclass
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) LIKE '%delivery_status%';

    IF v_constraint_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE public.po_escalation_stage_notices DROP CONSTRAINT %I', v_constraint_name);
    END IF;
END $$;

ALTER TABLE public.po_escalation_stage_notices
    ADD CONSTRAINT po_escalation_stage_notices_delivery_status_check
    CHECK (
        (channel = 'IN_APP' AND delivery_status = 'DELIVERED')
        OR (channel IN ('EMAIL', 'TEAMS') AND delivery_status IN ('HELD', 'DELIVERED', 'FAILED', 'SKIPPED'))
    );

ALTER TABLE public.po_escalation_stage_notices
    ADD COLUMN IF NOT EXISTS delivered_at timestamptz,
    ADD COLUMN IF NOT EXISTS delivery_error text;

GRANT SELECT, UPDATE ON public.po_escalation_stage_notices TO service_role;

-- 4. Enable 48h/72h staged escalation across all 11 sites (epoch-fenced for new POs only)
UPDATE public.po_escalation_stage_routes
SET enabled = true
WHERE enabled = false;
