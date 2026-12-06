const assert = require('node:assert/strict');
const { createQuickNodeClient } = require('../quicknode-client');

function response(status, body, retryAfter) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: name => name.toLowerCase() === 'retry-after' ? (retryAfter || null) : null },
    json: async () => body
  };
}

async function run() {
  let calls = 0;
  let active = 0;
  let maxActive = 0;
  const client = createQuickNodeClient({
    url: 'https://example.invalid',
    minIntervalMs: 0,
    fetchImpl: async (_url, options) => {
      calls++;
      active++;
      maxActive = Math.max(maxActive, active);
      const body = JSON.parse(options.body);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return response(200, { result: { method: body.method, calls } });
    }
  });

  const [a, b] = await Promise.all([
    client.request('getAsset', { id: 'mint-1' }),
    client.request('getAsset', { id: 'mint-1' })
  ]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1, 'identical concurrent DAS reads should be deduplicated');
  await client.request('getAsset', { id: 'mint-1' });
  assert.equal(calls, 1, 'getAsset result should be cached');
  await client.request('getGrouping', { groupValue: 'collection-1' });
  assert.equal(maxActive, 1, 'QuickNode requests must be serialized');
  assert.equal(client.getStats().cacheHits, 1);
  assert.equal(client.getStats().deduped, 1);

  let limitedCalls = 0;
  const limited = createQuickNodeClient({
    url: 'https://example.invalid',
    minIntervalMs: 0,
    fetchImpl: async () => {
      limitedCalls++;
      if (limitedCalls === 1) return response(429, { error: { code: 429, message: 'Too many requests' } }, '0.01');
      return response(200, { result: 'ok' });
    }
  });
  await assert.rejects(limited.request('getAsset', { id: 'mint-2' }), error => error.status === 429 && error.retryAfterMs === 10);
  assert.equal(await limited.request('getAsset', { id: 'mint-2' }), 'ok');
  assert.equal(limited.getStats().rateLimits, 1);
  console.log('QuickNode throttle/cache tests passed.');
}

run().catch(error => { console.error(error); process.exitCode = 1; });
