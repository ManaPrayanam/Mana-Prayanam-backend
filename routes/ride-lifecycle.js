/**
 * After booking: everything the rider's ride screen shows, from real data only.
 *   GET  /rides/:id/details  ride + driver + auto + coupon + rating + trip times
 *   POST /rides/:id/arrived  driver says they're at the pickup
 *   POST /rides/:id/pay      rider confirms payment (cash or UPI)
 *   POST /rides/:id/rating   rider rates the driver (stars, tags, tip, comment)
 */

const RATING_TAGS = new Set(['Polite driver', 'Safe driving', 'Clean auto', 'Clean bike', 'On time', 'Knew the route']);

function toNumber(value) {
  return value == null ? null : Number(value);
}

/** Shape one joined row into the details response. The driver never gets the start OTP. */
function shapeDetails(row, viewerId) {
  const isRider = row.rider_id === viewerId;
  const coords = (lat, lng) => (lat == null || lng == null ? null : { lat: Number(lat), lng: Number(lng) });
  return {
    ride: {
      id: row.id,
      status: row.status,
      pickup: row.pickup,
      destination: row.destination,
      pickupCoords: coords(row.pickup_lat, row.pickup_lng),
      dropCoords: coords(row.drop_lat, row.drop_lng),
      vehicleType: row.vehicle_type,
      distanceKm: toNumber(row.distance_km),
      fareInr: row.fare_inr,
      discountInr: row.discount_inr ?? 0,
      payableInr: row.payable_inr,
      couponCode: row.coupon_code ?? null,
      paymentMethod: row.payment_method,
      startOtp: isRider ? row.start_otp : null,
      createdAt: row.created_at,
      acceptedAt: row.accepted_at,
      arrivedAt: row.arrived_at,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      cancelledAt: row.cancelled_at,
      paidAt: row.paid_at,
    },
    driver: row.driver_id ? {
      name: row.driver_name,
      phone: row.driver_phone,
      ratingAvg: toNumber(row.rating_avg),
      ratingCount: row.rating_count,
      completedRides: row.driver_rides,
    } : null,
    vehicle: row.vehicle_id ? {
      registration: row.registration,
      make: row.make,
      model: row.model,
    } : null,
    rating: row.my_stars ? { stars: row.my_stars, tipInr: row.my_tip } : null,
  };
}

async function loadDetails(pool, rideId, viewerId) {
  const { rows: [row] } = await pool.query(`
    SELECT r.*, c.code AS coupon_code,
      du.name AS driver_name, dp.phone AS driver_phone,
      v.registration, v.make, v.model,
      (SELECT round(avg(stars)::numeric, 1) FROM public.ride_ratings WHERE driver_id = r.driver_id) AS rating_avg,
      (SELECT count(*) FROM public.ride_ratings WHERE driver_id = r.driver_id)::int AS rating_count,
      (SELECT count(*) FROM public.rides x WHERE x.driver_id = r.driver_id AND x.status = 'completed')::int AS driver_rides,
      rr.stars AS my_stars, rr.tip_inr AS my_tip,
      (SELECT min(created_at) FROM public.ride_status_history WHERE ride_id = r.id AND status = 'accepted') AS accepted_at,
      (SELECT min(created_at) FROM public.ride_status_history WHERE ride_id = r.id AND status = 'in_progress') AS started_at,
      (SELECT min(created_at) FROM public.ride_status_history WHERE ride_id = r.id AND status = 'completed') AS completed_at,
      (SELECT min(created_at) FROM public.ride_status_history WHERE ride_id = r.id AND status = 'cancelled') AS cancelled_at
    FROM public.rides r
    LEFT JOIN public.coupons c ON c.id = r.coupon_id
    LEFT JOIN public.users du ON du.id = r.driver_id
    LEFT JOIN public.driver_profiles dp ON dp.user_id = r.driver_id
    LEFT JOIN public.vehicles v ON v.id = r.vehicle_id
    LEFT JOIN public.ride_ratings rr ON rr.ride_id = r.id
    WHERE r.id = $1 AND (r.rider_id = $2 OR r.driver_id = $2)
  `, [rideId, viewerId]);
  return row ? shapeDetails(row, viewerId) : null;
}

/** Validate a rating body. Returns { value } or { error }. */
function parseRating(body) {
  const { stars, tags = [], tipInr = 0, comment = '' } = body ?? {};
  if (!Number.isInteger(stars) || stars < 1 || stars > 5) return { error: 'Choose 1 to 5 stars.' };
  if (!Array.isArray(tags) || tags.length > 6 || !tags.every((t) => RATING_TAGS.has(t))) {
    return { error: 'Choose tags from the list.' };
  }
  if (!Number.isInteger(tipInr) || tipInr < 0 || tipInr > 500) return { error: 'Tip must be ₹0–₹500.' };
  if (typeof comment !== 'string' || comment.length > 500 || comment.includes('\0')) {
    return { error: 'Keep the comment under 500 characters.' };
  }
  return { value: { stars, tags: [...new Set(tags)], tipInr, comment: comment.trim() } };
}

function addRideLifecycle(router, pool, { role, uuid }) {
  router.get('/rides/:id/details', async (req, res) => {
    if (!uuid(req.params.id)) return res.status(400).json({ error: 'Invalid ride ID.' });
    const details = await loadDetails(pool, req.params.id, req.user.id);
    if (!details) return res.status(404).json({ error: 'Ride not found.' });
    res.json(details);
  });

  router.post('/rides/:id/arrived', role('driver'), async (req, res) => {
    if (!uuid(req.params.id)) return res.status(400).json({ error: 'Invalid ride ID.' });
    const { rowCount } = await pool.query(`
      UPDATE public.rides SET arrived_at = now(), updated_at = now()
      WHERE id = $1 AND driver_id = $2 AND status = 'accepted' AND arrived_at IS NULL
    `, [req.params.id, req.user.id]);
    if (!rowCount) return res.status(409).json({ error: 'Ride is not waiting for you at the pickup.' });
    res.json(await loadDetails(pool, req.params.id, req.user.id));
  });

  router.post('/rides/:id/pay', role('rider'), async (req, res) => {
    const method = typeof req.body?.method === 'string' ? req.body.method.toLowerCase() : '';
    if (!uuid(req.params.id) || !['cash', 'upi'].includes(method)) {
      return res.status(400).json({ error: 'Choose cash or UPI.' });
    }
    const { rowCount } = await pool.query(`
      UPDATE public.rides SET payment_method = $3, paid_at = now(), updated_at = now()
      WHERE id = $1 AND rider_id = $2 AND status = 'completed' AND paid_at IS NULL
    `, [req.params.id, req.user.id, method]);
    if (!rowCount) return res.status(409).json({ error: 'This ride is not waiting for payment.' });
    res.json(await loadDetails(pool, req.params.id, req.user.id));
  });

  router.post('/rides/:id/rating', role('rider'), async (req, res) => {
    if (!uuid(req.params.id)) return res.status(400).json({ error: 'Invalid ride ID.' });
    const parsed = parseRating(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { stars, tags, tipInr, comment } = parsed.value;
    const { rowCount } = await pool.query(`
      INSERT INTO public.ride_ratings (ride_id, rider_id, driver_id, stars, tags, tip_inr, comment)
      SELECT id, rider_id, driver_id, $3, $4, $5, $6 FROM public.rides
      WHERE id = $1 AND rider_id = $2 AND status = 'completed' AND driver_id IS NOT NULL
      ON CONFLICT (ride_id) DO NOTHING
    `, [req.params.id, req.user.id, stars, tags, tipInr, comment]);
    if (!rowCount) return res.status(409).json({ error: 'This ride can no longer be rated.' });
    res.status(201).json(await loadDetails(pool, req.params.id, req.user.id));
  });
}

module.exports = { addRideLifecycle, parseRating, shapeDetails };
