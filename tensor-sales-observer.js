'use strict';

const crypto = require('node:crypto');
const WebSocket = require('ws');

const PROGRAMS = [
  { name: 'Tensor Marketplace', id: 'TCMPhJdwDryooaGtiocG1u3xcYbRpiJzb283XfCZsDp' },
  { name: 'Tensor AMM', id: 'TAMM6ub33ij1mbetoMyVBLeKY5iP41i4UPUJQGkhfsg' },
  { name: 'Tensor Swap', id: 'TSWAPaqyCSx2KABk68Shruf4rp7CxcNi8hAsbdwmHbN' }
];
const TCOMP_EVENT = crypto.createHash('sha256').update('event:TcompEvent').digest().subarray(0, 8);
const TAMM_NOOP = crypto.createHash('sha256').update('global:tamm_noop').digest().subarray(0, 8);
const TSWAP_BUY_SELL_EVENT = crypto.createHash('sha256').update('event:BuySellEvent').digest().subarray(0, 8);

function decodeBase58(value) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error('Invalid base58');
    number = number * 58n + BigInt(digit);
  }
  const bytes = [];
  while (number > 0n) { bytes.unshift(Number(number & 255n)); number >>= 8n; }
  let zeros = 0;
  while (zeros < value.length && value[zeros] === '1') zeros++;
  return Buffer.from([...Array(zeros).fill(0), ...bytes]);
}
function encodeBase58(buffer) {
  let number = 0n;
  for (const byte of buffer) number = (number << 8n) + BigInt(byte);
  let encoded = '';
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  while (number > 0n) { const digit = Number(number % 58n); encoded = alphabet[digit] + encoded; number /= 58n; }
  let zeros = 0;
  while (zeros < buffer.length && buffer[zeros] === 0) zeros++;
  return '1'.repeat(zeros) + (encoded || '');
}
function decodeTcompEvent(data) {
  try {
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data, 'base64');
    // Anchor emits TcompEvent through sol_log_data: discriminator + enum variant + TakeEvent.
    if (raw.length < 9 || !raw.subarray(0, 8).equals(TCOMP_EVENT) || raw.readUInt8(8) !== 1) return null;
    let offset = 9;
    const taker = encodeBase58(raw.subarray(offset, offset + 32)); offset += 32;
    const bidTag = raw.readUInt8(offset++); let bidId = null;
    if (bidTag === 1) { bidId = encodeBase58(raw.subarray(offset, offset + 32)); offset += 32; }
    else if (bidTag !== 0) return null;
    const targetVariant = raw.readUInt8(offset++);
    const targetId = encodeBase58(raw.subarray(offset, offset + 32)); offset += 32;
    const fieldTag = raw.readUInt8(offset++); let fieldVariant = null;
    if (fieldTag === 1) fieldVariant = raw.readUInt8(offset++);
    else if (fieldTag !== 0) return null;
    const fieldIdTag = raw.readUInt8(offset++); let fieldId = null;
    if (fieldIdTag === 1) { fieldId = encodeBase58(raw.subarray(offset, offset + 32)); offset += 32; }
    else if (fieldIdTag !== 0) return null;
    if (raw.length < offset + 8 + 4 + 8 * 4 + 1) return null;
    const amountLamports = Number(raw.readBigUInt64LE(offset)); offset += 8;
    const quantity = raw.readUInt32LE(offset); offset += 4;
    const tcompFeeLamports = Number(raw.readBigUInt64LE(offset)); offset += 8;
    const takerBrokerFeeLamports = Number(raw.readBigUInt64LE(offset)); offset += 8;
    const makerBrokerFeeLamports = Number(raw.readBigUInt64LE(offset)); offset += 8;
    const creatorFeeLamports = Number(raw.readBigUInt64LE(offset)); offset += 8;
    const currencyTag = raw.readUInt8(offset++); let currency = null;
    if (currencyTag === 1) { currency = encodeBase58(raw.subarray(offset, offset + 32)); offset += 32; }
    else if (currencyTag !== 0) return null;
    const assetTag = raw.readUInt8(offset++); let assetId = null;
    if (assetTag === 1) { assetId = encodeBase58(raw.subarray(offset, offset + 32)); offset += 32; }
    else if (assetTag !== 0) return null;
    if (!assetId || !amountLamports || !quantity) return null;
    return { event: 'Taker', taker, bidId, targetVariant, targetId, fieldVariant, fieldId,
      amountLamports, quantity, currency, assetId, tcompFeeLamports,
      takerBrokerFeeLamports, makerBrokerFeeLamports, creatorFeeLamports };
  } catch { return null; }
}
function decodeTammEvent(data) {
  try {
    const raw = decodeBase58(data);
    if (raw.length < 41 || !raw.subarray(0, 8).equals(TAMM_NOOP) || raw.readUInt8(8) !== 0) return null;
    const currentPriceLamports = Number(raw.readBigUInt64LE(9));
    return currentPriceLamports > 0 ? { event: 'BuySellEvent', currentPriceLamports } : null;
  } catch { return null; }
}
function getTransactionInstructions(tx) {
  return [
    ...(tx.transaction?.message?.instructions || []),
    ...((tx.meta?.innerInstructions || []).flatMap(group => group.instructions || []))
  ];
}
function getMintDeltas(tx) {
  const before = new Map(), after = new Map();
  for (const b of tx.meta?.preTokenBalances || []) {
    if (Number(b.uiTokenAmount?.decimals) === 0 && b.mint) before.set(b.accountIndex + ':' + b.mint, { mint: b.mint, amount: Number(b.uiTokenAmount?.amount || 0) });
  }
  for (const b of tx.meta?.postTokenBalances || []) {
    if (Number(b.uiTokenAmount?.decimals) === 0 && b.mint) after.set(b.accountIndex + ':' + b.mint, { mint: b.mint, amount: Number(b.uiTokenAmount?.amount || 0) });
  }
  const keys = new Set([...before.keys(), ...after.keys()]);
  const mints = new Map();
  for (const key of keys) {
    const a = before.get(key), b = after.get(key), item = b || a;
    const delta = (b?.amount || 0) - (a?.amount || 0);
    if (delta) mints.set(item.mint, (mints.get(item.mint) || 0) + delta);
  }
  return [...mints.entries()].filter(([, delta]) => delta !== 0).map(([mint, delta]) => ({ mint, delta }));
}
function decodeTensorTransaction(tx, signature) {
  if (!tx || tx.meta?.err) return [];
  const instructions = getTransactionInstructions(tx);
  const events = [];
  // Anchor events are emitted in Program data log lines, not instruction data.
  // A transaction can contain several such events; inspect every one.
  for (const line of (tx.meta?.logMessages || [])) {
    if (!line.startsWith('Program data: ')) continue;
    let rawEvent;
    try { rawEvent = Buffer.from(line.slice('Program data: '.length), 'base64'); } catch { continue; }
    const mintDeltas = getMintDeltas(tx);
    if (rawEvent.length > 9 && rawEvent.subarray(0, 8).equals(TCOMP_EVENT)) {
      const event = decodeTcompEvent(rawEvent);
      if (event && !event.currency) {
        events.push({ marketplace: 'Tensor Marketplace', mint: event.assetId,
          price: event.amountLamports / 1e9 / event.quantity, priceCurrency: 'SOL',
          quantity: event.quantity, signature });
      }
    }
    if (rawEvent.length >= 40 && rawEvent.subarray(0, 8).equals(TSWAP_BUY_SELL_EVENT) && mintDeltas.length === 1) {
      const currentPriceLamports = Number(rawEvent.readBigUInt64LE(8));
      if (currentPriceLamports > 0) events.push({ marketplace: 'Tensor Swap', mint: mintDeltas[0].mint,
        price: currentPriceLamports / 1e9, priceCurrency: 'SOL',
        quantity: Math.max(1, Math.abs(mintDeltas[0].delta)), signature });
    }
  }
  for (const ix of instructions) {
    if (ix.programId === PROGRAMS[0].id && typeof ix.data === 'string') {
      const event = decodeTcompEvent(ix.data);
      if (event && !event.currency) {
        events.push({ marketplace: 'Tensor Marketplace', mint: event.assetId,
          price: event.amountLamports / 1e9 / event.quantity, priceCurrency: 'SOL',
          quantity: event.quantity, signature });
      }
    }
    if (ix.programId === PROGRAMS[1].id && typeof ix.data === 'string') {
      const event = decodeTammEvent(ix.data);
      if (!event) continue;
      const mintDeltas = getMintDeltas(tx);
      if (mintDeltas.length !== 1) continue;
      events.push({ marketplace: 'Tensor AMM', mint: mintDeltas[0].mint,
        price: event.currentPriceLamports / 1e9, priceCurrency: 'SOL',
        quantity: Math.abs(mintDeltas[0].delta), signature });
    }
  }
  const unique = new Map();
  for (const event of events) unique.set(event.marketplace + ':' + event.mint, event);
  return [...unique.values()];
}
function websocketUrl(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : parsed.protocol === 'http:' ? 'ws:' : parsed.protocol;
    return parsed.toString();
  } catch { return null; }
}

function createTensorSalesObserver({ providers = [], rpc, enrichMint, maxSales = 500 } = {}) {
  const sales = [];
  const seen = new Set();
  const checkedSignatures = new Set();
  const inFlight = new Set();
  const queued = new Set();
  const queue = [];
  const sockets = new Map();
  const status = {
    enabled: false, running: false, connectedProviders: [], subscriptions: {},
    lastMessageAt: null, lastSaleAt: null, lastError: null,
    notifications: 0, transactionsChecked: 0, decodedSales: 0, droppedQueueItems: 0
  };
  let active = 0;
  const concurrency = 3;
  let stopped = false;

  function addSale(event, tx) {
    const key = event.signature + ':' + event.mint;
    if (seen.has(key)) return;
    seen.add(key);
    const sale = {
      signature: event.signature, mint: event.mint, name: event.mint,
      marketplace: event.marketplace, price: event.price,
      priceCurrency: event.priceCurrency, quantity: event.quantity || 1,
      time: tx.blockTime ? tx.blockTime * 1000 : Date.now(),
      source: 'Solana confirmed transaction event'
    };
    sales.unshift(sale);
    if (sales.length > maxSales) sales.length = maxSales;
    while (seen.size > maxSales * 4) seen.delete(seen.values().next().value);
    status.decodedSales++;
    status.lastSaleAt = new Date(sale.time).toISOString();
    if (typeof enrichMint === 'function') {
      Promise.resolve(enrichMint(event.mint)).then(metadata => {
        if (!metadata) return;
        const row = sales.find(item => item.signature === event.signature && item.mint === event.mint);
        if (row) row.name = metadata.name || metadata.title || row.name;
      }).catch(() => {});
    }
  }
  async function processSignature(signature) {
    try {
      const tx = await rpc('getTransaction', [signature, {
        encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 1
      }]);
      status.transactionsChecked++;
      if (!tx) return false;
      for (const event of decodeTensorTransaction(tx, signature)) addSale(event, tx);
      return true;
    } catch (error) {
      status.lastError = 'Tensor transaction lookup: ' + error.message;
      return false;
    }
  }
  function pump() {
    while (!stopped && active < concurrency && queue.length) {
      const signature = queue.shift();
      queued.delete(signature);
      if (checkedSignatures.has(signature) || inFlight.has(signature)) continue;
      active++;
      inFlight.add(signature);
      processSignature(signature).then(ok => { if (ok) checkedSignatures.add(signature); }).finally(() => { inFlight.delete(signature); active--; pump(); });
    }
  }
  function enqueue(signature) {
    if (!signature || checkedSignatures.has(signature) || inFlight.has(signature) || queued.has(signature)) return;
    if (queue.length >= 2000) { status.droppedQueueItems++; return; }
    queued.add(signature); queue.push(signature); pump();
  }
  function connect(provider) {
    const url = websocketUrl(provider.url);
    if (!url || stopped || sockets.has(provider.name)) return;
    let ws;
    try { ws = new WebSocket(url, { handshakeTimeout: 12000, maxPayload: 1024 * 1024 }); }
    catch (error) { status.lastError = provider.name + ' WebSocket: ' + error.message; return; }
    sockets.set(provider.name, ws);
    ws.on('open', () => {
      status.connectedProviders = [...sockets.entries()].filter(([, socket]) => socket.readyState === WebSocket.OPEN).map(([name]) => name);
      for (const program of PROGRAMS) {
        ws.send(JSON.stringify({ jsonrpc: '2.0', id: provider.name + ':' + program.name,
          method: 'logsSubscribe', params: [{ mentions: [program.id] }, { commitment: 'confirmed' }] }));
      }
    });
    ws.on('message', raw => {
      let message;
      try { message = JSON.parse(raw.toString()); } catch { return; }
      if (message.id && message.result !== undefined) {
        status.subscriptions[provider.name + ':' + message.id.split(':').slice(1).join(':')] = message.result;
        return;
      }
      if (message.method !== 'logsNotification') return;
      const value = message.params?.result?.value;
      if (!value?.signature || value.err) return;
      status.notifications++;
      status.lastMessageAt = new Date().toISOString();
      enqueue(value.signature);
    });
    ws.on('error', error => { status.lastError = provider.name + ' WebSocket: ' + error.message; });
    ws.on('close', () => {
      sockets.delete(provider.name);
      status.connectedProviders = [...sockets.entries()].filter(([, socket]) => socket.readyState === WebSocket.OPEN).map(([name]) => name);
      if (!stopped) setTimeout(() => connect(provider), 5000).unref?.();
    });
  }
  function start() {
    if (status.running) return;
    stopped = false;
    const usable = providers.filter(provider => provider.url);
    status.enabled = usable.length > 0;
    status.running = status.enabled;
    for (const provider of usable) connect(provider);
  }
  function stop() {
    stopped = true; status.running = false;
    for (const ws of sockets.values()) { try { ws.close(); } catch {} }
    sockets.clear();
  }
  function getSales(minutes = 15) {
    const cutoff = Date.now() - Math.max(1, Math.min(1440, Number(minutes) || 15)) * 60000;
    return sales.filter(sale => sale.time >= cutoff).slice(0, 200);
  }
  function getStatus() {
    return { ...status, connectedProviders: [...status.connectedProviders],
      subscriptions: { ...status.subscriptions }, queuedSignatures: queue.length,
      activeLookups: active, salesRetained: sales.length, checkedSignatures: checkedSignatures.size, programs: PROGRAMS };
  }
  return { start, stop, getSales, getStatus, decodeTensorTransaction };
}

module.exports = { createTensorSalesObserver, decodeTensorTransaction, PROGRAMS };
