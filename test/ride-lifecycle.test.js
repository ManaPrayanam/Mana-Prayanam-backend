const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { createApp } = require('../app');
const { parseRating, shapeDetails } = require('../routes/ride-lifecycle');

const RIDER = { id: '11111111-1111-4111-8111-111111111111', name: 'R', email: 'r@x.in', role: 'rider' };
const DRIVER = { id: '33333333-3333-4333-8333-333333333333', name: 'D', email: 'd@x.in', role: 'driver' };
const RIDE_ID = '22222222-2222-4222-8222-222222222222';

function fakePool(user, handlers) {
  return {
    async query(sql, params) {
      if (sql.includes('FROM public.sessions')) return { rows: [user] };
      for (const [match, handler] of handlers) if (sql.includes(match)) return handler(params);
      throw new Error(`unexpected query: ${sql.slice(0, 60)}`);
    },
  };
}

async function call(t, pool, method, path, body) {
  const server = createApp({ pool }).listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, 'listening');
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method,
    headers: { authorization: `Bearer ${'a'.repeat(64)}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test('rating input is validated', () => {
  assert.deepEqual(parseRating({ stars: 5, tags: ['Safe driving', 'Safe driving'], tipInr: 20, comment: ' nice ' }), {
    value: { stars: 5, tags: ['Safe driving'], tipInr: 20, comment: 'nice' },
  });
  assert.ok(parseRating({ stars: 0 }).error);
  assert.ok(parseRating({ stars: 6 }).error);
  assert.ok(parseRating({ stars: 4, tags: ['Made up tag'] }).error);
  assert.ok(parseRating({ stars: 4, tipInr: 9999 }).error);
  assert.ok(parseRating({ stars: 4, comment: 'x'.repeat(501) }).error);
});

test('ride details hide the start OTP from the driver', () => {
  const row = { id: RIDE_ID, rider_id: RIDER.id, driver_id: DRIVER.id, vehicle_id: 'v', start_otp: '4827',
    status: 'accepted', pickup_lat: 16.5, pickup_lng: 80.6, drop_lat: null, drop_lng: null };
  assert.equal(shapeDetails(row, RIDER.id).ride.startOtp, '4827');
  assert.equal(shapeDetails(row, DRIVER.id).ride.startOtp, null);
  assert.deepEqual(shapeDetails(row, RIDER.id).ride.pickupCoords, { lat: 16.5, lng: 80.6 });
  assert.equal(shapeDetails(row, RIDER.id).ride.dropCoords, null);
});

test('ride list hides the start OTP from the driver', async (t) => {
  const pool = fakePool(DRIVER, [['FROM public.rides WHERE rider_id', () => ({
    rows: [{ id: RIDE_ID, rider_id: RIDER.id, driver_id: DRIVER.id, start_otp: '4827' }],
  })]]);
  const { status, body } = await call(t, pool, 'GET', '/api/rides');
  assert.equal(status, 200);
  assert.equal(body[0].start_otp, null);
});

test('driver cannot start a ride with the wrong OTP', async (t) => {
  const pool = fakePool(DRIVER, [['SELECT start_otp FROM public.rides', () => ({ rows: [{ start_otp: '4827' }] })]]);
  const wrong = await call(t, pool, 'PATCH', `/api/rides/${RIDE_ID}/status`, { status: 'in_progress', otp: '1111' });
  assert.equal(wrong.status, 422);
  const missing = await call(t, pool, 'PATCH', `/api/rides/${RIDE_ID}/status`, { status: 'in_progress' });
  assert.equal(missing.status, 422);
});

test('details for a ride you are not on is not found', async (t) => {
  const pool = fakePool(RIDER, [['FROM public.rides r', () => ({ rows: [] })]]);
  const { status } = await call(t, pool, 'GET', `/api/rides/${RIDE_ID}/details`);
  assert.equal(status, 404);
});

test('pay and arrived reject bad input and wrong roles', async (t) => {
  const riderPool = fakePool(RIDER, []);
  assert.equal((await call(t, riderPool, 'POST', `/api/rides/${RIDE_ID}/pay`, { method: 'bitcoin' })).status, 400);
  assert.equal((await call(t, riderPool, 'POST', `/api/rides/${RIDE_ID}/arrived`)).status, 403);
  const driverPool = fakePool(DRIVER, []);
  assert.equal((await call(t, driverPool, 'POST', `/api/rides/${RIDE_ID}/rating`, { stars: 5 })).status, 403);
});
