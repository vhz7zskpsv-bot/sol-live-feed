'use strict';

const assert = require('node:assert/strict');
const { createRequestDeduper, requestKey } = require('../magiceden-request-dedupe');

async function main() {
  assert.equal(requestKey('/activities', { offset: 0, limit: 100 }), requestKey('/activities', { limit: 100, offset: 0 }));
  assert.notEqual(requestKey('/activities', { offset: 0 }), requestKey('/activities', { offset: 100 }));

  const dedupe = createRequestDeduper();
  let calls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const request = () => { calls++; return gate; };
  const first = dedupe('/activities', { offset: 0 }, request);
  const second = dedupe('/activities', { offset: 0 }, request);
  assert.equal(first, second, 'identical in-flight requests should share one promise');
  await Promise.resolve();
  assert.equal(calls, 1, 'underlying request should run once');
  release({ ok: true });
  assert.deepEqual(await first, { ok: true });
  assert.deepEqual(await second, { ok: true });

  let retryCalls = 0;
  await assert.rejects(dedupe('/activities', { offset: 5 }, () => {
    retryCalls++;
    throw new Error('temporary');
  }), /temporary/);
  await dedupe('/activities', { offset: 5 }, async () => {
    retryCalls++;
    return 'recovered';
  });
  assert.equal(retryCalls, 2, 'failed request must be removed so a later retry can run');

  console.log('Magic Eden request dedupe tests passed');
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
