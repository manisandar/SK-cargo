-- 008: convert packages saved the old way (qty x kg per piece) to the package model. Run after 007.
-- Safe to run again: it only touches rows that still have qty > 1.
--
-- Old "Shirts · 10 pcs · 1 kg each" becomes ONE package (qty 1) holding one item line
-- "Shirts · 10 x 1 kg". The package keeps its received weight (weight_kg is not changed).
-- Box / truck entries of that package: all pieces -> the whole package; some pieces -> that many
-- pieces of the item line. Then entries that hold every line are folded back into one whole package.

BEGIN;

SELECT set_config('sk_cargo.trusted_rpc', '1', true);

CREATE TEMP TABLE _conv ON COMMIT DROP AS
SELECT
  pi.id AS item_id,
  pi.qty AS old_qty,
  gen_random_uuid() AS line_id,
  COALESCE(NULLIF(btrim(pi.item_name), ''), '') AS line_name,
  CASE
    WHEN COALESCE(pi.weight_per_piece_kg, 0) > 0 THEN pi.weight_per_piece_kg
    WHEN pi.qty > 0 AND COALESCE(pi.weight_kg, 0) > 0 THEN ROUND(pi.weight_kg / pi.qty, 2)
    ELSE NULL
  END AS per_piece
FROM public.parcel_items pi
WHERE pi.qty > 1;

-- Links first (they need the old qty)
UPDATE public.box_items bi
SET content_id = CASE WHEN bi.qty >= c.old_qty THEN NULL ELSE c.line_id END,
    qty = CASE WHEN bi.qty >= c.old_qty THEN 1 ELSE bi.qty END
FROM _conv c
WHERE bi.parcel_item_id = c.item_id AND bi.content_id IS NULL;

UPDATE public.courier_loose_items li
SET content_id = CASE WHEN li.qty >= c.old_qty THEN NULL ELSE c.line_id END,
    qty = CASE WHEN li.qty >= c.old_qty THEN 1 ELSE li.qty END
FROM _conv c
WHERE li.parcel_item_id = c.item_id AND li.content_id IS NULL;

-- Then the packages
UPDATE public.parcel_items pi
SET contents = jsonb_build_array(jsonb_build_object(
      'id', c.line_id,
      'name', c.line_name,
      'qty', c.old_qty,
      'weight_per_piece_kg', c.per_piece
    )),
    qty = 1,
    weight_per_piece_kg = COALESCE(pi.weight_kg, 0)
FROM _conv c
WHERE pi.id = c.item_id;

-- Single-piece packages: kg per piece = package kg (kept equal for older screens)
UPDATE public.parcel_items
SET weight_per_piece_kg = COALESCE(weight_kg, 0)
WHERE qty = 1 AND weight_per_piece_kg IS DISTINCT FROM COALESCE(weight_kg, 0)
  AND id NOT IN (SELECT item_id FROM _conv);

-- Fold entries that now hold every item line into one whole-package entry
SELECT public._consolidate_package(l.kind, l.container_id, l.parcel_item_id)
FROM (SELECT DISTINCT kind, container_id, parcel_item_id FROM public.v_links WHERE parcel_item_id IN (SELECT item_id FROM _conv)) l;

-- Parcel totals count packages now
UPDATE public.parcels p
SET total_qty = t.n, total_weight_kg = t.kg
FROM (
  SELECT parcel_id, COUNT(*)::int AS n, ROUND(COALESCE(SUM(weight_kg), 0), 2) AS kg
  FROM public.parcel_items GROUP BY parcel_id
) t
WHERE t.parcel_id = p.id AND (p.total_qty IS DISTINCT FROM t.n OR p.total_weight_kg IS DISTINCT FROM t.kg);

-- Statuses from the new model (writes a history row only where a status really changes)
SELECT public._recompute_parcel_statuses(ARRAY(SELECT id FROM public.parcels), 'Converted to package model');

COMMIT;
