const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { createApp } = require('../app');
const { checkCoupon, couponDiscount, normalizeCode, validCode } = require('../routes/coupons');

const base = {
  active: true,
  starts_at: '2026-01-01T00:00:00Z',
  ends_at: null,
  discount_type: 'percent',
  discount_value: 50,
  max_discount_inr: 40,
  min_fare_inr: 0,
  vehicle_type: null,
  first_ride_only: false,
  max_uses_total: null,
  max_uses_per_user: 1,
};
const fresh = { userUses: 0, totalUses: 0, hasRides: false };
const now = new Date('2026-06-01T00:00:00Z');

test('percent discount rounds down and respects the cap', () => {
  assert.equal(couponDiscount(base, 61), 30); // 30.5 -> 30
  assert.equal(couponDiscount(base, 200), 40); // capped at 40
});

test('flat discount never exceeds the fare', () => {
  const flat = { ...base, discount_type: 'flat', discount_value: 20, max_discount_inr: null };
  assert.equal(couponDiscount(flat, 68), 20);
  assert.equal(couponDiscount(flat, 15), 15);
});

test('valid coupon returns discount and payable', () => {
  assert.deepEqual(checkCoupon(base, { vehicle: 'bike', fareInr: 68, usage: fresh, now }), {
    ok: true, discountInr: 34, payableInr: 34,
  });
});

test('coupon rules reject with a clear reason', () => {
  const cases = [
    [{ ...base, active: false }, fresh, 'This coupon is no longer active.'],
    [{ ...base, starts_at: '2027-01-01T00:00:00Z' }, fresh, 'This coupon is not active yet.'],
    [{ ...base, ends_at: '2026-02-01T00:00:00Z' }, fresh, 'This coupon has expired.'],
    [{ ...base, vehicle_type: 'auto' }, fresh, 'Only for Auto rides.'],
    [{ ...base, first_ride_only: true }, { ...fresh, hasRides: true }, 'Only for your first ride.'],
    [base, { ...fresh, userUses: 1 }, 'You have already used this coupon.'],
    [{ ...base, max_uses_total: 5, max_uses_per_user: 3 }, { ...fresh, totalUses: 5 }, 'This coupon has run out.'],
    [{ ...base, min_fare_inr: 80 }, fresh, 'Minimum fare ₹80 for this coupon.'],
  ];
  for (const [coupon, usage, reason] of cases) {
    assert.deepEqual(checkCoupon(coupon, { vehicle: 'bike', fareInr: 68, usage, now }), { ok: false, reason });
  }
});

test('coupon codes are normalized and validated', () => {
  assert.equal(normalizeCode('  first50 '), 'FIRST50');
  assert.equal(validCode('FIRST50'), true);
  assert.equal(validCode('A'), false);
  assert.equal(validCode('NO SPACES'), false);
  assert.equal(validCode("X';--"), false);
});

// --- Route checks with a fake database -------------------------------------

const RIDER = { id: '11111111-1111-4111-8111-111111111111', name: 'R', email: 'r@x.in', role: 'rider' };
const TOKEN = 'a'.repeat(64);

function fakePool(handlers) {
  return {
    async query(sql, params) {
      if (sql.includes('FROM public.sessions')) return { rows: [RIDER] };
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
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

const QUOTE_ID = '22222222-2222-4222-8222-222222222222';
const quoteRow = { id: QUOTE_ID, bike_fare_inr: 68, auto_fare_inr: 102 };
const bike20 = { ...base, id: 'c1', code: 'BIKE20', title: 'Bike', description: '', discount_type: 'flat',
  discount_value: 20, max_discount_inr: null, min_fare_inr: 60, vehicle_type: 'bike', max_uses_per_user: 3 };
const usageRow = { rows: [{ user_uses: 0, total_uses: 0, has_rides: true }] };

test('apply previews per-vehicle prices', async (t) => {
  const pool = fakePool([
    ['FROM public.ride_quotes', () => ({ rows: [quoteRow] })],
    ['FROM public.coupons WHERE code', ([code]) => ({ rows: code === 'BIKE20' ? [bike20] : [] })],
    ['coupon_redemptions', () => usageRow],
  ]);
  const { status, body } = await call(t, pool, 'POST', '/api/coupons/apply', { code: 'bike20', quoteId: QUOTE_ID });
  assert.equal(status, 200);
  assert.equal(body.code, 'BIKE20');
  assert.deepEqual(body.prices.bike, { ok: true, fareInr: 68, discountInr: 20, payableInr: 48 });
  assert.deepEqual(body.prices.auto, { ok: false, fareInr: 102, reason: 'Only for Bike rides.' });
});

test('apply rejects unknown codes and expired quotes', async (t) => {
  const pool = fakePool([
    ['FROM public.ride_quotes', () => ({ rows: [quoteRow] })],
    ['FROM public.coupons WHERE code', () => ({ rows: [] })],
  ]);
  const unknown = await call(t, pool, 'POST', '/api/coupons/apply', { code: 'NOPE', quoteId: QUOTE_ID });
  assert.equal(unknown.status, 404);

  const expired = fakePool([['FROM public.ride_quotes', () => ({ rows: [] })]]);
  const gone = await call(t, expired, 'POST', '/api/coupons/apply', { code: 'BIKE20', quoteId: QUOTE_ID });
  assert.equal(gone.status, 410);

  const bad = await call(t, pool, 'POST', '/api/coupons/apply', { code: "x'; drop", quoteId: QUOTE_ID });
  assert.equal(bad.status, 400);
});

test('booking with a coupon validates input before touching the database', async (t) => {
  const pool = fakePool([]);
  const noQuote = await call(t, pool, 'POST', '/api/rides', {
    pickup: 'A', destination: 'B', vehicle: 'bike', couponCode: 'BIKE20',
  });
  assert.equal(noQuote.status, 400);
  const badPay = await call(t, pool, 'POST', '/api/rides', {
    pickup: 'A', destination: 'B', vehicle: 'bike', quoteId: QUOTE_ID, paymentMethod: 'bitcoin',
  });
  assert.equal(badPay.status, 400);
});
