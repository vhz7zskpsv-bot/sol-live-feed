const crypto = require('crypto');

const watches = new Map();
let nextId = 1;
let pollTimer = null;
let polling = false;
const POLL_INTERVAL_MS = 5 * 60 * 1000;
const MAX_WATCHES = 5000;
const POLL_CONCURRENCY = 12;

function validateUri(value) {
  let url;
  try { url = new URL(String(value || '').trim()); }
  catch { throw new Error('NFT metadata URI is not a valid URL.'); }
  if (url.protocol !== 'https:') throw new Error('Only HTTPS metadata URLs are supported by the watcher.');
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '[::1]' ||
      /^(127\.|10\.|192\.168\.|169\.254\.)/.test(host) ||
      /^172\.(1[6-9]|2[0-9]|3[01])\./.test(host)) {
    throw new Error('Private or local network URLs are not allowed.');
  }
  return url.toString();
}

function publicEntry(entry) {
  return {
    id: entry.id, name: entry.name, uri: entry.uri, collectionSymbol: entry.collectionSymbol,
    status: entry.status, traits: entry.traits, image: entry.image, description: entry.description,
    traitCount: entry.traits.length, firstSeenAt: entry.firstSeenAt, lastCheckedAt: entry.lastCheckedAt,
    revealedAt: entry.revealedAt, error: entry.error,
    rarityNote: 'Collection-wide rarity is not calculated until the full collection metadata is available.'
  };
}

async function pollOne(entry) {
  try {
    const response = await fetch(entry.uri, {
      headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error('Metadata server returned HTTP ' + response.status);
    const data = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Metadata response is not a JSON object.');
    const attributes = Array.isArray(data.attributes) ? data.attributes.filter(x => x && (x.trait_type || x.value !== undefined)) : [];
    const image = typeof data.image === 'string' ? data.image : null;
    const description = typeof data.description === 'string' ? data.description : null;
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({
      name: data.name || null, image, description, attributes
    })).digest('hex');
    const now = new Date().toISOString();
    if (entry.fingerprint && entry.fingerprint !== fingerprint) entry.changedAt = now;
    if (attributes.length && !entry.revealedAt) entry.revealedAt = now;
    entry.fingerprint = fingerprint;
    entry.traits = attributes.map(x => ({ traitType: String(x.trait_type || 'Trait'), value: String(x.value ?? '') }));
    entry.image = image;
    entry.description = description;
    entry.status = attributes.length ? 'traits_found' : (entry.changedAt ? 'metadata_changed' : 'waiting');
    entry.lastCheckedAt = now;
    entry.error = null;
  } catch (error) {
    entry.status = entry.traits.length ? 'traits_found' : 'error';
    entry.error = error.message || 'Metadata check failed';
    entry.lastCheckedAt = new Date().toISOString();
  }
  return publicEntry(entry);
}

async function pollAll() {
  if (polling) return;
  polling = true;
  try {
    const entries = [...watches.values()];
    let cursor = 0;
    const workers = Array.from({ length: Math.min(POLL_CONCURRENCY, entries.length) }, async () => {
      while (cursor < entries.length) {
        const entry = entries[cursor++];
        await pollOne(entry);
      }
    });
    await Promise.all(workers);
  } finally {
    polling = false;
  }
}

function addWatch({ name, uri, collectionSymbol }) {
  const safeUri = validateUri(uri);
  const existing = [...watches.values()].find(entry => entry.uri === safeUri);
  if (existing) {
    if (collectionSymbol) existing.collectionSymbol = String(collectionSymbol).toLowerCase();
    if (name) existing.name = String(name).slice(0, 100);
    return publicEntry(existing);
  }
  if (watches.size >= MAX_WATCHES) throw new Error('Watcher capacity reached (' + MAX_WATCHES + ' NFTs).');
  const entry = {
    id: String(nextId++), name: String(name || '').trim().slice(0, 100) || 'Solana NFT',
    uri: safeUri, collectionSymbol: collectionSymbol ? String(collectionSymbol).toLowerCase() : null,
    status: 'queued', traits: [], image: null, description: null, fingerprint: null,
    firstSeenAt: new Date().toISOString(), lastCheckedAt: null, revealedAt: null, changedAt: null, error: null
  };
  watches.set(entry.id, entry);
  return publicEntry(entry);
}

function removeWatch(id) { return watches.delete(String(id)); }

function removeCollection(symbol) {
  const key = String(symbol || '').toLowerCase();
  let removed = 0;
  for (const [id, entry] of watches) {
    if (entry.collectionSymbol === key) { watches.delete(id); removed++; }
  }
  return removed;
}

function getSnapshot() {
  const items = [...watches.values()].map(publicEntry);
  return {
    success: true, checkedAt: new Date().toISOString(), pollingIntervalSeconds: POLL_INTERVAL_MS / 1000,
    total: items.length, queued: items.filter(x => x.status === 'queued').length,
    revealed: items.filter(x => x.status === 'traits_found').length, items
  };
}

function start() {
  if (pollTimer) return;
  pollTimer = setInterval(() => { pollAll().catch(() => {}); }, POLL_INTERVAL_MS);
  if (typeof pollTimer.unref === 'function') pollTimer.unref();
  pollAll().catch(() => {});
}

module.exports = { addWatch, removeWatch, removeCollection, getSnapshot, pollAll, start };
