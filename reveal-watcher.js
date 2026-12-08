const crypto = require('crypto');

const watches = new Map();
let nextId = 1;
let pollTimer = null;

function validateUri(value) {
  let url;
  try { url = new URL(String(value || '').trim()); }
  catch { throw new Error('Enter a valid metadata JSON URL.'); }
  if (url.protocol !== 'https:') throw new Error('Only HTTPS metadata URLs are supported.');
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '[::1]' ||
      /^(127\\.|10\\.|192\\.168\\.|169\\.254\\.)/.test(host) ||
      /^172\\.(1[6-9]|2[0-9]|3[01])\\./.test(host)) {
    throw new Error('Private or local network URLs are not allowed.');
  }
  return url.toString();
}

function publicEntry(entry) {
  return {
    id: entry.id,
    name: entry.name,
    uri: entry.uri,
    status: entry.status,
    traits: entry.traits,
    image: entry.image,
    description: entry.description,
    traitCount: entry.traits.length,
    firstSeenAt: entry.firstSeenAt,
    lastCheckedAt: entry.lastCheckedAt,
    revealedAt: entry.revealedAt,
    error: entry.error,
    rarityNote: 'Collection-wide rarity is not calculated until the collection metadata is available for comparison.'
  };
}

async function pollOne(entry) {
  try {
    const response = await fetch(entry.uri, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(10000)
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

    if (entry.fingerprint && entry.fingerprint !== fingerprint && !entry.revealedAt) {
      entry.changedAt = now;
    }
    if (attributes.length && !entry.revealedAt) entry.revealedAt = now;

    entry.fingerprint = fingerprint;
    entry.traits = attributes.map(x => ({
      traitType: String(x.trait_type || 'Trait'),
      value: String(x.value ?? '')
    }));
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
  await Promise.all([...watches.values()].map(entry => pollOne(entry)));
}

function addWatch({ name, uri }) {
  const safeUri = validateUri(uri);
  const existing = [...watches.values()].find(entry => entry.uri === safeUri);
  if (existing) return publicEntry(existing);
  if (watches.size >= 100) throw new Error('Maximum 100 metadata URLs can be watched at once.');
  const entry = {
    id: String(nextId++),
    name: String(name || '').trim().slice(0, 100) || 'Solana NFT',
    uri: safeUri,
    status: 'checking',
    traits: [],
    image: null,
    description: null,
    fingerprint: null,
    firstSeenAt: new Date().toISOString(),
    lastCheckedAt: null,
    revealedAt: null,
    changedAt: null,
    error: null
  };
  watches.set(entry.id, entry);
  pollOne(entry).catch(() => {});
  return publicEntry(entry);
}

function removeWatch(id) {
  return watches.delete(String(id));
}

function getSnapshot() {
  return {
    success: true,
    checkedAt: new Date().toISOString(),
    pollingIntervalSeconds: 15,
    items: [...watches.values()].map(publicEntry)
  };
}

function start() {
  if (pollTimer) return;
  pollTimer = setInterval(() => { pollAll().catch(() => {}); }, 15000);
  if (typeof pollTimer.unref === 'function') pollTimer.unref();
  pollAll().catch(() => {});
}

module.exports = { addWatch, removeWatch, getSnapshot, start };
