/**
 * Coupons. The server owns every price: fares come from a saved quote
 * (ride_quotes) and discounts are worked out here, never trusted from the app.
 */

const CODE_RE = /^[A-Z0-9_-]{2,32}$/;
const VEHICLES = ['bike', 'auto'];
const QUOTE_TTL_MIN = 15;

const normalizeCode = (value) => typeof value === 'string' ? value.trim().toUpperCase() : '';
const validCode = (code) => CODE_RE.test(code);

/** Rupees off `fareInr` for this coupon (whole rupees, never more than the fare). */
function couponDiscount(coupon, fareInr) {
  let off = coupon.discount_type === 'percent'
    ? Math.floor((fareInr * coupon.discount_value) / 100)
    : coupon.discount_value;
  if (coupon.max_discount_inr != null) off = Math.min(off, coupon.max_discount_inr);
  return Math.max(0, Math.min(off, fareInr));
}

/**
 * Whether `coupon` can be used for one vehicle's fare.
 * `usage` = { userUses, totalUses, hasRides } for this rider; `now` is a Date.
 * Returns { ok: true, discountInr, payableInr } or { ok: false, reason }.
 */
function checkCoupon(coupon, { vehicle, fareInr, usage, now = new Date() }) {
  if (!coupon.active) return { ok: false, reason: 'This coupon is no longer active.' };
  if (new Date(coupon.starts_at) > now) return { ok: false, reason: 'This coupon is not active yet.' };
  if (coupon.ends_at && new Date(coupon.ends_at) <= now) return { ok: false, reason: 'This coupon has expired.' };
  if (coupon.vehicle_type && coupon.vehicle_type !== vehicle) {
    return { ok: false, reason: `Only for ${coupon.vehicle_type === 'bike' ? 'Bike' : 'Auto'} rides.` };
  }
  if (coupon.first_ride_only && usage.hasRides) {
    return { ok: false, reason: 'Only for your first ride.' };
  }
  if (usage.userUses >= coupon.max_uses_per_user) {
    return { ok: false, reason: 'You have already used this coupon.' };
  }
  if (coupon.max_uses_total != null && usage.totalUses >= coupon.max_uses_total) {
    return { ok: false, reason: 'This coupon has run out.' };
  }
  if (fareInr < coupon.min_fare_inr) {
    return { ok: false, reason: `Minimum fare ₹${coupon.min_fare_inr} for this coupon.` };
  }
  const discountInr = couponDiscount(coupon, fareInr);
  if (discountInr <= 0) return { ok: false, reason: 'This coupon gives no discount on this fare.' };
  return { ok: true, discountInr, payableInr: fareInr - discountInr };
}

/** Per-vehicle result for a quote, shaped for the app. */
function priceQuote(coupon, quote, usage, now) {
  const out = {};
  for (const vehicle of VEHICLES) {
    const fareInr = quote[`${vehicle}_fare_inr`];
    const result = checkCoupon(coupon, { vehicle, fareInr, usage, now });
    out[vehicle] = result.ok
      ? { ok: true, fareInr, discountInr: result.discountInr, payableInr: result.payableInr }
      : { ok: false, fareInr, reason: result.reason };
  }
  return out;
}

function publicCoupon(coupon) {
  return {
    code: coupon.code,
    title: coupon.title,
    description: coupon.description,
    vehicle: coupon.vehicle_type,
    minFareInr: coupon.min_fare_inr,
    endsAt: coupon.ends_at,
  };
}

/** Uses that still count against limits (reserved or used, not released). */
async function usageFor(db, couponId, userId) {
  const { rows: [row] } = await db.query(`
    SELECT
      (SELECT count(*) FROM public.coupon_redemptions
        WHERE coupon_id = $1 AND user_id = $2 AND status <> 'released')::int AS user_uses,
      (SELECT count(*) FROM public.coupon_redemptions
        WHERE coupon_id = $1 AND status <> 'released')::int AS total_uses,
      EXISTS (SELECT 1 FROM public.rides WHERE rider_id = $2 AND status <> 'cancelled') AS has_rides
  `, [couponId, userId]);
  return { userUses: row.user_uses, totalUses: row.total_uses, hasRides: row.has_rides };
}

async function loadQuote(db, quoteId, userId) {
  const { rows: [quote] } = await db.query(`
    SELECT id, bike_fare_inr, auto_fare_inr, distance_km FROM public.ride_quotes
    WHERE id = $1 AND rider_id = $2 AND expires_at > now()
  `, [quoteId, userId]);
  return quote ?? null;
}

async function saveQuote(db, userId, distanceKm, quotes) {
  const { rows: [row] } = await db.query(`
    INSERT INTO public.ride_quotes (rider_id, distance_km, bike_fare_inr, auto_fare_inr, expires_at)
    VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))
    RETURNING id, expires_at
  `, [userId, Math.max(0.1, Math.round(distanceKm * 10) / 10), quotes.bike.fareInr, quotes.auto.fareInr, QUOTE_TTL_MIN]);
  return row;
}

function addCoupons(router, pool, { role, uuid }) {
  /** Coupons the rider can see now. With ?quoteId=…, each also says what it saves. */
  router.get('/coupons', role('rider'), async (req, res) => {
    const quoteId = req.query.quoteId;
    if (quoteId !== undefined && !uuid(quoteId)) return res.status(400).json({ error: 'Invalid quote.' });
    const quote = quoteId ? await loadQuote(pool, quoteId, req.user.id) : null;
    if (quoteId && !quote) return res.status(410).json({ error: 'Fare expired. Go back and get a new fare.' });

    const { rows } = await pool.query(`
      SELECT * FROM public.coupons
      WHERE active AND starts_at <= now() AND (ends_at IS NULL OR ends_at > now())
      ORDER BY created_at
    `);
    const now = new Date();
    const list = [];
    for (const coupon of rows) {
      const usage = await usageFor(pool, coupon.id, req.user.id);
      // Hide coupons this rider can never use (used up, or first-ride only after a ride).
      if (usage.userUses >= coupon.max_uses_per_user) continue;
      if (coupon.first_ride_only && usage.hasRides) continue;
      if (coupon.max_uses_total != null && usage.totalUses >= coupon.max_uses_total) continue;
      list.push({ ...publicCoupon(coupon), ...(quote ? { prices: priceQuote(coupon, quote, usage, now) } : {}) });
    }
    res.json(list);
  });

  /** Preview a code against a quote. Does not use the coupon up. */
  router.post('/coupons/apply', role('rider'), async (req, res) => {
    const code = normalizeCode(req.body?.code);
    const { quoteId } = req.body ?? {};
    if (!validCode(code)) return res.status(400).json({ error: 'Enter a valid coupon code.' });
    if (!uuid(quoteId)) return res.status(400).json({ error: 'Invalid quote.' });

    const quote = await loadQuote(pool, quoteId, req.user.id);
    if (!quote) return res.status(410).json({ error: 'Fare expired. Go back and get a new fare.' });
    const { rows: [coupon] } = await pool.query('SELECT * FROM public.coupons WHERE code = $1', [code]);
    if (!coupon) return res.status(404).json({ error: 'This coupon code does not exist.' });

    const usage = await usageFor(pool, coupon.id, req.user.id);
    const prices = priceQuote(coupon, quote, usage, new Date());
    if (!prices.bike.ok && !prices.auto.ok) {
      // Explain the failure for the vehicle the rider has selected.
      const shown = req.body?.vehicle === 'auto' ? prices.auto : prices.bike;
      return res.status(422).json({ error: shown.reason });
    }
    res.json({ ...publicCoupon(coupon), prices });
  });

  /**
   * Book with a saved quote (and optional coupon) in one transaction.
   * Returns the ride row, or sends an error response and returns null.
   */
  async function bookPriced(req, res, {
    pickup, destination, vehicleType, startOtp, quoteId, couponCode, paymentMethod, pickupCoords, dropCoords,
  }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // One booking per rider at a time, so two taps can't use one coupon twice.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`rider:${req.user.id}`]);
      const quote = await loadQuote(client, quoteId, req.user.id);
      if (!quote) {
        await client.query('ROLLBACK');
        res.status(410).json({ error: 'Fare expired. Go back and get a new fare.' });
        return null;
      }
      const fareInr = quote[`${vehicleType}_fare_inr`];
      let coupon = null;
      let discountInr = 0;
      if (couponCode) {
        ({ rows: [coupon] } = await client.query('SELECT * FROM public.coupons WHERE code = $1 FOR UPDATE', [couponCode]));
        if (!coupon) {
          await client.query('ROLLBACK');
          res.status(404).json({ error: 'This coupon code does not exist.' });
          return null;
        }
        const usage = await usageFor(client, coupon.id, req.user.id);
        const result = checkCoupon(coupon, { vehicle: vehicleType, fareInr, usage });
        if (!result.ok) {
          await client.query('ROLLBACK');
          res.status(422).json({ error: result.reason });
          return null;
        }
        discountInr = result.discountInr;
      }

      const { rows: [ride] } = await client.query(`
        INSERT INTO public.rides
          (rider_id, pickup, destination, start_otp, vehicle_type, fare_inr, discount_inr, payable_inr, coupon_id,
           payment_method, distance_km, pickup_lat, pickup_lng, drop_lat, drop_lng)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *
      `, [req.user.id, pickup, destination, startOtp, vehicleType, fareInr, discountInr, fareInr - discountInr,
        coupon?.id ?? null, paymentMethod, quote.distance_km,
        pickupCoords?.lat ?? null, pickupCoords?.lng ?? null, dropCoords?.lat ?? null, dropCoords?.lng ?? null]);
      await client.query(
        'INSERT INTO public.ride_status_history (ride_id, actor_id, status) VALUES ($1, $2, $3)',
        [ride.id, req.user.id, ride.status],
      );
      if (coupon) {
        await client.query(`
          INSERT INTO public.coupon_redemptions (coupon_id, user_id, ride_id, discount_inr) VALUES ($1, $2, $3, $4)
        `, [coupon.id, req.user.id, ride.id, discountInr]);
      }
      await client.query('COMMIT');
      return { ...ride, coupon_code: coupon?.code ?? null };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  return { bookPriced, saveQuote };
}

module.exports = { addCoupons, checkCoupon, couponDiscount, normalizeCode, validCode, QUOTE_TTL_MIN };
