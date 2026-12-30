-- 009: shorten old 4-digit truck codes to the 3-digit form used for new trucks (SK0003/26 -> SK003/26).
-- Also rewrites the codes inside audit-log notes and labels, so search and history match the new codes.
-- Safe to run twice: a second run finds nothing to change.
BEGIN;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.couriers o
    JOIN public.couriers n ON n.courier_code = 'SK' || substr(o.courier_code, 4)
    WHERE o.courier_code ~ '^SK0[0-9]{3}/[0-9]{2}$'
  ) THEN
    RAISE EXCEPTION 'A 3-digit truck code already exists for an old 4-digit code. Nothing was changed.';
  END IF;
END $$;

UPDATE public.couriers
SET courier_code = 'SK' || substr(courier_code, 4)
WHERE courier_code ~ '^SK0[0-9]{3}/[0-9]{2}$';

UPDATE public.status_history
SET note = regexp_replace(note, 'SK0([0-9]{3}/[0-9]{2})', 'SK\1', 'g')
WHERE note ~ 'SK0[0-9]{3}/[0-9]{2}';

UPDATE public.status_history
SET entity_label = regexp_replace(entity_label, 'SK0([0-9]{3}/[0-9]{2})', 'SK\1', 'g')
WHERE entity_label ~ 'SK0[0-9]{3}/[0-9]{2}';

COMMIT;
