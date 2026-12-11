'use strict';
const assert = require('node:assert/strict');
const {
  createProgramCursorState, appendProgramSignaturePage, commitProgramCursor,
  findNextEligibleProgramQueueIndex, findNewestEligibleProgramQueueIndex, getProgramQueueMetrics
} = require('../magiceden-program-cursor');

const now = Date.now();
const queue = [
  { signature: 'failed-oldest-signature-00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000', queuedAt: new Date(now - 120000).toISOString(), attempts: 2, nextAttemptAt: now + 60000 },
  { signature: 'eligible-middle-signature-00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000', queuedAt: new Date(now - 90000).toISOString(), attempts: 0 },
  { signature: 'delayed-later-signature-00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000', queuedAt: new Date(now - 60000).toISOString(), attempts: 1, nextAttemptAt: now + 30000 },
  { signature: 'eligible-newest-signature-00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000', queuedAt: new Date(now - 30000).toISOString(), attempts: 0 }
];

assert.equal(findNextEligibleProgramQueueIndex(queue, now), 1, 'a delayed oldest signature must not block the next eligible signature');
assert.equal(findNewestEligibleProgramQueueIndex(queue, now), 3, 'newest eligible signatures are processed before historical backlog');
const recentFirstQueue = queue.slice();
const recentFirstIndex = findNewestEligibleProgramQueueIndex(recentFirstQueue, now);
recentFirstQueue.splice(recentFirstIndex, 1);
assert.equal(recentFirstQueue[recentFirstQueue.length - 1].signature.startsWith('delayed-later'), true,
  'processing recent work leaves delayed historical signatures queued');
const firstIndex = findNextEligibleProgramQueueIndex(queue, now);
queue.splice(firstIndex, 1);
assert.equal(findNextEligibleProgramQueueIndex(queue, now), 2, 'processing continues past all delayed signatures');
const secondIndex = findNextEligibleProgramQueueIndex(queue, now);
queue.splice(secondIndex, 1);
assert.deepEqual(queue.map(item => item.signature), [
  'failed-oldest-signature-00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000',
  'delayed-later-signature-00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000'
], 'delayed signatures remain queued and are not dropped');
assert.equal(findNextEligibleProgramQueueIndex(queue, now), -1, 'no eligible work is reported while all remaining signatures are delayed');
assert.equal(findNextEligibleProgramQueueIndex(queue, now + 61000), 0, 'oldest signature becomes eligible when its retry time arrives');

const metrics = getProgramQueueMetrics(queue, now);
assert.equal(metrics.depth, 2);
assert.equal(metrics.eligible, 0);
assert.equal(metrics.delayed, 2);
assert.equal(metrics.oldestAgeMs, 120000);

// Cursor safety remains unchanged: even with eligible later items processed,
// the cursor cannot advance until every queued signature has been handled.
const state = createProgramCursorState();
state.pageNewest = 'newest-signature';
state.scanComplete = true;
state.queue = queue.slice();
assert.equal(commitProgramCursor(state), false);
state.queue.length = 0;
assert.equal(commitProgramCursor(state), true);
assert.equal(state.cursor, 'newest-signature');

console.log('Magic Eden retry-aware queue tests passed');
