const assert = require('node:assert/strict');
const { test } = require('node:test');
const { scheduleDemoAccept } = require('../routes/demo-driver');

test('test driver is off unless ENABLE_DEMO_DRIVER=true', () => {
  delete process.env.ENABLE_DEMO_DRIVER;
  const pool = { query: () => { throw new Error('must not touch the database'); } };
  assert.equal(scheduleDemoAccept(pool, { id: 'r1', vehicle_type: 'auto' }), null);
});

test('test driver accepts a waiting ride after the delay, with the matching vehicle', async () => {
  process.env.ENABLE_DEMO_DRIVER = 'true';
  process.env.DEMO_ACCEPT_AFTER_MS = '10';
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      if (sql.includes('INSERT INTO public.users')) return { rows: [{ id: 'driver-1' }] };
      if (sql.includes('INSERT INTO public.driver_profiles')) return { rows: [] };
      if (sql.includes('INSERT INTO public.vehicles')) {
        return { rows: [{ id: params[1] === 'AP16TEST01' ? 'veh-auto' : 'veh-bike', driver_id: 'driver-1' }] };
      }
      if (sql.includes('UPDATE public.rides')) return { rowCount: 1, rows: [{ id: params[0] }] };
      throw new Error(`unexpected: ${sql.slice(0, 40)}`);
    },
  };
  scheduleDemoAccept(pool, { id: 'ride-9', vehicle_type: 'auto' });
  await new Promise((r) => setTimeout(r, 80));
  const accept = calls.find((c) => c.sql.includes('UPDATE public.rides'));
  assert.ok(accept, 'ride was accepted');
  assert.deepEqual(accept.params, ['ride-9', 'driver-1', 'veh-auto']);
  assert.ok(accept.sql.includes("status = 'requested'"), 'only rides still waiting');
  delete process.env.ENABLE_DEMO_DRIVER;
  delete process.env.DEMO_ACCEPT_AFTER_MS;
});
