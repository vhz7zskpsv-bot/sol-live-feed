const assert = require('node:assert/strict');
const { fetchRecentActivityPages } = require('../magiceden-activity-pages');

(async () => {
  const cutoff = Date.parse('2026-12-06T00:00:00.000Z');
  const page1 = Array.from({ length: 1000 }, (_, i) => ({
    blockTime: Math.floor(Date.parse('2026-12-06T12:00:00.000Z') / 1000) - i
  }));
  const page2 = Array.from({ length: 1000 }, (_, i) => ({
    blockTime: Math.floor(Date.parse('2026-12-05T23:00:00.000Z') / 1000) - i
  }));
  const offsets = [];
  const seen = [];
  const result = await fetchRecentActivityPages(async (offset, limit) => {
    offsets.push([offset, limit]);
    return offset === 0 ? page1 : page2;
  }, { cutoff, onPage: rows => seen.push(...rows) });
  assert.deepEqual(offsets, [[0, 1000], [1000, 1000]]);
  assert.equal(result.pages, 2);
  assert.equal(result.rowsFetched, 2000);
  assert.equal(result.truncated, false);
  assert.equal(seen.length, 2000);

  let calls = 0;
  const short = await fetchRecentActivityPages(async () => {
    calls++;
    return [{ blockTime: Math.floor(Date.now() / 1000) }];
  }, { cutoff });
  assert.equal(calls, 1);
  assert.equal(short.pages, 1);
  assert.equal(short.truncated, false);

  let cappedCalls = 0;
  const capped = await fetchRecentActivityPages(async () => {
    cappedCalls++;
    return Array.from({ length: 1000 }, () => ({ blockTime: Math.floor(Date.now() / 1000) }));
  }, { cutoff, maxPages: 2 });
  assert.equal(cappedCalls, 2);
  assert.equal(capped.truncated, true);

  console.log('Magic Eden activity pagination tests passed.');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
