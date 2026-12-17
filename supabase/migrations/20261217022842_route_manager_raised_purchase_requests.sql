-- A site manager cannot decide their own request. Assign their configured
-- intermediate approver on entry into pending, independently of the SLA switch.
-- There is no migration-time scan or backfill.
CREATE FUNCTION private.manager_request_alternate_v1(p_po public.po_requests)
RETURNS public.users
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE
    v_workflow public.site_approval_workflows%ROWTYPE;
    v_alternate public.users%ROWTYPE;
BEGIN
    SELECT w.* INTO v_workflow
    FROM public.site_approval_workflows AS w
    WHERE w.site_id = p_po.site_id AND w.is_active
      AND w.approval_manager_id = p_po.requester_id
    FOR SHARE;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;

    SELECT u.* INTO v_alternate
    FROM public.po_escalation_stage_routes AS r
    JOIN public.users AS u ON u.id = r.intermediate_approver_id
    JOIN auth.users AS identity ON identity.id = u.auth_user_id
    WHERE r.site_id = p_po.site_id
      AND r.final_approver_id = v_workflow.escalation_manager_id
      AND u.id <> p_po.requester_id
      AND u.status = 'APPROVED'
      AND p_po.site_id::text = ANY (u.site_ids)
      AND NULLIF(pg_catalog.btrim(u.name), '') IS NOT NULL
      AND EXISTS (
          SELECT 1
          FROM public.roles AS role
          CROSS JOIN LATERAL (
              SELECT pg_catalog.to_jsonb(role) -> 'max_approval_limit' AS value
          ) AS configured_limit
          WHERE (role.id = u.role_id OR EXISTS (
              SELECT 1 FROM public.user_roles AS ur
              WHERE ur.user_id = u.id AND ur.role_id = role.id
          ))
          AND CASE
              WHEN role.id = 'ADMIN' THEN true
              WHEN 'approve_requests' = ANY (role.permissions)
                   AND pg_catalog.jsonb_typeof(configured_limit.value) = 'number'
              THEN configured_limit.value::numeric = 0
                   OR (configured_limit.value::numeric > 0 AND p_po.total_amount <= configured_limit.value::numeric)
              ELSE false
          END
      )
    FOR SHARE OF r, u;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'The site approval manager raised this request, but no eligible alternate is configured for this site'
            USING ERRCODE = '22023';
    END IF;
    RETURN v_alternate;
END;
$function$;

REVOKE ALL ON FUNCTION private.manager_request_alternate_v1(public.po_requests) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.assign_manager_request_on_entry_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
    v_alternate public.users%ROWTYPE;
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.approval_escalation_stage IS NOT NULL
       AND NEW.requester_id IS DISTINCT FROM OLD.requester_id
    THEN
        RAISE EXCEPTION 'The requester of a staged request is read-only' USING ERRCODE = '42501';
    END IF;

    IF NEW.status <> 'PENDING_APPROVAL'
       OR (TG_OP = 'UPDATE' AND OLD.status = 'PENDING_APPROVAL'
           AND NEW.site_id IS NOT DISTINCT FROM OLD.site_id
           AND NEW.requester_id IS NOT DISTINCT FROM OLD.requester_id)
    THEN
        RETURN NEW;
    END IF;

    v_alternate := private.manager_request_alternate_v1(NEW);
    IF v_alternate.id IS NOT NULL THEN
        -- The existing atomic create function can run as its owner. Bind this
        -- additional routing action to the actual approved requester and site.
        IF NOT EXISTS (
            SELECT 1 FROM public.users AS requester
            WHERE requester.id = NEW.requester_id AND requester.auth_user_id IS NOT NULL
              AND requester.status = 'APPROVED' AND NEW.site_id::text = ANY (requester.site_ids)
              AND (
                  requester.auth_user_id = auth.uid()
                  OR (TG_OP = 'UPDATE' AND OLD.status = 'DRAFT'
                      AND OLD.requester_id = NEW.requester_id AND OLD.site_id = NEW.site_id
                      AND public.is_admin())
              )
        ) THEN
            RAISE EXCEPTION 'This manager request must be submitted by its requester or an authorised draft administrator'
                USING ERRCODE = '42501';
        END IF;
        NEW.assigned_approver_id := v_alternate.id;
        NEW.approval_escalation_stage := 'INTERMEDIATE';
        NEW.approval_escalation_assignee_name := v_alternate.name;
        NEW.escalated_at := NULL;
    END IF;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.assign_manager_request_on_entry_v1() FROM PUBLIC, anon, authenticated, service_role;

-- PostgreSQL invokes triggers of the same kind in name order. The existing
-- stage guard sees the caller's fields first. Only this trigger chooses the
-- initial assignment, and the existing pending-entry trigger owns the clock.
CREATE TRIGGER route_manager_request_on_entry_v1
    BEFORE INSERT OR UPDATE ON public.po_requests
    FOR EACH ROW EXECUTE FUNCTION private.assign_manager_request_on_entry_v1();

-- A normal authenticated submission can create a protected in-app receipt only
-- from the trusted database owner and a matching recorded in-app stage notice.
-- Preserve the original recipient checks for scheduled claims and all updates.
CREATE OR REPLACE FUNCTION public.guard_po_stage_notice_recipient_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE
    v_owner name := pg_catalog.pg_get_userbyid(
        (SELECT c.relowner FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.po_escalation_stage_notices'::regclass)
    );
BEGIN
    IF TG_OP = 'UPDATE' AND OLD.po_stage_recipient_auth_id IS NOT NULL THEN
        IF NEW.po_stage_recipient_auth_id IS DISTINCT FROM OLD.po_stage_recipient_auth_id
           OR NEW.user_id IS DISTINCT FROM OLD.user_id
        THEN
            RAISE EXCEPTION 'Staged notification recipient is immutable' USING ERRCODE = '42501';
        END IF;
    ELSIF NEW.po_stage_recipient_auth_id IS NOT NULL THEN
        IF TG_OP <> 'INSERT' OR current_user <> v_owner THEN
            RAISE EXCEPTION 'Staged notifications can only be recorded by trusted routing' USING ERRCODE = '42501';
        END IF;
        IF auth.uid() IS NOT NULL AND NOT EXISTS (
            SELECT 1
            FROM public.po_escalation_stage_notices AS notice
            JOIN public.po_requests AS po ON po.id = notice.po_id
            JOIN public.users AS recipient ON recipient.id = notice.recipient_id
            WHERE notice.stage = 'INTERMEDIATE' AND notice.channel = 'IN_APP'
              AND notice.created_at = NEW.created_at
              AND NEW.action_url = '/requests/' || notice.po_id::text
              AND po.status = 'PENDING_APPROVAL' AND po.approval_escalation_stage = notice.stage
              AND po.assigned_approver_id = recipient.id AND po.requester_id <> recipient.id
              AND recipient.id = NEW.user_id AND recipient.auth_user_id = NEW.po_stage_recipient_auth_id
        ) THEN
            RAISE EXCEPTION 'The in-app notification must match its recorded assignment' USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END;
$function$;

CREATE FUNCTION private.record_manager_request_notice_v1(p_po public.po_requests)
RETURNS void
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE
    v_auth_id uuid;
    v_created_at timestamptz := pg_catalog.clock_timestamp();
BEGIN
    SELECT u.auth_user_id INTO STRICT v_auth_id FROM public.users AS u WHERE u.id = p_po.assigned_approver_id;

    INSERT INTO public.po_escalation_stage_notices (po_id, stage, channel, recipient_id, delivery_status, created_at)
    VALUES (p_po.id, 'INTERMEDIATE', 'IN_APP', p_po.assigned_approver_id, 'DELIVERED', v_created_at)
    ON CONFLICT (po_id, stage, channel) DO NOTHING;

    IF FOUND THEN
        INSERT INTO public.user_notifications (
            user_id, po_stage_recipient_auth_id, title, message, category, severity, is_read, action_url, created_at
        ) VALUES (
            p_po.assigned_approver_id, v_auth_id, 'PO approval required: ' || COALESCE(p_po.display_id, p_po.id::text),
            'This purchase request was raised by the site approval manager and is waiting for your decision.',
            'APPROVAL', 'WARNING', false, '/requests/' || p_po.id::text, v_created_at
        );
    END IF;
END;
$function$;

REVOKE ALL ON FUNCTION private.record_manager_request_notice_v1(public.po_requests) FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION private.notify_manager_request_on_entry_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
    IF NEW.status = 'PENDING_APPROVAL' AND NEW.approval_escalation_stage = 'INTERMEDIATE'
       AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'PENDING_APPROVAL'
            OR NEW.site_id IS DISTINCT FROM OLD.site_id OR NEW.requester_id IS DISTINCT FROM OLD.requester_id)
    THEN
        PERFORM private.record_manager_request_notice_v1(NEW);
    END IF;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION private.notify_manager_request_on_entry_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER notify_manager_request_on_entry_v1
    AFTER INSERT OR UPDATE ON public.po_requests
    FOR EACH ROW EXECUTE FUNCTION private.notify_manager_request_on_entry_v1();

-- For an explicitly selected, already-pending request, an authorised database
-- operator can verify all four identities and route it once. No API role can
-- execute this function, and its update passes through the usual stage guard
-- and system audit trigger. It keeps the recorded pending time and cutoff.
CREATE FUNCTION private.repair_manager_raised_po_v1(
    p_po_id uuid, p_site_id uuid, p_requester_id uuid, p_expected_approver_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE
    v_po public.po_requests%ROWTYPE;
    v_alternate public.users%ROWTYPE;
BEGIN
    IF auth.uid() IS NOT NULL OR p_expected_approver_id IS NULL THEN
        RETURN false;
    END IF;

    SELECT po.* INTO v_po
    FROM public.po_requests AS po
    WHERE po.id = p_po_id AND po.site_id = p_site_id AND po.requester_id = p_requester_id
      AND po.status = 'PENDING_APPROVAL' AND po.approval_escalation_stage IS NULL
      AND po.assigned_approver_id IS NULL AND po.escalated_at IS NULL
    FOR UPDATE;
    IF NOT FOUND THEN
        RETURN false;
    END IF;

    v_alternate := private.manager_request_alternate_v1(v_po);
    IF v_alternate.id IS DISTINCT FROM p_expected_approver_id THEN
        RETURN false;
    END IF;

    UPDATE public.po_requests
    SET assigned_approver_id = v_alternate.id,
        approval_escalation_stage = 'INTERMEDIATE',
        approval_escalation_assignee_name = v_alternate.name,
        updated_at = pg_catalog.clock_timestamp()
    WHERE id = v_po.id
    RETURNING * INTO v_po;

    PERFORM private.record_manager_request_notice_v1(v_po);
    RETURN true;
END;
$function$;

REVOKE ALL ON FUNCTION private.repair_manager_raised_po_v1(uuid, uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
