#!/usr/bin/env node
'use strict';

// Read-only Tensor program smoke test. This does not submit transactions,
// change wallet state, or modify the production Magic Eden sales pipeline.
const WebSocket = require('ws');

const PROGRAMS = [
  { name: 'Tensor Marketplace', id: 'TCMPhJdwDryooaGtiocG1u3xcYbRpiJzb283XfCZsDp' },
  { name: 'Tensor AMM', id: 'TAMM6ub33ij1mbetoMyVBLeKY5iP41i4UPUJQGkhfsg' }
];
const WS_URL = process.env.SOLANA_WS_URL || 'wss://api.mainnet-beta.solana.com/';
const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const DURATION_MS = Math.min(120000, Math.max(30000, Number(process.env.TENSOR_TEST_DURATION_MS) || 60000));
const MAX_TX_LOOKUPS = 8;

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function rpc(method, params) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(RPC_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'tensor-readonly-smoke', method, params }),
        signal: AbortSignal.timeout(15000)
      });
      const body = await response.json().catch(() => ({}));
      if (response.status === 429 || /rate.?limit|too many requests/i.test(body.error?.message || '')) {
        throw Object.assign(new Error(body.error?.message || 'RPC rate limited'), { retryable: true });
      }
      if (!response.ok || body.error) throw new Error(body.error?.message || 'RPC HTTP ' + response.status);
      return body.result;
    } catch (error) {
      lastError = error;
      if (attempt === 3 || !error.retryable) break;
      await sleep(1000 * (2 ** attempt));
    }
  }
  throw lastError || new Error('RPC request failed');
}

function tokenDeltas(meta) {
  const before = new Map((meta?.preTokenBalances || []).map(x => [
    String(x.accountIndex) + ':' + x.mint,
    { mint: x.mint, owner: x.owner || null, amount: Number(x.uiTokenAmount?.uiAmountString || 0) }
  ]));
  const after = new Map((meta?.postTokenBalances || []).map(x => [
    String(x.accountIndex) + ':' + x.mint,
    { mint: x.mint, owner: x.owner || null, amount: Number(x.uiTokenAmount?.uiAmountString || 0) }
  ]));
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].map(key => {
    const a = before.get(key), b = after.get(key);
    const item = b || a;
    return { mint: item.mint, owner: item.owner, delta: Number(((b?.amount || 0) - (a?.amount || 0)).toFixed(9)) };
  }).filter(x => x.delta !== 0).slice(0, 12);
}

async function main() {
  const events = new Map();
  let ws;
  let timer;
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  let opened = false;
  const subscriptionIds = new Map();

  ws = new WebSocket(WS_URL);
  ws.on('open', () => {
    opened = true;
    for (const program of PROGRAMS) {
      ws.send(JSON.stringify({
        jsonrpc: '2.0', id: program.name,
        method: 'logsSubscribe',
        params: [{ mentions: [program.id] }, { commitment: 'confirmed' }]
      }));
    }
    timer = setTimeout(resolveDone, DURATION_MS);
  });
  ws.on('message', raw => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (message.id && message.result && typeof message.result === 'number') {
      subscriptionIds.set(String(message.id), message.result);
      return;
    }
    if (message.method !== 'logsNotification') return;
    const value = message.params?.result?.value;
    const context = message.params?.result?.context;
    if (!value?.signature) return;
    const source = PROGRAMS.find(p => subscriptionIds.get(p.name) === message.params?.subscription);
    const key = value.signature;
    const entry = events.get(key) || {
      signature: key, slot: context?.slot || null, err: value.err || null,
      programs: [], instructionLogs: [], logs: (value.logs || []).slice(-18)
    };
    if (source && !entry.programs.includes(source.name)) entry.programs.push(source.name);
    for (const line of value.logs || []) {
      const match = line.match(/Program log: Instruction: ([A-Za-z0-9_]+)/);
      if (match && !entry.instructionLogs.includes(match[1])) entry.instructionLogs.push(match[1]);
    }
    events.set(key, entry);
  });
  ws.on('error', error => {
    console.error('WebSocket error:', error.message);
    resolveDone();
  });
  ws.on('close', () => resolveDone());

  await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error('WebSocket connection timed out')), 15000))])
    .catch(error => { if (!opened) throw error; });
  if (!opened) throw new Error('Could not open Solana public WebSocket connection');
  await done;
  if (timer) clearTimeout(timer);
  try { ws.close(); } catch {}

  const captured = [...events.values()];
  console.log(JSON.stringify({
    stage: 'websocket-capture',
    endpoint: WS_URL,
    durationMs: DURATION_MS,
    subscriptions: PROGRAMS.map(p => ({ name: p.name, id: p.id, subscriptionId: subscriptionIds.get(p.name) || null })),
    uniqueSignatures: captured.length,
    successfulNotifications: captured.filter(x => !x.err).length,
    failedNotifications: captured.filter(x => x.err).length
  }, null, 2));

  let lookedUp = 0, txErrors = 0, txNull = 0;
  for (const event of captured.filter(x => !x.err).slice(0, MAX_TX_LOOKUPS)) {
    await sleep(500);
    try {
      const tx = await rpc('getTransaction', [event.signature, {
        commitment: 'confirmed', encoding: 'jsonParsed', maxSupportedTransactionVersion: 1
      }]);
      if (!tx) { txNull++; console.log('TX_PENDING', event.signature); continue; }
      lookedUp++;
      const message = tx.transaction?.message || {};
      const keys = (message.accountKeys || []).map(x => typeof x === 'string' ? x : x.pubkey);
      const instructions = [
        ...(message.instructions || []),
        ...((tx.meta?.innerInstructions || []).flatMap(x => x.instructions || []))
      ];
      const invoked = [...new Set(instructions.map(ix => ix.programId || keys[ix.programIdIndex] || '').filter(Boolean))];
      const matchedPrograms = PROGRAMS.filter(p => invoked.includes(p.id)).map(p => p.name);
      console.log(JSON.stringify({
        signature: event.signature,
        slot: tx.slot,
        transactionError: tx.meta?.err || null,
        websocketPrograms: event.programs,
        transactionPrograms: matchedPrograms,
        instructionLogs: event.instructionLogs,
        tokenBalanceDeltas: tokenDeltas(tx.meta),
        feeLamports: tx.meta?.fee ?? null
      }));
    } catch (error) {
      txErrors++;
      console.log('TX_LOOKUP_ERROR', event.signature, error.message);
    }
  }

  console.log(JSON.stringify({
    stage: 'transaction-lookup',
    attempted: Math.min(captured.filter(x => !x.err).length, MAX_TX_LOOKUPS),
    lookedUp, txNull, txErrors,
    verdict: subscriptionIds.size === 2 && captured.length > 0 && lookedUp > 0
      ? 'LIVE_CAPTURE_AND_TX_LOOKUP_OK'
      : subscriptionIds.size === 2
        ? 'SUBSCRIPTIONS_OK_BUT_NO_USABLE_SAMPLE_IN_WINDOW'
        : 'SUBSCRIPTION_INCOMPLETE'
  }, null, 2));

  if (subscriptionIds.size !== 2) process.exitCode = 1;
}
main().catch(error => {
  console.error('TENSOR_SMOKE_TEST_FAILED:', error.stack || error.message);
  process.exitCode = 1;
});
