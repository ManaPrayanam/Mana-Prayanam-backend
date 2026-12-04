-- Coupons: server-owned fares (quotes), coupon rules, and per-ride redemptions.

-- Every fare quote the server gives a rider is saved for a short time, so booking
-- uses the server's own price instead of a number sent by the app.
CREATE TABLE IF NOT EXISTS public.ride_quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rider_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  distance_km numeric(7, 1) NOT NULL CHECK (distance_km > 0),
  bike_fare_inr integer NOT NULL CHECK (bike_fare_inr > 0),
  auto_fare_inr integer NOT NULL CHECK (auto_fare_inr > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS ride_quotes_rider_idx ON public.ride_quotes(rider_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.coupons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL CHECK (code ~ '^[A-Z0-9_-]{2,32}$'),
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  description text NOT NULL DEFAULT '' CHECK (length(description) <= 200),
  discount_type text NOT NULL CHECK (discount_type IN ('percent', 'flat')),
  discount_value integer NOT NULL CHECK (discount_value > 0),
  max_discount_inr integer CHECK (max_discount_inr IS NULL OR max_discount_inr > 0),
  min_fare_inr integer NOT NULL DEFAULT 0 CHECK (min_fare_inr >= 0),
  vehicle_type text CHECK (vehicle_type IS NULL OR vehicle_type IN ('bike', 'auto')),
  first_ride_only boolean NOT NULL DEFAULT false,
  max_uses_total integer CHECK (max_uses_total IS NULL OR max_uses_total > 0),
  max_uses_per_user integer NOT NULL DEFAULT 1 CHECK (max_uses_per_user > 0),
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (discount_type <> 'percent' OR discount_value <= 100),
  CHECK (ends_at IS NULL OR ends_at > starts_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS coupons_code_key ON public.coupons(code);

-- 'reserved' when a ride is booked, 'used' when it completes, 'released' if cancelled
-- (released coupons can be used again).
CREATE TABLE IF NOT EXISTS public.coupon_redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  coupon_id uuid NOT NULL REFERENCES public.coupons(id),
  user_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  ride_id uuid NOT NULL UNIQUE REFERENCES public.rides(id) ON DELETE CASCADE,
  discount_inr integer NOT NULL CHECK (discount_inr >= 0),
  status text NOT NULL DEFAULT 'reserved' CHECK (status IN ('reserved', 'used', 'released')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS coupon_redemptions_coupon_idx ON public.coupon_redemptions(coupon_id) WHERE status <> 'released';
CREATE INDEX IF NOT EXISTS coupon_redemptions_user_idx ON public.coupon_redemptions(user_id, coupon_id) WHERE status <> 'released';

ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS fare_inr integer;
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS discount_inr integer NOT NULL DEFAULT 0;
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS payable_inr integer;
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS coupon_id uuid REFERENCES public.coupons(id);
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS payment_method text;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rides_payment_method_check') THEN
    ALTER TABLE public.rides
      ADD CONSTRAINT rides_payment_method_check
      CHECK (payment_method IS NULL OR payment_method IN ('cash', 'upi', 'card'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rides_fare_check') THEN
    ALTER TABLE public.rides
      ADD CONSTRAINT rides_fare_check
      CHECK (fare_inr IS NULL OR (fare_inr > 0 AND discount_inr >= 0 AND discount_inr <= fare_inr
        AND payable_inr = fare_inr - discount_inr));
  END IF;
END $$;

-- Launch coupons.
INSERT INTO public.coupons
  (code, title, description, discount_type, discount_value, max_discount_inr, min_fare_inr, vehicle_type, first_ride_only, max_uses_per_user)
VALUES
  ('FIRST50', '50% off your first ride', 'Up to ₹40 off. First ride only.', 'percent', 50, 40, 0, NULL, true, 1),
  ('BIKE20', '₹20 off bike rides', 'On bike rides of ₹60 or more.', 'flat', 20, NULL, 60, 'bike', false, 3)
ON CONFLICT (code) DO NOTHING;
