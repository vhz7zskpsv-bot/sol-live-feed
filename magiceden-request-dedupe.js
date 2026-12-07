'use strict';

function requestKey(path, query = {}) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query).sort(([a], [b]) => a.localeCompare(b))) {
    if (value !== undefined && value !== null && String(value).length) {
      params.set(key, String(value));
    }
  }
  return String(path) + (params.size ? '?' + params.toString() : '');
}

function createRequestDeduper() {
  const pending = new Map();
  return function dedupe(path, query, request) {
    const key = requestKey(path, query);
    if (pending.has(key)) return pending.get(key);
    const promise = Promise.resolve().then(request).finally(() => {
      if (pending.get(key) === promise) pending.delete(key);
    });
    pending.set(key, promise);
    return promise;
  };
}

module.exports = { requestKey, createRequestDeduper };
