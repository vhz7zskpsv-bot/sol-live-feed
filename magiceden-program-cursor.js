'use strict';

function createProgramCursorState() {
  return {
    cursor: null,
    bootstrapped: false,
    pageBefore: null,
    pageNewest: null,
    scanComplete: false,
    queue: [],
    processed: 0
  };
}

function bootstrapProgramCursor(state, latestRows) {
  state.cursor = Array.isArray(latestRows) && latestRows[0]?.signature
    ? String(latestRows[0].signature) : null;
  state.bootstrapped = Boolean(state.cursor);
  state.pageBefore = null;
  state.pageNewest = null;
  state.scanComplete = false;
  return state.cursor;
}

function buildProgramSignatureRequest(state, pageSize = 100) {
  const options = { limit: pageSize, commitment: 'confirmed' };
  if (state.pageBefore) options.before = state.pageBefore;
  if (state.cursor) options.until = state.cursor;
  return options;
}

function appendProgramSignaturePage(state, rows, programId, now = new Date().toISOString(), pageSize = 100) {
  const validRows = Array.isArray(rows) ? rows.filter(item => item?.signature) : [];
  if (!validRows.length) {
    state.scanComplete = Boolean(state.pageNewest);
    return { added: 0, scanComplete: state.scanComplete };
  }
  if (!state.pageNewest) state.pageNewest = String(validRows[0].signature);
  const queued = new Set(state.queue.map(item => item.signature));
  const additions = [];
  for (const item of validRows.slice().reverse()) {
    const signature = String(item.signature);
    if (signature === state.cursor || queued.has(signature)) continue;
    queued.add(signature);
    additions.push({
      signature, programId, slot: item.slot ?? null, blockTime: item.blockTime ?? null,
      attempts: 0, queuedAt: now
    });
  }
  // The newest-first RPC page is reversed. Older subsequent pages are prepended,
  // so the final queue remains globally oldest-first before any transaction is processed.
  state.queue = additions.concat(state.queue);
  state.pageBefore = String(validRows[validRows.length - 1].signature);
  if (validRows.length < pageSize || state.pageBefore === state.cursor) state.scanComplete = true;
  return { added: additions.length, scanComplete: state.scanComplete };
}

// Retry-delayed signatures stay in the durable queue, but must not block newer
// signatures whose retry window has expired (head-of-line blocking).
function findNextEligibleProgramQueueIndex(queue, now = Date.now()) {
  if (!Array.isArray(queue)) return -1;
  return queue.findIndex(item => !item?.nextAttemptAt || Number(item.nextAttemptAt) <= now);
}

// Prefer the newest eligible signatures so live sales are not stuck behind
// historical backfill. Older and retry-delayed signatures remain durable.
function findNewestEligibleProgramQueueIndex(queue, now = Date.now()) {
  if (!Array.isArray(queue)) return -1;
  for (let index = queue.length - 1; index >= 0; index--) {
    const item = queue[index];
    if (!item?.nextAttemptAt || Number(item.nextAttemptAt) <= now) return index;
  }
  return -1;
}

function getProgramQueueMetrics(queue, now = Date.now()) {
  const items = Array.isArray(queue) ? queue : [];
  const oldest = items.reduce((found, item) => {
    if (!item?.queuedAt) return found;
    const time = new Date(item.queuedAt).getTime();
    return Number.isFinite(time) && (found === null || time < found) ? time : found;
  }, null);
  return {
    depth: items.length,
    eligible: items.filter(item => !item?.nextAttemptAt || Number(item.nextAttemptAt) <= now).length,
    oldestQueuedAt: oldest === null ? null : new Date(oldest).toISOString(),
    oldestAgeMs: oldest === null ? null : Math.max(0, now - oldest),
    delayed: items.filter(item => item?.nextAttemptAt && Number(item.nextAttemptAt) > now).length
  };
}

function commitProgramCursor(state) {
  if (!state.scanComplete || state.queue.length || !state.pageNewest) return false;
  state.cursor = state.pageNewest;
  state.pageBefore = null;
  state.pageNewest = null;
  state.scanComplete = false;
  return true;
}

module.exports = {
  createProgramCursorState,
  bootstrapProgramCursor,
  buildProgramSignatureRequest,
  appendProgramSignaturePage,
  commitProgramCursor,
  findNextEligibleProgramQueueIndex,
  findNewestEligibleProgramQueueIndex,
  getProgramQueueMetrics
};
