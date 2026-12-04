/**
 * Test driver for trying the app before real drivers are on board.
 *
 * Turn on with ENABLE_DEMO_DRIVER=true. Every new ride is then accepted by a real driver
 * account + vehicle in the database DEMO_ACCEPT_AFTER_MS after booking (default 14 s:
 * 10 s of searching + 4 s), exactly as if a driver had tapped "Accept".
 * Turn it OFF before real riders use the app.
 */
const { randomBytes } = require('node:crypto');

const enabled = () => process.env.ENABLE_DEMO_DRIVER === 'true';
const delayMs = () => {
  const n = Number(process.env.DEMO_ACCEPT_AFTER_MS);
  return Number.isFinite(n) && n >= 0 && n <= 120000 ? n : 14000;
};

const DEMO = {
  email: 'test-driver@mana-prayanam.invalid',
  name: () => process.env.DEMO_DRIVER_NAME || 'Mana Test Driver',
  phone: () => process.env.DEMO_DRIVER_PHONE || null,
  vehicles: {
    auto: { registration: 'AP16TEST01', make: 'Bajaj', model: 'RE Auto', seats: 3 },
    bike: { registration: 'AP16TEST02', make: 'Honda', model: 'Activa', seats: 1 },
  },
};

let ready = null;

/** Create (once) the test driver and one auto + one bike. It can never log in. */
async function ensureDemoDriver(pool) {
  if (!ready) {
    ready = (async () => {
      // A random password nobody knows, in the normal salt:hash format, so login always fails.
      const unusable = `${randomBytes(16).toString('hex')}:${randomBytes(64).toString('hex')}`;
      const { rows: [user] } = await pool.query(`
        INSERT INTO public.users (name, email, password_hash, role)
        VALUES ($1, $2, $3, 'driver')
        ON CONFLICT (email) DO UPDATE SET name = EXCLUDED.name
        RETURNING id
      `, [DEMO.name(), DEMO.email, unusable]);
      await pool.query(`
        INSERT INTO public.driver_profiles (user_id, phone) VALUES ($1, $2)
        ON CONFLICT (user_id) DO UPDATE SET phone = EXCLUDED.phone
      `, [user.id, DEMO.phone()]);
      const vehicles = {};
      for (const [kind, v] of Object.entries(DEMO.vehicles)) {
        const { rows: [row] } = await pool.query(`
          INSERT INTO public.vehicles (driver_id, registration, make, model, seats)
          VALUES ($1, $2, $3, $4, $5)
          ON CONFLICT (registration) DO UPDATE SET make = EXCLUDED.make
          RETURNING id, driver_id
        `, [user.id, v.registration, v.make, v.model, v.seats]);
        if (row.driver_id !== user.id) throw new Error('demo vehicle registration belongs to another driver');
        vehicles[kind] = row.id;
      }
      return { driverId: user.id, vehicles };
    })().catch((error) => {
      ready = null; // try again next time
      throw error;
    });
  }
  return ready;
}

/** Accept the ride as the test driver, if it is still waiting. Same SQL as the accept route. */
async function acceptAsDemo(pool, rideId, vehicleType) {
  const demo = await ensureDemoDriver(pool);
  const vehicleId = demo.vehicles[vehicleType === 'bike' ? 'bike' : 'auto'];
  const { rowCount } = await pool.query(`
    WITH ride AS (
      UPDATE public.rides SET driver_id = $2, vehicle_id = $3, status = 'accepted', updated_at = now()
      WHERE id = $1 AND status = 'requested'
      RETURNING *
    ), event AS (
      INSERT INTO public.ride_status_history (ride_id, actor_id, status) SELECT id, $2, status FROM ride
    )
    SELECT id FROM ride
  `, [rideId, demo.driverId, vehicleId]);
  return rowCount > 0;
}

/** After a booking: if the test driver is on, accept the ride after the delay. */
function scheduleDemoAccept(pool, ride) {
  if (!enabled() || !ride?.id) return null;
  const timer = setTimeout(() => {
    acceptAsDemo(pool, ride.id, ride.vehicle_type)
      .then((accepted) => { if (accepted) console.log(`demo driver accepted ride ${ride.id}`); })
      .catch((error) => console.error(`demo driver failed for ride ${ride.id} (${ride.vehicle_type})`, error?.code ?? error?.message));
  }, delayMs());
  timer.unref?.();
  return timer;
}

/**
 * Safety net: every few seconds, accept any ride still waiting longer than the delay.
 * Covers rides whose timer was lost (server restart, an error, another server process).
 */
async function sweepWaitingRides(pool) {
  if (!enabled()) return 0;
  const { rows } = await pool.query(`
    SELECT id, vehicle_type FROM public.rides
    WHERE status = 'requested'
      AND created_at <= now() - make_interval(secs => $1::double precision / 1000)
      AND created_at > now() - interval '30 minutes'
    ORDER BY created_at LIMIT 20
  `, [delayMs()]);
  let accepted = 0;
  for (const ride of rows) {
    try {
      if (await acceptAsDemo(pool, ride.id, ride.vehicle_type)) {
        accepted += 1;
        console.log(`demo driver accepted waiting ride ${ride.id} (${ride.vehicle_type ?? 'auto'})`);
      }
    } catch (error) {
      console.error(`demo driver could not accept ride ${ride.id}`, error?.code ?? error?.message);
    }
  }
  return accepted;
}

function startDemoSweeper(pool, everyMs = 4000) {
  if (!enabled()) return null;
  console.log(`demo driver ON: accepting rides ${delayMs()} ms after booking`);
  const timer = setInterval(() => {
    sweepWaitingRides(pool).catch((error) => console.error('demo sweep failed', error?.code ?? error?.message));
  }, everyMs);
  timer.unref?.();
  return timer;
}

module.exports = { scheduleDemoAccept, acceptAsDemo, ensureDemoDriver, sweepWaitingRides, startDemoSweeper };
