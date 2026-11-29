BEGIN;

ALTER TABLE public."SlotSettings" ADD COLUMN "balanceDueHours" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE public."Booking" ADD COLUMN "balanceDueAt" TIMESTAMP(3);
CREATE INDEX "Booking_balanceDueAt_idx" ON public."Booking"("balanceDueAt");

DO $$
DECLARE
  namespace text;
BEGIN
  FOR namespace IN
    SELECT nspname FROM pg_namespace WHERE nspname ~ '^turf_[0-9a-f]{32}$'
  LOOP
    EXECUTE format('ALTER TABLE IF EXISTS %I."Booking" ADD COLUMN IF NOT EXISTS "balanceDueAt" TIMESTAMP(3)', namespace);
    IF to_regclass(format('%I."Booking"', namespace)) IS NOT NULL THEN
      EXECUTE format('CREATE INDEX IF NOT EXISTS "Booking_balanceDueAt_idx" ON %I."Booking"("balanceDueAt")', namespace);
    END IF;
  END LOOP;
END;
$$;

ALTER FUNCTION public.provision_turf_dashboard(text) RENAME TO provision_turf_dashboard_with_email;

CREATE FUNCTION public.provision_turf_dashboard(turf_id text)
RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  namespace text;
BEGIN
  namespace := public.provision_turf_dashboard_with_email(turf_id);
  IF NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = to_regclass(format('%I."Booking"', namespace))
      AND attname = 'balanceDueAt' AND NOT attisdropped
  ) THEN
    EXECUTE format('ALTER TABLE %I."Booking" ADD COLUMN "balanceDueAt" TIMESTAMP(3)', namespace);
    EXECUTE format('CREATE INDEX "Booking_balanceDueAt_idx" ON %I."Booking"("balanceDueAt")', namespace);
  END IF;
  RETURN namespace;
END;
$$;

COMMIT;
