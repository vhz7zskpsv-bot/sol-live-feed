const assert = require('node:assert/strict');
const { fetchRecentActivityPages, getMagicEdenActivityScanPlan } = require('../magiceden-activity-pages');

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


  // A scanner visit can resume at a saved offset and advance exactly one page.
  const resumedOffsets = [];
  const resumed = await fetchRecentActivityPages(async (offset, limit) => {
    resumedOffsets.push([offset, limit]);
    return Array.from({ length: limit }, (_, i) => ({
      blockTime: Math.floor(Date.now() / 1000) - (offset + i)
    }));
  }, { cutoff: Date.now() - 24 * 60 * 60 * 1000, startOffset: 300, limit: 100, maxPages: 1 });
  assert.deepEqual(resumedOffsets, [[300, 100]]);
  assert.equal(resumed.nextOffset, 400);
  assert.equal(resumed.truncated, true);

  // A short final page marks the collection cycle complete and resets to newest.
  const finalPage = await fetchRecentActivityPages(async () => [{ blockTime: Math.floor(Date.now() / 1000) }], {
    cutoff: Date.now() - 24 * 60 * 60 * 1000, startOffset: 400, limit: 100, maxPages: 1
  });
  assert.equal(finalPage.nextOffset, 0);

  // Hot refresh must always read newest activity, independently of the
  // directory backfill cursor; only backfill is allowed to advance/persist it.
  assert.deepEqual(getMagicEdenActivityScanPlan('hot', 900), { offset: 0, persistOffset: false });
  assert.deepEqual(getMagicEdenActivityScanPlan('hot', 0), { offset: 0, persistOffset: false });
  assert.deepEqual(getMagicEdenActivityScanPlan('backfill', 900), { offset: 900, persistOffset: true });
  assert.deepEqual(getMagicEdenActivityScanPlan('backfill', 0), { offset: 0, persistOffset: true });

  console.log('Magic Eden activity pagination tests passed.');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
