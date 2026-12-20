CREATE FUNCTION public.get_catalogue_last_ordered(p_site_ids uuid[])
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_object_agg(receipt.item_id, receipt.last_ordered_at), '{}'::jsonb)
  FROM (
    SELECT line.item_id, max((delivery.date AT TIME ZONE 'Australia/Sydney')::date) AS last_ordered_at
    FROM public.po_requests AS request
    JOIN public.po_lines AS line ON line.po_request_id = request.id
    JOIN public.deliveries AS delivery ON delivery.po_request_id = request.id
    JOIN public.delivery_lines AS receipt_line
      ON receipt_line.delivery_id = delivery.id AND receipt_line.po_line_id = line.id
    WHERE request.site_id = ANY(p_site_ids)
      AND request.status IN ('RECEIVED', 'CLOSED')
      AND line.item_id IS NOT NULL
      AND line.quantity_ordered > 0
      AND line.quantity_received >= line.quantity_ordered
      AND receipt_line.quantity > 0
      AND delivery.date IS NOT NULL
      AND lower(btrim(coalesce(delivery.docket_number, ''))) NOT LIKE 'admin-force-%'
    GROUP BY line.item_id
  ) AS receipt;
$$;

REVOKE ALL ON FUNCTION public.get_catalogue_last_ordered(uuid[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.get_catalogue_last_ordered(uuid[]) TO authenticated;
