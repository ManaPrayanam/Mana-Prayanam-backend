ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS start_otp text;
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS vehicle_type text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'rides_vehicle_type_check'
  ) THEN
    ALTER TABLE public.rides
      ADD CONSTRAINT rides_vehicle_type_check
      CHECK (vehicle_type IS NULL OR vehicle_type IN ('bike', 'auto'));
  END IF;
END $$;

UPDATE public.rides
  SET start_otp = LPAD((FLOOR(RANDOM() * 9000) + 1000)::int::text, 4, '0')
  WHERE start_otp IS NULL;
