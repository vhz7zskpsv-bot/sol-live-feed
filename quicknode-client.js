// Keep the free-tier DAS lane at one request/second to leave headroom for provider-side method limits.
function createQuickNodeClient({ url, fetchImpl = fetch, minIntervalMs = 1000, now = () => Date.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) }) {
  let queue = Promise.resolve();
  let nextAllowedAt = 0;
  let cooldownUntil = 0;
  let consecutiveRateLimits = 0;
  const cache = new Map();
  const pending = new Map();
  const stats = { requests: 0, cacheHits: 0, deduped: 0, rateLimits: 0, cooldownUntil: null, lastMethod: null, lastStatus: null };

  function cacheTtl(method) {
    if (method === 'getAsset') return 6 * 60 * 60 * 1000;
    if (method === 'getGrouping') return 15 * 60 * 1000;
    if (method === 'getAssetsByGroup') return 30 * 1000;
    return 0;
  }

  function isRateLimit(status, rpcError) {
    const code = Number(rpcError?.code);
    const message = String(rpcError?.message || '').toLowerCase();
    return status === 429 || code === 429 || code === -32005 || code === -32007 ||
      code === -32008 || code === -32011 || /rate.?limit|too many requests|credits limited|requests per second/.test(message);
  }

  async function request(method, params) {
    if (!url) {
      const error = new Error('QUICKNODE_RPC_URL is not configured on this NFT Aggregator service');
      error.status = 503;
      throw error;
    }
    const key = JSON.stringify([method, params]);
    const ttl = cacheTtl(method);
    const cached = ttl ? cache.get(key) : null;
    if (cached && now() - cached.at < ttl) {
      stats.cacheHits++;
      return cached.result;
    }
    if (pending.has(key)) {
      stats.deduped++;
      return pending.get(key);
    }

    const task = queue.then(async () => {
      const waitUntil = Math.max(nextAllowedAt, cooldownUntil);
      if (waitUntil > now()) await sleep(waitUntil - now());
      const afterWait = Math.max(nextAllowedAt, cooldownUntil);
      if (afterWait > now()) await sleep(afterWait - now());
      nextAllowedAt = now() + minIntervalMs;
      stats.requests++;
      stats.lastMethod = method;
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'nft-aggregator', method, params }),
        signal: AbortSignal.timeout(25000)
      });
      const payload = await response.json().catch(() => ({}));
      stats.lastStatus = response.status;
      if (!response.ok || payload.error) {
        const rateLimited = isRateLimit(response.status, payload.error);
        const error = new Error(payload.error?.message || `QuickNode returned HTTP ${response.status}`);
        error.status = rateLimited ? 429 : (response.status || 502);
        if (rateLimited) {
          consecutiveRateLimits++;
          stats.rateLimits++;
          const retryAfterHeader = Number(response.headers?.get?.('retry-after'));
          const retryMs = Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
            ? retryAfterHeader * 1000
            : Math.min(5 * 60 * 1000, 30000 * (2 ** Math.min(consecutiveRateLimits - 1, 3)));
          cooldownUntil = Math.max(cooldownUntil, now() + retryMs);
          stats.cooldownUntil = new Date(cooldownUntil).toISOString();
          error.retryAfterMs = retryMs;
        } else if (response.ok) {
          error.status = 502;
        }
        throw error;
      }
      consecutiveRateLimits = 0;
      cooldownUntil = 0;
      stats.cooldownUntil = null;
      if (ttl) cache.set(key, { at: now(), result: payload.result });
      return payload.result;
    });
    queue = task.catch(() => {});
    pending.set(key, task);
    try { return await task; }
    finally { pending.delete(key); }
  }

  return { request, getStats: () => ({ ...stats, cachedEntries: cache.size, pendingRequests: pending.size }) };
}

module.exports = { createQuickNodeClient };
