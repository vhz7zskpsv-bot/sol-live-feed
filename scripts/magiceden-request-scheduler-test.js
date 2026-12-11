'use strict';

const assert = require('node:assert/strict');
const { createPriorityRequestScheduler } = require('../magiceden-request-scheduler');

async function run() {
  const scheduler = createPriorityRequestScheduler({ minIntervalMs: 1, maxIntervalMs: 20 });
  const order = [];
  let releaseFirst;
  const first = scheduler.schedule(() => new Promise(resolve => {
    order.push('first-start');
    releaseFirst = () => { order.push('first-end'); resolve('first'); };
  }), { priority: 10 });
  await new Promise(resolve => setTimeout(resolve, 0));
  const low = scheduler.schedule(async () => { order.push('backfill'); return 'low'; }, { priority: 20 });
  const high = scheduler.schedule(async () => { order.push('hot'); return 'high'; }, { priority: 0 });
  releaseFirst();
  assert.equal(await first, 'first');
  assert.equal(await high, 'high');
  assert.equal(await low, 'low');
  assert.deepEqual(order, ['first-start', 'first-end', 'hot', 'backfill']);

  const before = scheduler.getStats().intervalMs;
  scheduler.noteRateLimit(1);
  const after = scheduler.getStats();
  assert.ok(after.intervalMs > before);
  assert.equal(after.rateLimited, 1);
  scheduler.noteRateLimit(400000);
  assert.ok(scheduler.getStats().cooldownRemainingMs > 399000, 'long Retry-After values must not be truncated');
  // Do not enqueue another job while the simulated 400-second Retry-After is active.
  // The test is validating cooldown accounting, not waiting for the real cooldown to elapse.
  assert.equal(scheduler.getStats().succeeded, 3);
  process.stdout.write('Magic Eden priority scheduler tests passed\\n');
}

run().catch(error => {
  process.stderr.write(String(error.stack || error) + '\\n');
  process.exitCode = 1;
});
