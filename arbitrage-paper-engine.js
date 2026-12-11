'use strict';

const crypto = require('node:crypto');

const PROGRAMS = {
  MAGIC_EDEN_M2: 'M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K',
  TENSOR_TCOMP: 'TCMPhJdwDryooaGtiocG1u3xcYbRpiJzb283XfCZsDp'
};
const ZERO_KEY = '11111111111111111111111111111111';
const ACCOUNT_DISCRIMINATORS = {
  M2_SELLER: crypto.createHash('sha256').update('account:SellerTradeState').digest().subarray(0, 8),
  M2_SELLER_V2: crypto.createHash('sha256').update('account:SellerTradeStateV2').digest().subarray(0, 8),
  M2_BUYER: crypto.createHash('sha256').update('account:BuyerTradeState').digest().subarray(0, 8),
  M2_BUYER_V2: crypto.createHash('sha256').update('account:BuyerTradeStateV2').digest().subarray(0, 8),
  TCOMP_LIST: Buffer.from([78, 242, 89, 138, 161, 221, 176, 75]),
  TCOMP_BID: crypto.createHash('sha256').update('account:BidState').digest().subarray(0, 8)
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

function validExpiry(expiry) {
  return !expiry || expiry <= 0 || expiry > Math.floor(Date.now() / 1000);
}

function parseM2Listing(buffer, version2 = false) {
  const minimum = version2 ? 225 : 193;
  const discriminator = version2 ? ACCOUNT_DISCRIMINATORS.M2_SELLER_V2 : ACCOUNT_DISCRIMINATORS.M2_SELLER;
  if (buffer.length < minimum || !buffer.subarray(0, 8).equals(discriminator)) return null;
  const seller = encodeBase58(buffer.subarray(40, 72));
  const priceLamports = readU64(buffer, 104);
  const mint = encodeBase58(buffer.subarray(112, 144));
  const expiry = Number(readI64(buffer, 185));
  if (version2 && encodeBase58(buffer.subarray(193, 225)) !== ZERO_KEY) return null;
  if (!priceLamports || !validExpiry(expiry)) return null;
  return { venue: 'Magic Eden', protocol: 'M2', side: 'LISTING', seller, mint, priceSol: Number(priceLamports) / 1e9, expiry };
}

function parseM2Bid(buffer, version2 = false) {
  const minimum = version2 ? 195 : 161;
  const discriminator = version2 ? ACCOUNT_DISCRIMINATORS.M2_BUYER_V2 : ACCOUNT_DISCRIMINATORS.M2_BUYER;
  if (buffer.length < minimum || !buffer.subarray(0, 8).equals(discriminator)) return null;
  const buyer = encodeBase58(buffer.subarray(40, 72));
  const priceLamports = readU64(buffer, 104);
  const mint = encodeBase58(buffer.subarray(112, 144));
  const expiry = Number(readI64(buffer, 153));
  if (version2 && encodeBase58(buffer.subarray(163, 195)) !== ZERO_KEY) return null;
  if (!priceLamports || !validExpiry(expiry)) return null;
  return { venue: 'Magic Eden', protocol: 'M2', side: 'BID', buyer, mint, priceSol: Number(priceLamports) / 1e9, expiry };
}

function parseTcompListing(buffer) {
  if (buffer.length < 92 || !buffer.subarray(0, 8).equals(ACCOUNT_DISCRIMINATORS.TCOMP_LIST)) return null;
  const seller = encodeBase58(buffer.subarray(10, 42));
  const mint = encodeBase58(buffer.subarray(42, 74));
  const amount = readU64(buffer, 74);
  const currencyTag = buffer.readUInt8(82);
  if (currencyTag !== 0) return null; // currency=None is native SOL
  const expiry = Number(readI64(buffer, 83));
  const privateTakerTag = buffer.readUInt8(91);
  if (privateTakerTag !== 0) return null; // private listings are not executable by everyone
  if (!amount || !validExpiry(expiry)) return null;
  return { venue: 'Tensor', protocol: 'TCOMP', side: 'LISTING', seller, mint, priceSol: Number(amount) / 1e9, expiry };
}

function parseTcompBid(buffer) {
  // Tensor BidState: only asset-specific, unfiltered, public, native-SOL bids are matched.
  if (buffer.length < 135 || !buffer.subarray(0, 8).equals(ACCOUNT_DISCRIMINATORS.TCOMP_BID)) return null;
  const owner = encodeBase58(buffer.subarray(10, 42));
  const targetType = buffer.readUInt8(74); // Target::AssetId = 0; collection whitelist bids are excluded
  if (targetType !== 0) return null;
  const mint = encodeBase58(buffer.subarray(75, 107));
  const fieldTag = buffer.readUInt8(107);
  if (fieldTag !== 0) return null; // no trait/name-filtered bids
  const fieldIdTag = buffer.readUInt8(108);
  if (fieldIdTag !== 0) return null;
  const quantity = buffer.readUInt32LE(109);
  const filledQuantity = buffer.readUInt32LE(113);
  const amount = readU64(buffer, 117);
  const currencyTag = buffer.readUInt8(125);
  if (currencyTag !== 0) return null;
  const expiry = Number(readI64(buffer, 126));
  const privateTakerTag = buffer.readUInt8(134);
  if (privateTakerTag !== 0 || filledQuantity >= quantity) return null;
  if (!amount || !validExpiry(expiry)) return null;
  return { venue: 'Tensor', protocol: 'TCOMP', side: 'BID', buyer: owner, mint, priceSol: Number(amount) / 1e9, expiry };
}

function createArbitragePaperEngine({ providers = [], maxPositions = 250, maxEvents = 100 } = {}) {
  const WebSocket = require('ws');
  const sockets = new Map();
  const subscriptions = new Map();
  const listings = new Map();
  const bids = new Map();
  const paperedMints = new Set();
  const positions = [];
  const events = [];
  const latencySamples = [];
  let stopped = false;
  let startedAt = null;
  const status = {
    enabled: false, running: false, connectedProviders: [], subscriptions: {},
    eventsReceived: 0, activeListingsObserved: 0, activeBidsObserved: 0,
    opportunities: 0, paperBuys: 0, lastEventAt: null, lastError: null,
    avgPaperLatencyMs: null, mode: 'PAPER_ONLY',
    discovery: 'WEBSOCKET_LISTING_AND_ASSET_BID_ACCOUNT_UPDATES_NO_INITIAL_SCAN',
    note: 'Only new account updates observed after startup are considered. No REST listing scan, no collection-wide bids, and no TSWAP decoder until its account layout is verified.'
  };

  function addEvent(type, item, extra = {}) {
    events.unshift({ type, venue: item?.venue || null, protocol: item?.protocol || null,
      mint: item?.mint || null, priceSol: item?.priceSol ?? null, at: new Date().toISOString(), ...extra });
    if (events.length > maxEvents) events.length = maxEvents;
  }

  function liveItems(map, mint) {
    const now = Math.floor(Date.now() / 1000);
    return [...map.values()].filter(item => item.mint === mint && item.priceSol > 0 && validExpiry(item.expiry) &&
      (!item.expiry || item.expiry <= 0 || item.expiry > now));
  }

  function maybePaperBuy(mint, receivedAtNs, receivedAtIso) {
    if (paperedMints.has(mint)) return;
    const mintListings = liveItems(listings, mint);
    const mintBids = liveItems(bids, mint);
    const pairs = [];
    for (const listing of mintListings) for (const bid of mintBids) {
      if (listing.venue === bid.venue) continue;
      const estimatedBuyCost = listing.priceSol * 1.02;
      const estimatedSellReturn = bid.priceSol * 0.98;
      const estimatedNet = estimatedSellReturn - estimatedBuyCost;
      if (estimatedNet > 0) pairs.push({ listing, bid, estimatedBuyCost, estimatedSellReturn, estimatedNet,
        grossSpreadPct: ((bid.priceSol - listing.priceSol) / listing.priceSol) * 100 });
    }
    pairs.sort((a, b) => b.estimatedNet - a.estimatedNet);
    const best = pairs[0];
    if (!best) return;

    const latencyMs = Number(process.hrtime.bigint() - receivedAtNs) / 1e6;
    latencySamples.push(latencyMs);
    if (latencySamples.length > 100) latencySamples.shift();
    paperedMints.add(mint);
    status.opportunities++;
    status.paperBuys++;
    status.avgPaperLatencyMs = latencySamples.reduce((a, b) => a + b, 0) / latencySamples.length;
    const position = {
      id: mint + ':' + Date.now(), mint, name: mint, status: 'PAPER_BUY_OPEN',
      buyVenue: best.listing.venue, buyProtocol: best.listing.protocol, buyPriceSol: best.listing.priceSol,
      sellVenue: best.bid.venue, sellProtocol: best.bid.protocol, expectedSellPriceSol: best.bid.priceSol,
      grossSpreadPct: best.grossSpreadPct, estimatedBuyCostSol: best.estimatedBuyCost,
      estimatedSellReturnSol: best.estimatedSellReturn, estimatedNetProfitSol: best.estimatedNet,
      feeAssumption: '2% buy + 2% sell; royalties excluded',
      latencyMs, observedAt: receivedAtIso, paperExecutedAt: new Date().toISOString(),
      buyUrl: best.listing.venue === 'Magic Eden' ? 'https://magiceden.io/item-details/' + mint : 'https://www.tensor.trade/item/' + mint,
      sellUrl: best.bid.venue === 'Magic Eden' ? 'https://magiceden.io/item-details/' + mint : 'https://www.tensor.trade/item/' + mint
    };
    positions.unshift(position);
    if (positions.length > maxPositions) positions.length = maxPositions;
    addEvent('PAPER_BUY', best.listing, { expectedSellVenue: best.bid.venue, expectedBidSol: best.bid.priceSol,
      estimatedNetProfitSol: best.estimatedNet, latencyMs });
  }

  function handleAccount(providerName, accountType, accountId, account) {
    const receivedAtNs = process.hrtime.bigint();
    const receivedAtIso = new Date().toISOString();
    status.eventsReceived++;
    status.lastEventAt = receivedAtIso;
    const targetMap = accountType.endsWith('-bid') ? bids : listings;
    const keyId = accountType + ':' + accountId;
    if (!Number(account?.lamports || 0) || !Array.isArray(account?.data) || typeof account.data[0] !== 'string') {
      const previous = targetMap.get(keyId);
      targetMap.delete(keyId);
      if (previous) addEvent(accountType.endsWith('-bid') ? 'BID_REMOVED' : 'LISTING_REMOVED', previous);
      status.activeListingsObserved = listings.size;
      status.activeBidsObserved = bids.size;
      return;
    }

    let buffer;
    try { buffer = Buffer.from(account.data[0], 'base64'); } catch { return; }
    let item = null;
    try {
      switch (accountType) {
        case 'm2-seller': item = parseM2Listing(buffer, false); break;
        case 'm2-seller-v2': item = parseM2Listing(buffer, true); break;
        case 'm2-buyer': item = parseM2Bid(buffer, false); break;
        case 'm2-buyer-v2': item = parseM2Bid(buffer, true); break;
        case 'tcomp-list': item = parseTcompListing(buffer); break;
        case 'tcomp-bid': item = parseTcompBid(buffer); break;
      }
    } catch (error) {
      status.lastError = providerName + ' ' + accountType + ' decode: ' + error.message;
      return;
    }

    if (!item) {
      const previous = targetMap.get(keyId);
      if (previous) {
        targetMap.delete(keyId);
        addEvent(accountType.endsWith('-bid') ? 'BID_REMOVED_OR_UNSUPPORTED' : 'LISTING_REMOVED_OR_UNSUPPORTED', previous);
      }
      status.activeListingsObserved = listings.size;
      status.activeBidsObserved = bids.size;
      return;
    }
    item.accountId = accountId;
    item.provider = providerName;
    item.updatedAt = receivedAtIso;
    const previous = targetMap.get(keyId);
    targetMap.delete(keyId);
    targetMap.set(keyId, item);
    if (targetMap.size > 25000) targetMap.delete(targetMap.keys().next().value);
    status.activeListingsObserved = listings.size;
    status.activeBidsObserved = bids.size;
    addEvent(previous ? (accountType.endsWith('-bid') ? 'BID_UPDATED' : 'LISTING_UPDATED') :
      (accountType.endsWith('-bid') ? 'BID_OBSERVED' : 'LISTING_OBSERVED'), item);
    maybePaperBuy(item.mint, receivedAtNs, receivedAtIso);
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
      const subscribe = (programId, accountType, discriminator) => {
        const id = 100 + localSubs.length;
        localSubs.push({ id, accountType });
        ws.send(JSON.stringify({ jsonrpc: '2.0', id, method: 'programSubscribe',
          params: [programId, { commitment: 'confirmed', encoding: 'base64',
            filters: [{ memcmp: { offset: 0, bytes: encodeBase58(discriminator) } }] }] }));
      };
      subscribe(PROGRAMS.MAGIC_EDEN_M2, 'm2-seller', ACCOUNT_DISCRIMINATORS.M2_SELLER);
      subscribe(PROGRAMS.MAGIC_EDEN_M2, 'm2-seller-v2', ACCOUNT_DISCRIMINATORS.M2_SELLER_V2);
      subscribe(PROGRAMS.MAGIC_EDEN_M2, 'm2-buyer', ACCOUNT_DISCRIMINATORS.M2_BUYER);
      subscribe(PROGRAMS.MAGIC_EDEN_M2, 'm2-buyer-v2', ACCOUNT_DISCRIMINATORS.M2_BUYER_V2);
      subscribe(PROGRAMS.TENSOR_TCOMP, 'tcomp-list', ACCOUNT_DISCRIMINATORS.TCOMP_LIST);
      subscribe(PROGRAMS.TENSOR_TCOMP, 'tcomp-bid', ACCOUNT_DISCRIMINATORS.TCOMP_BID);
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
      handleAccount(provider.name, sub.accountType, accountKey, account);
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

module.exports = {
  createArbitragePaperEngine, parseM2Listing, parseM2Bid,
  parseTcompListing, parseTcompBid, PROGRAMS
};
