BEGIN;

CREATE TABLE public."SlotDiscount" (
    "groundId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "startHour" INTEGER NOT NULL,
    "startMinute" INTEGER NOT NULL,
    "durationMinutes" INTEGER NOT NULL,
    "percent" INTEGER CHECK ("percent" BETWEEN 1 AND 99),
    PRIMARY KEY ("groundId", "date", "startHour", "startMinute", "durationMinutes")
);

DO $$
DECLARE
  namespace text;
BEGIN
  FOR namespace IN SELECT nspname FROM pg_namespace WHERE nspname ~ '^turf_[0-9a-f]{32}$'
  LOOP
    EXECUTE format('CREATE TABLE IF NOT EXISTS %I."SlotDiscount" (LIKE public."SlotDiscount" INCLUDING ALL)', namespace);
  END LOOP;
END;
$$;

ALTER FUNCTION public.provision_turf_dashboard(text) RENAME TO provision_turf_dashboard_with_balance;

CREATE FUNCTION public.provision_turf_dashboard(turf_id text)
RETURNS text
LANGUAGE plpgsql
SET search_path = pg_catalog
AS $$
DECLARE
  namespace text;
BEGIN
  namespace := public.provision_turf_dashboard_with_balance(turf_id);
  IF to_regclass(format('%I."SlotDiscount"', namespace)) IS NULL THEN
    EXECUTE format('CREATE TABLE IF NOT EXISTS %I."SlotDiscount" (LIKE public."SlotDiscount" INCLUDING ALL)', namespace);
  END IF;
  RETURN namespace;
END;
$$;

COMMIT;
