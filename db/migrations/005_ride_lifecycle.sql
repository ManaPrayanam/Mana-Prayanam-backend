-- Ride lifecycle after booking: where the trip is, driver arrival, payment and ratings.

-- Pickup / drop coordinates (so the rider's ride screen can draw the map) and trip length.
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS pickup_lat double precision;
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS pickup_lng double precision;
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS drop_lat double precision;
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS drop_lng double precision;
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS distance_km numeric(7, 1);
-- Set when the driver taps "I've arrived" at the pickup.
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS arrived_at timestamptz;
-- Set when the rider confirms they paid (cash to the driver, or UPI).
ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS paid_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rides_coords_check') THEN
    ALTER TABLE public.rides ADD CONSTRAINT rides_coords_check CHECK (
      (pickup_lat IS NULL OR (pickup_lat BETWEEN -90 AND 90 AND pickup_lng BETWEEN -180 AND 180))
      AND (drop_lat IS NULL OR (drop_lat BETWEEN -90 AND 90 AND drop_lng BETWEEN -180 AND 180))
    );
  END IF;
END $$;

-- One rating per ride, from the rider, about the driver.
CREATE TABLE IF NOT EXISTS public.ride_ratings (
  ride_id uuid PRIMARY KEY REFERENCES public.rides(id) ON DELETE CASCADE,
  rider_id uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  driver_id uuid NOT NULL REFERENCES public.driver_profiles(user_id),
  stars smallint NOT NULL CHECK (stars BETWEEN 1 AND 5),
  tags text[] NOT NULL DEFAULT '{}',
  tip_inr integer NOT NULL DEFAULT 0 CHECK (tip_inr BETWEEN 0 AND 500),
  comment text NOT NULL DEFAULT '' CHECK (length(comment) <= 500),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ride_ratings_driver_idx ON public.ride_ratings(driver_id);
