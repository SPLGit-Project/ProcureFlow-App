-- Opt-in only. This migration creates no routes and assigns no users to them.
ALTER TABLE public.po_requests
    ADD COLUMN approval_escalation_stage text
        CHECK (approval_escalation_stage IN ('INTERMEDIATE', 'FINAL')),
    ADD COLUMN approval_escalation_assignee_name text,
    ADD COLUMN approval_pending_since timestamptz,
    ADD COLUMN approval_escalation_enabled_at timestamptz,
    ADD CONSTRAINT po_approval_escalation_stage_assignee_name_check
        CHECK ((approval_escalation_stage IS NULL) = (approval_escalation_assignee_name IS NULL));

COMMENT ON COLUMN public.po_requests.approval_pending_since IS
    'Database time of the most recent entry into pending approval. NULL on legacy rows without a recorded entry.';

COMMENT ON COLUMN public.po_requests.approval_escalation_enabled_at IS
    'Activation of the enabled site route visible when this request entered pending approval. NULL for held requests.';

CREATE TABLE public.po_escalation_stage_routes (
    site_id uuid PRIMARY KEY REFERENCES public.sites(id),
    intermediate_approver_id uuid NOT NULL REFERENCES public.users(id),
    final_approver_id uuid NOT NULL REFERENCES public.users(id),
    enabled boolean NOT NULL DEFAULT false,
    enabled_at timestamptz,
    CHECK (NOT enabled OR enabled_at IS NOT NULL),
    CHECK (intermediate_approver_id <> final_approver_id)
);

ALTER TABLE public.po_escalation_stage_routes ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.po_escalation_stage_routes FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.po_escalation_stage_routes TO service_role;

CREATE FUNCTION public.stamp_po_escalation_route_activation_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.enabled_at := CASE WHEN NEW.enabled THEN pg_catalog.clock_timestamp() END;
    ELSIF NEW.enabled AND NOT OLD.enabled THEN
        NEW.enabled_at := greatest(pg_catalog.clock_timestamp(), OLD.enabled_at + interval '1 microsecond');
    ELSE
        NEW.enabled_at := OLD.enabled_at;
    END IF;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.stamp_po_escalation_route_activation_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER stamp_po_escalation_route_activation_v1
    BEFORE INSERT OR UPDATE ON public.po_escalation_stage_routes
    FOR EACH ROW EXECUTE FUNCTION public.stamp_po_escalation_route_activation_v1();

-- Read only the site's enabled route from the pending-entry statement's snapshot.
-- The activation timestamp alone could admit orders written during an uncommitted enable.
CREATE FUNCTION public.capture_po_approval_entry_v1()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
    IF NEW.status = 'PENDING_APPROVAL'
       AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'PENDING_APPROVAL')
    THEN
        SELECT entry.pending_since, r.enabled_at
        INTO NEW.approval_pending_since, NEW.approval_escalation_enabled_at
        FROM (SELECT pg_catalog.clock_timestamp() AS pending_since) AS entry
        LEFT JOIN public.po_escalation_stage_routes AS r
          ON r.site_id = NEW.site_id AND r.enabled AND r.enabled_at <= entry.pending_since;
    ELSIF TG_OP = 'INSERT' THEN
        NEW.approval_pending_since := NULL;
        NEW.approval_escalation_enabled_at := NULL;
    ELSE
        NEW.approval_pending_since := OLD.approval_pending_since;
        NEW.approval_escalation_enabled_at := CASE
            WHEN NEW.site_id IS NOT DISTINCT FROM OLD.site_id THEN OLD.approval_escalation_enabled_at
        END;
    END IF;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.capture_po_approval_entry_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER capture_po_approval_entry_v1
    BEFORE INSERT OR UPDATE ON public.po_requests
    FOR EACH ROW EXECUTE FUNCTION public.capture_po_approval_entry_v1();

-- This row records the true actor and authorizes only the corresponding
-- transition in the same transaction through the write guard below.
CREATE TABLE public.po_escalation_stage_decisions (
    po_id uuid PRIMARY KEY REFERENCES public.po_requests(id) ON DELETE CASCADE,
    actor_id uuid NOT NULL REFERENCES public.users(id),
    actor_auth_id uuid NOT NULL,
    decision text NOT NULL CHECK (decision IN ('APPROVED', 'REJECTED')),
    transaction_id xid8 NOT NULL DEFAULT pg_catalog.pg_current_xact_id()
);

ALTER TABLE public.po_escalation_stage_decisions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.po_escalation_stage_decisions FROM PUBLIC, anon, authenticated, service_role;

-- Keep stage delivery intents isolated from legacy outbox policies. Only the
-- claim RPC owner can write them, and no dispatcher is enabled by this migration.
CREATE TABLE public.po_escalation_stage_notices (
    po_id uuid NOT NULL REFERENCES public.po_requests(id) ON DELETE CASCADE,
    stage text NOT NULL CHECK (stage IN ('INTERMEDIATE', 'FINAL')),
    channel text NOT NULL CHECK (channel IN ('IN_APP', 'EMAIL', 'TEAMS')),
    recipient_id uuid NOT NULL REFERENCES public.users(id),
    delivery_status text NOT NULL CHECK (
        (channel = 'IN_APP' AND delivery_status = 'DELIVERED')
        OR (channel IN ('EMAIL', 'TEAMS') AND delivery_status = 'HELD')
    ),
    created_at timestamptz NOT NULL,
    PRIMARY KEY (po_id, stage, channel)
);

ALTER TABLE public.po_escalation_stage_notices ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.po_escalation_stage_notices FROM PUBLIC, anon, authenticated, service_role;

-- The current notification feed and realtime subscription filter on app
-- profile IDs. The verified Auth UUID provides the separate audience check.
ALTER TABLE public.user_notifications ADD COLUMN po_stage_recipient_auth_id uuid;

CREATE POLICY po_stage_notification_recipient_required ON public.user_notifications
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (po_stage_recipient_auth_id IS NULL OR po_stage_recipient_auth_id = auth.uid())
    WITH CHECK (po_stage_recipient_auth_id IS NULL OR po_stage_recipient_auth_id = auth.uid());

CREATE POLICY po_stage_notification_recipient_select ON public.user_notifications
    FOR SELECT TO authenticated
    USING (po_stage_recipient_auth_id = auth.uid());

CREATE POLICY po_stage_notification_recipient_update ON public.user_notifications
    FOR UPDATE TO authenticated
    USING (po_stage_recipient_auth_id = auth.uid())
    WITH CHECK (po_stage_recipient_auth_id = auth.uid());

CREATE FUNCTION public.guard_po_stage_notice_recipient_v1()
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
    ELSIF NEW.po_stage_recipient_auth_id IS NOT NULL
          AND (TG_OP <> 'INSERT' OR current_user <> v_owner OR auth.uid() IS NOT NULL)
    THEN
        RAISE EXCEPTION 'Staged notifications can only be recorded by the claim' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_po_stage_notice_recipient_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER guard_po_stage_notice_recipient_v1
    BEFORE INSERT OR UPDATE ON public.user_notifications
    FOR EACH ROW EXECUTE FUNCTION public.guard_po_stage_notice_recipient_v1();

-- RLS governs which rows a caller can target. The trigger also checks the
-- previous owner/state and protects handoff fields from alternate write paths.
CREATE FUNCTION public.guard_po_escalation_stage_write_v1()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE
    v_owner name := pg_catalog.pg_get_userbyid(
        (SELECT c.relowner FROM pg_catalog.pg_class AS c WHERE c.oid = 'public.po_escalation_stage_decisions'::regclass)
    );
    v_auth_id uuid := auth.uid();
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.approval_escalation_stage IS NOT NULL OR NEW.approval_escalation_assignee_name IS NOT NULL THEN
            RAISE EXCEPTION 'A new purchase order cannot start in an escalation stage' USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.status = 'PENDING_APPROVAL' AND OLD.status IS DISTINCT FROM 'PENDING_APPROVAL'
       AND OLD.approval_escalation_stage IS NOT NULL THEN
        RAISE EXCEPTION 'Previously staged requests require a separate reopen workflow' USING ERRCODE = '42501';
    END IF;

    IF NEW.approval_escalation_stage IS DISTINCT FROM OLD.approval_escalation_stage THEN
        IF current_user <> v_owner OR v_auth_id IS NOT NULL
           OR OLD.status IS DISTINCT FROM 'PENDING_APPROVAL'
           OR (OLD.approval_escalation_stage IS NOT NULL AND OLD.approval_escalation_stage <> 'INTERMEDIATE')
           OR NEW.approval_escalation_stage IS NULL
           OR NEW.assigned_approver_id IS NULL
           OR NULLIF(pg_catalog.btrim(NEW.approval_escalation_assignee_name), '') IS NULL
           OR NEW.site_id IS DISTINCT FROM OLD.site_id
           OR NEW.created_at IS DISTINCT FROM OLD.created_at
           OR (NEW.approval_escalation_stage = 'INTERMEDIATE' AND (OLD.approval_escalation_stage IS NOT NULL OR NEW.status <> 'PENDING_APPROVAL' OR NEW.escalated_at IS NOT NULL))
           OR (NEW.approval_escalation_stage = 'FINAL' AND (NEW.status <> 'ESCALATED' OR NEW.escalated_at IS NULL))
        THEN
            RAISE EXCEPTION 'Invalid escalation stage change' USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
    END IF;

    IF NEW.approval_escalation_assignee_name IS DISTINCT FROM OLD.approval_escalation_assignee_name THEN
        RAISE EXCEPTION 'Escalation assignee name is read-only' USING ERRCODE = '42501';
    END IF;

    IF OLD.approval_escalation_stage IS NULL THEN
        RETURN NEW;
    END IF;

    IF NEW.assigned_approver_id IS DISTINCT FROM OLD.assigned_approver_id
       OR NEW.escalated_at IS DISTINCT FROM OLD.escalated_at
       OR NEW.site_id IS DISTINCT FROM OLD.site_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at
    THEN
        RAISE EXCEPTION 'Escalation ownership and SLA fields are read-only' USING ERRCODE = '42501';
    END IF;

    IF OLD.status IN ('PENDING_APPROVAL', 'ESCALATED') AND NEW.status IS DISTINCT FROM OLD.status THEN
        IF NEW.status = 'CANCELLED' AND EXISTS (
            SELECT 1 FROM public.users AS requester
            WHERE requester.id = OLD.requester_id AND requester.auth_user_id = v_auth_id
        ) THEN
            RETURN NEW;
        END IF;

        IF current_user <> v_owner OR v_auth_id IS NULL THEN
            RAISE EXCEPTION 'Use the staged approval decision' USING ERRCODE = '42501';
        END IF;

        IF NOT EXISTS (
            SELECT 1
            FROM public.po_escalation_stage_decisions AS decision
            WHERE decision.po_id = OLD.id
              AND decision.actor_id = OLD.assigned_approver_id
              AND decision.actor_auth_id = v_auth_id
              AND decision.transaction_id = pg_catalog.pg_current_xact_id()
              AND ((decision.decision = 'APPROVED' AND NEW.status = 'APPROVED_PENDING_CONCUR_REQUEST')
                   OR (decision.decision = 'REJECTED' AND NEW.status = 'REJECTED'))
        ) THEN
            RAISE EXCEPTION 'Use the staged approval decision' USING ERRCODE = '42501';
        END IF;
    END IF;

    RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_po_escalation_stage_write_v1() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER guard_po_escalation_stage_write_v1
    BEFORE INSERT OR UPDATE ON public.po_requests
    FOR EACH ROW EXECUTE FUNCTION public.guard_po_escalation_stage_write_v1();

CREATE FUNCTION public.claim_po_escalation_stage_v1(p_po_id uuid, p_site_id uuid, p_checked_at timestamptz)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
    v_now timestamptz := least(p_checked_at, pg_catalog.statement_timestamp());
    v_po public.po_requests%ROWTYPE;
    v_route public.po_escalation_stage_routes%ROWTYPE;
    v_workflow public.site_approval_workflows%ROWTYPE;
    v_recipient public.users%ROWTYPE;
    v_stage text;
    v_recipient_id uuid;
    v_valid_assignees integer;
    v_title text;
    v_body text;
BEGIN
    SELECT * INTO v_po FROM public.po_requests AS p WHERE p.id = p_po_id FOR UPDATE;
    IF NOT FOUND OR v_po.site_id IS DISTINCT FROM p_site_id OR v_po.status IS DISTINCT FROM 'PENDING_APPROVAL'
       OR v_po.escalated_at IS NOT NULL OR v_po.approval_escalation_stage = 'FINAL'
       OR v_po.approval_pending_since IS NULL OR v_po.approval_pending_since >= v_now - interval '48 hours'
    THEN
        RETURN NULL;
    END IF;

    SELECT * INTO v_route
    FROM public.po_escalation_stage_routes AS r
    WHERE r.site_id = p_site_id AND r.enabled
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Escalation stage route is disabled or missing' USING ERRCODE = '22023';
    END IF;

    -- Recheck the active admission epoch after locking the route. Pausing and
    -- re-enabling a route holds work admitted by the preceding activation.
    IF v_route.enabled_at IS NULL OR v_po.approval_pending_since < v_route.enabled_at
       OR v_po.approval_escalation_enabled_at IS DISTINCT FROM v_route.enabled_at
    THEN
        RETURN NULL;
    END IF;

    SELECT * INTO v_workflow
    FROM public.site_approval_workflows AS w
    WHERE w.site_id = p_site_id AND w.is_active AND w.escalation_mode = 'AUTO'
    FOR SHARE;
    IF NOT FOUND OR v_workflow.escalation_sla_hours IS DISTINCT FROM 72
       OR v_workflow.escalation_manager_id IS DISTINCT FROM v_route.final_approver_id
       OR v_workflow.approval_manager_id IS NULL
       OR v_workflow.approval_manager_id IN (v_route.intermediate_approver_id, v_route.final_approver_id)
    THEN
        RAISE EXCEPTION 'Escalation stage route does not match the active workflow' USING ERRCODE = '22023';
    END IF;

    -- Validate both actors before making either handoff. A missing, inactive
    -- or out-of-scope profile cannot be substituted with a default recipient.
    PERFORM u.id
    FROM public.users AS u
    WHERE u.id IN (v_route.intermediate_approver_id, v_route.final_approver_id)
      AND u.status = 'APPROVED'
      AND u.auth_user_id IS NOT NULL
      AND p_site_id::text = ANY (u.site_ids)
      AND NULLIF(pg_catalog.btrim(u.email), '') IS NOT NULL
      AND NULLIF(pg_catalog.btrim(u.name), '') IS NOT NULL
    ORDER BY u.id
    FOR SHARE;
    GET DIAGNOSTICS v_valid_assignees = ROW_COUNT;
    IF v_valid_assignees <> 2 THEN
        RAISE EXCEPTION 'Escalation stage approvers are not both authorized for this site' USING ERRCODE = '22023';
    END IF;

    IF v_po.approval_pending_since < v_now - interval '72 hours' THEN
        v_stage := 'FINAL';
        v_recipient_id := v_route.final_approver_id;
    ELSIF v_po.approval_escalation_stage IS NULL THEN
        v_stage := 'INTERMEDIATE';
        v_recipient_id := v_route.intermediate_approver_id;
    ELSE
        RETURN NULL;
    END IF;

    IF v_po.requester_id IS NOT DISTINCT FROM v_recipient_id THEN
        RAISE EXCEPTION 'Escalation recipient is the order requester' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO STRICT v_recipient FROM public.users AS u WHERE u.id = v_recipient_id;

    UPDATE public.po_requests
    SET approval_escalation_stage = v_stage,
        assigned_approver_id = v_recipient_id,
        approval_escalation_assignee_name = v_recipient.name,
        status = CASE WHEN v_stage = 'FINAL' THEN 'ESCALATED' ELSE 'PENDING_APPROVAL' END,
        escalated_at = CASE WHEN v_stage = 'FINAL' THEN v_now ELSE NULL END,
        updated_at = v_now
    WHERE id = p_po_id;

    v_title := 'PO approval required: ' || COALESCE(v_po.display_id, v_po.id::text);
    v_body := 'A purchase request for ' || v_workflow.site_name || ' is waiting for your '
        || CASE WHEN v_stage = 'FINAL' THEN '72-hour escalation' ELSE '48-hour escalation' END
        || ' decision. Open the request in ProcureFlow.';

    -- In-app is an internal insert in the same transaction. Email and Teams
    -- intents remain held for the separately reviewed, stage-aware sender.
    INSERT INTO public.user_notifications (
        user_id, po_stage_recipient_auth_id, title, message, category, severity, is_read, action_url, created_at
    ) VALUES (
        v_recipient_id, v_recipient.auth_user_id, v_title, v_body, 'APPROVAL', 'WARNING', false,
        '/requests/' || p_po_id::text, v_now
    );

    INSERT INTO public.po_escalation_stage_notices (po_id, stage, channel, recipient_id, delivery_status, created_at)
    SELECT p_po_id, v_stage, transport.channel, v_recipient_id,
           CASE WHEN transport.channel = 'IN_APP' THEN 'DELIVERED' ELSE 'HELD' END, v_now
    FROM (VALUES ('IN_APP'), ('EMAIL'), ('TEAMS')) AS transport(channel);

    RETURN v_stage;
END;
$function$;

REVOKE ALL ON FUNCTION public.claim_po_escalation_stage_v1(uuid, uuid, timestamptz) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_po_escalation_stage_v1(uuid, uuid, timestamptz) TO service_role;

CREATE FUNCTION public.decide_staged_po_approval_v1(p_po_id uuid, p_approved boolean, p_comments text DEFAULT NULL)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
    v_auth_id uuid := auth.uid();
    v_now timestamptz := pg_catalog.statement_timestamp();
    v_po public.po_requests%ROWTYPE;
    v_actor public.users%ROWTYPE;
    v_route public.po_escalation_stage_routes%ROWTYPE;
    v_decision text := CASE WHEN p_approved THEN 'APPROVED' ELSE 'REJECTED' END;
    v_status text := CASE WHEN p_approved THEN 'APPROVED_PENDING_CONCUR_REQUEST' ELSE 'REJECTED' END;
    v_expires timestamptz := CASE WHEN p_approved THEN v_now + interval '48 hours' END;
BEGIN
    IF v_auth_id IS NULL OR p_approved IS NULL THEN
        RAISE EXCEPTION 'Staged approval is unavailable' USING ERRCODE = '42501';
    END IF;

    SELECT p.* INTO v_po
    FROM public.po_requests AS p
    JOIN public.users AS assigned ON assigned.id = p.assigned_approver_id
    WHERE p.id = p_po_id
      AND p.approval_escalation_stage IS NOT NULL
      AND assigned.auth_user_id = v_auth_id
      AND assigned.status = 'APPROVED'
      AND p.site_id::text = ANY (assigned.site_ids)
    FOR UPDATE OF p;
    IF NOT FOUND OR v_po.approval_escalation_stage IS NULL
       OR (v_po.approval_escalation_stage = 'INTERMEDIATE' AND v_po.status <> 'PENDING_APPROVAL')
       OR (v_po.approval_escalation_stage = 'FINAL' AND v_po.status <> 'ESCALATED')
       OR v_po.assigned_approver_id IS NULL OR v_po.assigned_approver_id IS NOT DISTINCT FROM v_po.requester_id
    THEN
        RAISE EXCEPTION 'Staged approval is unavailable' USING ERRCODE = '42501';
    END IF;

    -- Turning off new claims does not invalidate an existing assignment.
    -- The approved route identity still has to match that assignment.
    SELECT * INTO v_route FROM public.po_escalation_stage_routes AS r
    WHERE r.site_id = v_po.site_id
    FOR SHARE;
    IF NOT FOUND OR v_po.assigned_approver_id IS DISTINCT FROM (
        CASE WHEN v_po.approval_escalation_stage = 'INTERMEDIATE' THEN v_route.intermediate_approver_id
             ELSE v_route.final_approver_id END
    ) THEN
        RAISE EXCEPTION 'Staged approval is unavailable' USING ERRCODE = '42501';
    END IF;

    PERFORM w.site_id
    FROM public.site_approval_workflows AS w
    WHERE w.site_id = v_po.site_id AND w.is_active
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Staged approval is unavailable' USING ERRCODE = '42501';
    END IF;

    SELECT u.* INTO v_actor FROM public.users AS u
    WHERE u.id = v_po.assigned_approver_id AND u.auth_user_id = v_auth_id AND u.status = 'APPROVED'
      AND v_po.site_id::text = ANY (u.site_ids)
    FOR SHARE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'Staged approval is unavailable' USING ERRCODE = '42501';
    END IF;

    -- Admin authorization stays confined to the selected stage actor and site.
    -- Roles on older schemas may not have a financial limit. Only an explicit
    -- numeric zero grants unlimited authority to a nonadmin.
    IF NOT EXISTS (
        SELECT 1
        FROM public.roles AS r
        CROSS JOIN LATERAL (
            SELECT pg_catalog.to_jsonb(r) -> 'max_approval_limit' AS value
        ) AS configured_limit
        WHERE (r.id = v_actor.role_id OR EXISTS (
            SELECT 1 FROM public.user_roles AS ur
            WHERE ur.user_id = v_actor.id AND ur.role_id = r.id
        ))
        AND CASE
            WHEN r.id = 'ADMIN' THEN true
            WHEN 'approve_requests' = ANY (r.permissions)
                 AND pg_catalog.jsonb_typeof(configured_limit.value) = 'number'
            THEN configured_limit.value::numeric = 0
                 OR (configured_limit.value::numeric > 0 AND v_po.total_amount <= configured_limit.value::numeric)
            ELSE false
        END
    ) THEN
        RAISE EXCEPTION 'Approval permission or financial authority is insufficient' USING ERRCODE = '42501';
    END IF;

    IF p_approved THEN
        PERFORM private.assert_reservation_capacity(p_po_id);
    END IF;

    INSERT INTO public.po_escalation_stage_decisions (po_id, actor_id, actor_auth_id, decision)
    VALUES (p_po_id, v_actor.id, v_auth_id, v_decision);

    UPDATE public.po_requests
    SET status = v_status, approved_at = CASE WHEN p_approved THEN v_now END,
        reservation_expires_at = v_expires, updated_at = v_now,
        rejection_reason = CASE WHEN p_approved THEN NULL ELSE NULLIF(pg_catalog.btrim(p_comments), '') END
    WHERE id = p_po_id;

    INSERT INTO public.po_approvals (po_request_id, approver_id, approver_name, action, date, comments)
    VALUES (p_po_id, v_actor.id, v_actor.name, v_decision, v_now, p_comments);

    RETURN pg_catalog.jsonb_build_object('status', v_status, 'approved_at', CASE WHEN p_approved THEN v_now END, 'reservation_expires_at', v_expires);
END;
$function$;

REVOKE ALL ON FUNCTION public.decide_staged_po_approval_v1(uuid, boolean, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.decide_staged_po_approval_v1(uuid, boolean, text) TO authenticated;
