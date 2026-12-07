'use strict';

function createPriorityRequestScheduler(options = {}) {
  const minIntervalMs = Math.max(0, Number(options.minIntervalMs) || 550);
  const maxIntervalMs = Math.max(minIntervalMs, Number(options.maxIntervalMs) || 3000);
  let intervalMs = minIntervalMs;
  let cooldownUntil = 0;
  let nextStartAt = 0;
  let active = false;
  let sequence = 0;
  let consecutiveSuccesses = 0;
  const queue = [];
  const stats = { started: 0, succeeded: 0, failed: 0, rateLimited: 0, lastStartedAt: null, lastStatus: null };
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

  async function pump() {
    if (active) return;
    active = true;
    try {
      while (queue.length) {
        queue.sort((a, b) => a.priority - b.priority || a.sequence - b.sequence);
        const job = queue.shift();
        const waitMs = Math.max(0, nextStartAt - Date.now(), cooldownUntil - Date.now());
        if (waitMs) await sleep(waitMs);
        const startedAt = Date.now();
        nextStartAt = startedAt + intervalMs;
        stats.started++;
        stats.lastStartedAt = new Date(startedAt).toISOString();
        try {
          const result = await job.task();
          stats.succeeded++;
          stats.lastStatus = 'ok';
          consecutiveSuccesses++;
          if (consecutiveSuccesses >= 25 && intervalMs > minIntervalMs) {
            intervalMs = Math.max(minIntervalMs, intervalMs - 50);
            consecutiveSuccesses = 0;
          }
          job.resolve(result);
          // Let both scanner loops enqueue their next request before choosing
          // again, so a newly queued hot scan can overtake backfill work.
          await sleep(0);
        } catch (error) {
          stats.failed++;
          stats.lastStatus = error.status || 'network';
          consecutiveSuccesses = 0;
          job.reject(error);
          await sleep(0);
        }
      }
    } finally {
      active = false;
      if (queue.length) pump();
    }
  }

  return {
    schedule(task, options = {}) {
      return new Promise((resolve, reject) => {
        queue.push({ task, priority: Number.isFinite(Number(options.priority)) ? Number(options.priority) : 10,
          label: String(options.label || 'request'), sequence: sequence++, resolve, reject });
        pump();
      });
    },
    noteRateLimit(retryAfterMs = 0) {
      stats.rateLimited++;
      consecutiveSuccesses = 0;
      intervalMs = Math.min(maxIntervalMs, Math.max(intervalMs + 250, Math.ceil(intervalMs * 1.5)));
      const cooldownMs = Math.max(intervalMs, Math.min(300000, Number(retryAfterMs) || 0));
      cooldownUntil = Math.max(cooldownUntil, Date.now() + cooldownMs);
    },
    getStats() {
      return { ...stats, queued: queue.length, active, intervalMs,
        cooldownRemainingMs: Math.max(0, cooldownUntil - Date.now()) };
    }
  };
}

module.exports = { createPriorityRequestScheduler };
