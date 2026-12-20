-- Preserve function signature and grants; align supplier identity and freshness with the client.
CREATE OR REPLACE FUNCTION private.stock_pool(p_item uuid, p_supplier uuid)
RETURNS TABLE(pool_key text, supplier_key text, supplier_sku text, snapshot_at timestamptz, baseline numeric, item_ids uuid[])
LANGUAGE sql STABLE SET search_path = '' AS $$
 WITH supplier AS (SELECT private.stock_supplier_key(name) AS key FROM public.suppliers WHERE id=p_supplier),
 ids AS (SELECT s.id FROM public.suppliers s,supplier t WHERE private.stock_supplier_key(s.name)=t.key),
 mapping AS (
   SELECT m.* FROM public.supplier_product_map m WHERE m.product_id=p_item
   AND m.supplier_id IN (SELECT id FROM ids) AND m.mapping_status='CONFIRMED'
   ORDER BY coalesce(m.manual_override,false) DESC, coalesce(m.match_priority,0) DESC, m.id LIMIT 1
 ), candidates AS (
   SELECT s.*, (private.stock_code(s.supplier_sku)<>'' AND private.stock_code(s.supplier_sku)=private.stock_code(m.supplier_sku)) AS exact_sku,
     (private.stock_code(s.product_name)=private.stock_code(i.name)) AS exact_name,
     private.stock_code(coalesce(nullif(s.customer_stock_code_raw,''),s.customer_stock_code_norm)) AS customer_code,
     (private.stock_code(coalesce(nullif(s.customer_stock_code_raw,''),s.customer_stock_code_norm)) <> '' AND
      private.stock_code(coalesce(nullif(s.customer_stock_code_raw,''),s.customer_stock_code_norm)) =
       private.stock_code(coalesce(nullif(btrim(m.supplier_customer_stock_code),''),i.sku))) AS exact_customer
   FROM public.stock_snapshots s, mapping m LEFT JOIN public.items i ON i.id=m.product_id
   WHERE s.supplier_id IN (SELECT id FROM ids)
   AND ((private.stock_code(s.supplier_sku)<>'' AND private.stock_code(s.supplier_sku) IN (private.stock_code(m.supplier_sku),private.stock_code(m.supplier_customer_stock_code),private.stock_code(i.sku)))
     OR (private.stock_code(s.customer_stock_code_raw)<>'' AND private.stock_code(s.customer_stock_code_raw) IN (private.stock_code(m.supplier_sku),private.stock_code(m.supplier_customer_stock_code),private.stock_code(i.sku)))
     OR (private.stock_code(s.customer_stock_code_norm)<>'' AND private.stock_code(s.customer_stock_code_norm) IN (private.stock_code(m.supplier_sku),private.stock_code(m.supplier_customer_stock_code),private.stock_code(i.sku))))
 ), sku_filtered AS (
   SELECT * FROM candidates WHERE NOT EXISTS(SELECT 1 FROM candidates WHERE exact_sku) OR exact_sku
 ), identified AS (
   SELECT * FROM sku_filtered WHERE NOT EXISTS(SELECT 1 FROM sku_filtered WHERE exact_customer) OR exact_customer
 ), dated AS (
   SELECT * FROM identified WHERE snapshot_date=(SELECT max(snapshot_date) FROM identified)
 ), filtered AS (
   SELECT * FROM dated WHERE NOT EXISTS(SELECT 1 FROM dated WHERE exact_name) OR exact_name
 ), snapshot AS (
   SELECT * FROM filtered ORDER BY snapshot_date DESC NULLS LAST,
     (CASE WHEN (SELECT key FROM supplier) LIKE '%ncc%' THEN stock_type='CUSTOM' ELSE false END) DESC NULLS LAST,id LIMIT 1
 ), members AS (
   SELECT m2.product_id, m2.supplier_sku,
     private.stock_code(coalesce(nullif(btrim(m2.supplier_customer_stock_code),''),i2.sku)) AS customer_code
   FROM public.supplier_product_map m2 LEFT JOIN public.items i2 ON i2.id=m2.product_id, snapshot s
   WHERE m2.supplier_id IN (SELECT id FROM ids) AND m2.mapping_status='CONFIRMED'
     AND private.stock_code(m2.supplier_sku)<>'' AND private.stock_code(m2.supplier_sku)=private.stock_code(s.supplier_sku)
 ), conflicts AS (
   SELECT (EXISTS(SELECT 1 FROM mapping WHERE private.stock_code(supplier_customer_stock_code) <> '')
       AND NOT EXISTS(SELECT 1 FROM sku_filtered WHERE exact_customer))
     OR (EXISTS(SELECT 1 FROM sku_filtered WHERE exact_customer)
       AND EXISTS(SELECT 1 FROM sku_filtered x WHERE x.customer_code='' AND x.snapshot_date >= (SELECT max(snapshot_date) FROM identified)))
     OR (NOT EXISTS(SELECT 1 FROM sku_filtered WHERE exact_customer) AND
       (SELECT count(DISTINCT customer_code) FROM dated WHERE customer_code <> '') > 1)
     -- A second customer identity on the same physical/fallback source SKU
     -- has unresolved pool membership; equal reported quantities do not prove sharing.
     OR EXISTS(SELECT 1 FROM public.stock_snapshots f, snapshot s, supplier t
       WHERE t.key NOT LIKE '%ncc%' AND f.supplier_id IN (SELECT id FROM ids)
       AND f.snapshot_date=s.snapshot_date
       AND private.stock_code(coalesce(nullif(btrim(f.source_supplier_sku),''),f.supplier_sku))=private.stock_code(coalesce(nullif(btrim(s.source_supplier_sku),''),s.supplier_sku))
       AND private.stock_code(coalesce(nullif(f.customer_stock_code_raw,''),f.customer_stock_code_norm))<>s.customer_code)
     OR EXISTS(SELECT 1 FROM members b, snapshot s, supplier t
       WHERE t.key NOT LIKE '%ncc%' AND b.product_id<>p_item
       AND (s.customer_code='' OR b.customer_code<>s.customer_code)
       AND (b.customer_code='' OR
         (SELECT count(DISTINCT private.stock_code(coalesce(nullif(btrim(e.source_supplier_sku),''),e.supplier_sku)))
          FROM public.stock_snapshots e
          WHERE e.supplier_id IN (SELECT id FROM ids) AND private.stock_code(e.supplier_sku)=private.stock_code(b.supplier_sku)
            AND private.stock_code(coalesce(nullif(e.customer_stock_code_raw,''),e.customer_stock_code_norm))=b.customer_code
            AND e.snapshot_date=(SELECT max(e2.snapshot_date) FROM public.stock_snapshots e2
              WHERE e2.supplier_id IN (SELECT id FROM ids) AND private.stock_code(e2.supplier_sku)=private.stock_code(b.supplier_sku)
                AND private.stock_code(coalesce(nullif(e2.customer_stock_code_raw,''),e2.customer_stock_code_norm))=b.customer_code)) <> 1
         OR EXISTS (SELECT 1 FROM public.stock_snapshots e
          WHERE e.supplier_id IN (SELECT id FROM ids) AND private.stock_code(e.supplier_sku)=private.stock_code(b.supplier_sku)
            AND private.stock_code(coalesce(nullif(e.customer_stock_code_raw,''),e.customer_stock_code_norm))=b.customer_code
            AND e.snapshot_date=(SELECT max(e2.snapshot_date) FROM public.stock_snapshots e2
              WHERE e2.supplier_id IN (SELECT id FROM ids) AND private.stock_code(e2.supplier_sku)=private.stock_code(b.supplier_sku)
                AND private.stock_code(coalesce(nullif(e2.customer_stock_code_raw,''),e2.customer_stock_code_norm))=b.customer_code)
            AND private.stock_code(coalesce(nullif(btrim(e.source_supplier_sku),''),e.supplier_sku))=private.stock_code(coalesce(nullif(btrim(s.source_supplier_sku),''),s.supplier_sku)))))
     OR EXISTS(SELECT 1 FROM dated f,snapshot s WHERE f.snapshot_date=s.snapshot_date
     AND ((SELECT key FROM supplier) NOT LIKE '%ncc%' OR coalesce(f.stock_type,'')=coalesce(s.stock_type,''))
     AND private.stock_code(coalesce(nullif(btrim(f.source_supplier_sku),''),f.supplier_sku))<>private.stock_code(coalesce(nullif(btrim(s.source_supplier_sku),''),s.supplier_sku)))
     OR (SELECT count(DISTINCT coalesce(f.available_qty,f.stock_on_hand,0))>1
       FROM public.stock_snapshots f,snapshot s,supplier t
       WHERE f.supplier_id IN(SELECT id FROM ids) AND f.snapshot_date=s.snapshot_date
       AND private.stock_code(coalesce(nullif(btrim(f.source_supplier_sku),''),f.supplier_sku))=private.stock_code(coalesce(nullif(btrim(s.source_supplier_sku),''),s.supplier_sku))
       AND private.stock_code(coalesce(nullif(f.customer_stock_code_raw,''),f.customer_stock_code_norm))=s.customer_code) AS conflicted
 )
 SELECT t.key||':'||private.stock_code(coalesce(nullif(btrim(s.source_supplier_sku),''),s.supplier_sku,m.supplier_sku,p_item::text))
     ||CASE WHEN t.key LIKE '%ncc%' AND coalesce(nullif(s.customer_stock_code_raw,''),nullif(s.customer_stock_code_norm,'')) IS NOT NULL THEN ':'||private.stock_code(coalesce(s.customer_stock_code_raw,s.customer_stock_code_norm,'')) ELSE '' END,
   t.key,coalesce(s.supplier_sku,m.supplier_sku),CASE WHEN c.conflicted THEN NULL ELSE s.snapshot_date END,
   CASE WHEN c.conflicted THEN 0 ELSE greatest(0,coalesce(s.available_qty,s.stock_on_hand,0)) * CASE WHEN m.pack_conversion_factor>0 THEN m.pack_conversion_factor ELSE 1 END END,
   ARRAY(SELECT DISTINCT m2.product_id FROM public.supplier_product_map m2 LEFT JOIN public.items i2 ON i2.id=m2.product_id
     WHERE m2.supplier_id IN (SELECT id FROM ids) AND m2.mapping_status='CONFIRMED'
       AND CASE WHEN t.key LIKE '%ncc%' THEN
         private.stock_code(coalesce(s.customer_stock_code_raw,s.customer_stock_code_norm))<>'' AND (private.stock_code(m2.supplier_customer_stock_code)=private.stock_code(coalesce(s.customer_stock_code_raw,s.customer_stock_code_norm))
           OR private.stock_code(m2.supplier_sku)=private.stock_code(coalesce(s.customer_stock_code_raw,s.customer_stock_code_norm))
           OR private.stock_code(i2.sku)=private.stock_code(coalesce(s.customer_stock_code_raw,s.customer_stock_code_norm)))
         ELSE private.stock_code(m2.supplier_sku)<>'' AND private.stock_code(m2.supplier_sku)=private.stock_code(s.supplier_sku) AND s.customer_code<>''
           AND private.stock_code(coalesce(nullif(btrim(m2.supplier_customer_stock_code),''),i2.sku))=s.customer_code END
     UNION SELECT p_item)
 FROM supplier t LEFT JOIN mapping m ON true LEFT JOIN snapshot s ON true CROSS JOIN conflicts c;
$$;
