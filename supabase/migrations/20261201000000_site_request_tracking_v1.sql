-- Visibility-only tracking for authorised members of the request's assigned site.
-- Existing PO read/write policies, approver assignments and notifications are untouched.
CREATE FUNCTION public.get_site_request_tracking_v1(
    p_site_ids uuid[] DEFAULT NULL,
    p_request_id uuid DEFAULT NULL,
    p_query text DEFAULT NULL,
    p_offset integer DEFAULT 0
)
RETURNS TABLE (
    id uuid,
    display_id text,
    site_id uuid,
    site_name text,
    request_date timestamptz,
    status text
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
    SELECT p.id, p.display_id, p.site_id, s.name, p.request_date, p.status
    FROM public.po_requests AS p
    JOIN public.sites AS s ON s.id = p.site_id
    WHERE p.status IN ('PENDING_APPROVAL', 'ESCALATED')
      AND (
          (p_request_id IS NOT NULL AND p.id = p_request_id)
          OR (p_request_id IS NULL AND p.site_id = ANY (p_site_ids))
      )
      AND EXISTS (
          SELECT 1
          FROM public.users AS u
          WHERE u.auth_user_id = auth.uid()
            AND u.status = 'APPROVED'
            AND p.site_id::text = ANY (u.site_ids)
            AND EXISTS (
                SELECT 1
                FROM public.roles AS r
                WHERE (
                    r.id = u.role_id
                    OR EXISTS (
                        SELECT 1 FROM public.user_roles AS ur
                        WHERE ur.user_id = u.id AND ur.role_id = r.id
                    )
                )
                AND 'view_all_requests' = ANY (r.permissions)
            )
      )
      AND (
          p_request_id IS NOT NULL
          OR p_query IS NULL
          OR strpos(lower(COALESCE(p.display_id, '')), lower(left(btrim(p_query), 80))) > 0
          OR strpos(lower(s.name), lower(left(btrim(p_query), 80))) > 0
      )
    ORDER BY p.request_date DESC NULLS LAST, p.id DESC
    LIMIT CASE WHEN p_request_id IS NULL THEN 26 ELSE 1 END
    OFFSET CASE WHEN p_request_id IS NULL THEN greatest(COALESCE(p_offset, 0), 0) ELSE 0 END;
$function$;

REVOKE ALL ON FUNCTION public.get_site_request_tracking_v1(uuid[], uuid, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_site_request_tracking_v1(uuid[], uuid, text, integer) TO authenticated;

COMMENT ON FUNCTION public.get_site_request_tracking_v1(uuid[], uuid, text, integer) IS
    'Read-only masked tracking: approved linked user, assigned site, existing general request view permission, submitted approval states only.';
