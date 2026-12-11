'use strict';

const crypto = require('node:crypto');

const PROGRAMS = {
  MAGIC_EDEN_M2: 'M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K',
  TENSOR_TCOMP: 'TCMPhJdwDryooaGtiocG1u3xcYbRpiJzb283XfCZsDp',
  TENSOR_TSWAP: 'TSWAPaqyCSx2KABk68Shruf4rp7CxcNi8hAsbdwmHbN'
};
const ZERO_KEY = '11111111111111111111111111111111';
const TCOMP_LIST_STATE = Buffer.from([78, 242, 89, 138, 161, 221, 176, 75]);
const ACCOUNT_DISCRIMINATORS = {
  M2_SELLER: crypto.createHash('sha256').update('account:SellerTradeState').digest().subarray(0, 8),
  M2_SELLER_V2: crypto.createHash('sha256').update('account:SellerTradeStateV2').digest().subarray(0, 8),
  TSWAP_SINGLE_LISTING: crypto.createHash('sha256').update('account:SingleListing').digest().subarray(0, 8)
};

function encodeBase58(buffer) {
  let number = 0n;
  for (const byte of buffer) number = (number << 8n) + BigInt(byte);
  let encoded = '';
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  while (number > 0n) {
    const digit = Number(number % 58n);
    encoded = alphabet[digit] + encoded;
    number /= 58n;
  }
  let zeros = 0;
  while (zeros < buffer.length && buffer[zeros] === 0) zeros++;
  return '1'.repeat(zeros) + (encoded || '');
}

function key(buffer) {
  return encodeBase58(buffer);
}

function websocketUrl(endpoint) {
  if (!endpoint) return null;
  try {
    const parsed = new URL(endpoint);
    parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : parsed.protocol === 'http:' ? 'ws:' : parsed.protocol;
    return parsed.toString();
  } catch {
    return null;
  }
}

function readU64(buffer, offset) {
  if (buffer.length < offset + 8) throw new Error('Account data is truncated');
  return buffer.readBigUInt64LE(offset);
}

function readI64(buffer, offset) {
  if (buffer.length < offset + 8) throw new Error('Account data is truncated');
  return buffer.readBigInt64LE(offset);
}

function parseM2Listing(buffer, version2) {
  const minimum = version2 ? 225 : 193;
  if (buffer.length < minimum) return null;
  const expected = version2 ? ACCOUNT_DISCRIMINATORS.M2_SELLER_V2 : ACCOUNT_DISCRIMINATORS.M2_SELLER;
  if (!buffer.subarray(0, 8).equals(expected)) return null;
  const seller = key(buffer.subarray(40, 72));
  const priceLamports = readU64(buffer, 104);
  const mint = key(buffer.subarray(112, 144));
  const expiry = Number(readI64(buffer, 185));
  if (version2 && key(buffer.subarray(193, 225)) !== ZERO_KEY) return null;
  if (!seller || !mint || !priceLamports || (expiry > 0 && expiry <= Math.floor(Date.now() / 1000))) return null;
  return { venue: 'Magic Eden', protocol: 'M2', seller, mint, priceSol: Number(priceLamports) / 1e9, expiry };
}

function parseTSwapListing(buffer) {
  if (buffer.length < 145 || !buffer.subarray(0, 8).equals(ACCOUNT_DISCRIMINATORS.TSWAP_SINGLE_LISTING)) return null;
  const seller = key(buffer.subarray(8, 40));
  const mint = key(buffer.subarray(40, 72));
  const priceLamports = readU64(buffer, 72);
  if (!seller || !mint || !priceLamports) return null;
  return { venue: 'Tensor', protocol: 'TSWAP', seller, mint, priceSol: Number(priceLamports) / 1e9, expiry: 0 };
}

function parseTcompListing(buffer) {
  if (buffer.length < 83 || !buffer.subarray(0, 8).equals(TCOMP_LIST_STATE)) return null;
  const seller = key(buffer.subarray(10, 42));
  const mint = key(buffer.subarray(42, 74));
  const amount = readU64(buffer, 74);
  let offset = 82;
  const currencyTag = buffer.readUInt8(offset++);
  if (currencyTag === 1) return null; // only native SOL listings are paper-traded
  if (currencyTag !== 0) return null;
  const expiry = Number(readI64(buffer, offset));
  if (!seller || !mint || !amount || (expiry > 0 && expiry <= Math.floor(Date.now() / 1000))) return null;
  return { venue: 'Tensor', protocol: 'TCOMP', seller, mint, priceSol: Number(amount) / 1e9, expiry };
}

function createArbitragePaperEngine({ providers = [], maxPositions = 250, maxEvents = 100 } = {}) {
  const WebSocket = require('ws');
  const sockets = new Map();
  const subscriptions = new Map();
  const listings = new Map();
  const tradedMints = new Set();
  const positions = [];
  const events = [];
  const latencySamples = [];
  let stopped = false;
  let startedAt = null;
  const status = {
    enabled: false, running: false, connectedProviders: [], subscriptions: {},
    eventsReceived: 0, activeListingsObserved: 0, opportunities: 0, paperBuys: 0,
    lastEventAt: null, lastError: null, avgPaperLatencyMs: null,
    mode: 'PAPER_ONLY', discovery: 'WEBSOCKET_ACCOUNT_UPDATES_NO_INITIAL_SCAN',
    note: 'Only listing account changes observed after startup are considered. Existing listings are not scanned.'
  };

  function addEvent(type, listing, extra = {}) {
    events.unshift({ type, venue: listing?.venue || null, protocol: listing?.protocol || null,
      mint: listing?.mint || null, priceSol: listing?.priceSol ?? null, at: new Date().toISOString(), ...extra });
    if (events.length > maxEvents) events.length = maxEvents;
  }

  function getListingsForMint(mint) {
    const now = Math.floor(Date.now() / 1000);
    return [...listings.values()].filter(item => item.mint === mint && item.priceSol > 0 &&
      (!item.expiry || item.expiry > now));
  }

  function maybePaperBuy(mint, receivedAtNs, receivedAtIso) {
    if (tradedMints.has(mint)) return;
    const rows = getListingsForMint(mint);
    const me = rows.filter(x => x.venue === 'Magic Eden');
    const tensor = rows.filter(x => x.venue === 'Tensor');
    if (!me.length || !tensor.length) return;

    // Evaluate both directions across venues; same-venue listings cannot form an arbitrage pair.
    const pairs = [];
    for (const a of me) for (const b of tensor) {
      if (a.priceSol < b.priceSol) pairs.push({ buy: a, sell: b });
      else if (b.priceSol < a.priceSol) pairs.push({ buy: b, sell: a });
    }
    const ranked = pairs.map(pair => {
      const estimatedBuyCost = pair.buy.priceSol * 1.02;
      const estimatedSellReturn = pair.sell.priceSol * 0.98;
      return { ...pair, estimatedBuyCost, estimatedSellReturn,
        estimatedNet: estimatedSellReturn - estimatedBuyCost,
        grossSpreadPct: ((pair.sell.priceSol - pair.buy.priceSol) / pair.buy.priceSol) * 100 };
    }).filter(pair => pair.estimatedNet > 0).sort((a, b) => b.estimatedNet - a.estimatedNet);
    const best = ranked[0];
    if (!best) return;
    const cheapest = best.buy;
    const expensive = best.sell;
    const estimatedBuyCost = best.estimatedBuyCost;
    const estimatedSellReturn = best.estimatedSellReturn;
    const estimatedNet = best.estimatedNet;
    const grossSpreadPct = best.grossSpreadPct;

    // Conservative placeholder: 2% buy-side + 2% sell-side marketplace fees.
    // Creator royalties and collection-specific fee differences are not included.
    const latencyMs = Number(process.hrtime.bigint() - receivedAtNs) / 1e6;
    latencySamples.push(latencyMs);
    if (latencySamples.length > 100) latencySamples.shift();
    tradedMints.add(mint);
    status.opportunities++;
    status.paperBuys++;
    status.avgPaperLatencyMs = latencySamples.reduce((a, b) => a + b, 0) / latencySamples.length;
    const position = {
      id: mint + ':' + Date.now(),
      mint, name: mint,
      status: 'PAPER_BUY_OPEN',
      buyVenue: cheapest.venue, buyProtocol: cheapest.protocol, buyPriceSol: cheapest.priceSol,
      sellVenue: expensive.venue, sellProtocol: expensive.protocol, expectedSellPriceSol: expensive.priceSol,
      grossSpreadPct, estimatedBuyCostSol: estimatedBuyCost,
      estimatedSellReturnSol: estimatedSellReturn, estimatedNetProfitSol: estimatedNet,
      feeAssumption: '2% buy + 2% sell; royalties excluded',
      latencyMs, observedAt: receivedAtIso,
      paperExecutedAt: new Date().toISOString(),
      buyUrl: cheapest.venue === 'Magic Eden' ? 'https://magiceden.io/item-details/' + mint : 'https://www.tensor.trade/item/' + mint,
      sellUrl: expensive.venue === 'Magic Eden' ? 'https://magiceden.io/item-details/' + mint : 'https://www.tensor.trade/item/' + mint
    };
    positions.unshift(position);
    if (positions.length > maxPositions) positions.length = maxPositions;
    addEvent('PAPER_BUY', cheapest, { expectedSellVenue: expensive.venue, estimatedNetProfitSol: estimatedNet, latencyMs });
  }

  function handleAccount(providerName, venue, accountId, account) {
    const receivedAtNs = process.hrtime.bigint();
    const receivedAtIso = new Date().toISOString();
    status.eventsReceived++;
    status.lastEventAt = new Date().toISOString();
    const keyId = venue + ':' + accountId;
    const lamports = Number(account?.lamports || 0);
    if (!lamports || !Array.isArray(account?.data) || typeof account.data[0] !== 'string') {
      const previous = listings.get(keyId);
      listings.delete(keyId);
      if (previous) addEvent('LISTING_REMOVED', previous);
      status.activeListingsObserved = listings.size;
      return;
    }

    let buffer;
    try { buffer = Buffer.from(account.data[0], 'base64'); } catch { return; }
    let listing = null;
    try {
      if (venue === 'Magic Eden') {
        const version2 = buffer.length >= 225 && buffer.subarray(0, 8).equals(ACCOUNT_DISCRIMINATORS.M2_SELLER_V2);
        listing = parseM2Listing(buffer, version2);
      } else if (accountId.startsWith('tswap:')) listing = parseTSwapListing(buffer);
      else listing = parseTcompListing(buffer);
    } catch (error) {
      status.lastError = providerName + ' account decode: ' + error.message;
      return;
    }

    if (!listing) {
      const previous = listings.get(keyId);
      if (previous) {
        listings.delete(keyId);
        addEvent('LISTING_REMOVED_OR_UNSUPPORTED', previous);
      }
      status.activeListingsObserved = listings.size;
      return;
    }
    listing.accountId = accountId;
    listing.accountKey = accountId.split(':').slice(1).join(':');
    listing.provider = providerName;
    listing.updatedAt = new Date().toISOString();
    const previous = listings.get(keyId);
    // Reinsert updates at the end so the bounded cache evicts the least recently changed accounts.
    listings.delete(keyId);
    listings.set(keyId, listing);
    if (listings.size > 25000) listings.delete(listings.keys().next().value);
    status.activeListingsObserved = listings.size;
    addEvent(previous ? 'LISTING_UPDATED' : 'LISTING_OBSERVED', listing);
    maybePaperBuy(listing.mint, receivedAtNs, receivedAtIso);
  }

  function connect(provider) {
    const url = websocketUrl(provider.url);
    if (!url || stopped || sockets.has(provider.name)) return;
    let ws;
    try { ws = new WebSocket(url, { handshakeTimeout: 12000, perMessageDeflate: false }); }
    catch (error) { status.lastError = provider.name + ': ' + error.message; return; }
    sockets.set(provider.name, ws);
    const localSubs = [];
    ws.on('open', () => {
      status.connectedProviders = [...sockets.entries()].filter(([, socket]) => socket.readyState === WebSocket.OPEN).map(([name]) => name);
      const subscribe = (programId, venue, accountType, discriminator) => {
        const id = 100 + localSubs.length;
        localSubs.push({ id, venue, accountType });
        ws.send(JSON.stringify({ jsonrpc: '2.0', id,
          method: 'programSubscribe',
          params: [programId, { commitment: 'confirmed', encoding: 'base64',
            filters: [{ memcmp: { offset: 0, bytes: encodeBase58(discriminator) } }] }] }));
      };
      subscribe(PROGRAMS.MAGIC_EDEN_M2, 'Magic Eden', 'm2-seller', ACCOUNT_DISCRIMINATORS.M2_SELLER);
      subscribe(PROGRAMS.MAGIC_EDEN_M2, 'Magic Eden', 'm2-seller-v2', ACCOUNT_DISCRIMINATORS.M2_SELLER_V2);
      subscribe(PROGRAMS.TENSOR_TCOMP, 'Tensor', 'tcomp-list', TCOMP_LIST_STATE);
      subscribe(PROGRAMS.TENSOR_TSWAP, 'Tensor', 'tswap-list', ACCOUNT_DISCRIMINATORS.TSWAP_SINGLE_LISTING);
      status.subscriptions[provider.name] = localSubs.map(x => x.accountType);
    });
    ws.on('message', raw => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.id && message.result && !message.method) {
        const requested = localSubs.find(x => x.id === message.id);
        if (requested) subscriptions.set(provider.name + ':' + message.result, requested);
        return;
      }
      if (message.method !== 'programNotification') return;
      const sub = subscriptions.get(provider.name + ':' + message.params?.subscription);
      if (!sub) return;
      const result = message.params?.result;
      const account = result?.value;
      const accountKey = result?.pubkey;
      if (!accountKey || !account) return;
      const venueKey = sub.accountType === 'tswap-list' ? 'tswap:' + accountKey :
        sub.accountType === 'tcomp-list' ? 'tcomp:' + accountKey : 'm2:' + accountKey;
      handleAccount(provider.name, sub.venue, venueKey, account);
    });
    ws.on('error', error => { status.lastError = provider.name + ' WebSocket: ' + error.message; });
    ws.on('close', () => {
      sockets.delete(provider.name);
      for (const key of [...subscriptions.keys()]) if (key.startsWith(provider.name + ':')) subscriptions.delete(key);
      status.connectedProviders = [...sockets.entries()].filter(([, socket]) => socket.readyState === WebSocket.OPEN).map(([name]) => name);
      delete status.subscriptions[provider.name];
      if (!stopped) {
        const timer = setTimeout(() => connect(provider), 5000);
        timer.unref?.();
      }
    });
  }

  function start() {
    if (status.running) return;
    stopped = false;
    startedAt = new Date().toISOString();
    const usable = providers.filter(provider => websocketUrl(provider.url));
    status.enabled = usable.length > 0;
    status.running = status.enabled;
    for (const provider of usable) connect(provider);
    if (!usable.length) status.lastError = 'No RPC WebSocket provider configured';
  }

  function stop() {
    stopped = true;
    status.running = false;
    for (const ws of sockets.values()) { try { ws.close(); } catch {} }
    sockets.clear();
    subscriptions.clear();
  }

  function snapshot() {
    return {
      success: true,
      status: { ...status, connectedProviders: [...status.connectedProviders],
        subscriptions: { ...status.subscriptions }, startedAt },
      positions: positions.slice(0, 100),
      recentEvents: events.slice(0, 50)
    };
  }

  return { start, stop, snapshot };
}

module.exports = { createArbitragePaperEngine, parseM2Listing, parseTSwapListing, parseTcompListing, PROGRAMS };
