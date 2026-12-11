const express = require('express');
const http = require('http');
const fs = require('fs');
const path = require('path');
const revealWatcher = require('./reveal-watcher');
const { fetchRecentActivityPages, getMagicEdenActivityScanPlan } = require('./magiceden-activity-pages');
const { PROGRAMS: MAGIC_EDEN_PROGRAMS, inspectProgramTransaction, findMatchingMagicEdenSaleActivity, isRetryableRpcError } = require('./magiceden-program-monitor');
const { createQuickNodeClient } = require('./quicknode-client');
const { createProgramCursorState, bootstrapProgramCursor, buildProgramSignatureRequest, appendProgramSignaturePage, commitProgramCursor, findNewestEligibleProgramQueueIndex, getProgramQueueMetrics } = require('./magiceden-program-cursor');
const { createPriorityRequestScheduler } = require('./magiceden-request-scheduler');
const { recordCollectionCooldownSkip } = require('./magiceden-collection-cooldown');
const { createTensorSalesObserver } = require('./tensor-sales-observer');
const { createArbitragePaperEngine } = require('./arbitrage-paper-engine');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 8080;
const API_SH_KEY = process.env.API_SH_KEY;
const API_SH_BASE = 'https://api.api.sh';
const BITQUERY_CLIENT_ID = process.env.BITQUERY_CLIENT_ID;
const BITQUERY_CLIENT_SECRET = process.env.BITQUERY_CLIENT_SECRET;
const BITQUERY_TOKEN_URL = 'https://oauth2.bitquery.io/oauth2/token';
const BITQUERY_GRAPHQL_URL = 'https://streaming.bitquery.io/graphql';
const QUICKNODE_RPC_URL = process.env.QUICKNODE_RPC_URL;
const ALCHEMY_SOLANA_RPC_URL = process.env.ALCHEMY_SOLANA_RPC_URL || (process.env.ALCHEMY_API_KEY ? 'https://solana-mainnet.g.alchemy.com/v2/' + process.env.ALCHEMY_API_KEY : null);
const quicknodeClient = createQuickNodeClient({ url: QUICKNODE_RPC_URL, minIntervalMs: 550 });
const alchemyClient = createQuickNodeClient({ url: ALCHEMY_SOLANA_RPC_URL, minIntervalMs: 500 });

const tensorSalesObserver = createTensorSalesObserver({
  providers: [
    { name: 'Alchemy', url: ALCHEMY_SOLANA_RPC_URL },
    { name: 'QuickNode', url: QUICKNODE_RPC_URL }
  ],
  rpc: async (method, params) => {
    const providers = [
      { name: 'Alchemy', configured: Boolean(ALCHEMY_SOLANA_RPC_URL), request: (m, p) => alchemyClient.request(m, p) },
      { name: 'QuickNode', configured: Boolean(QUICKNODE_RPC_URL), request: (m, p) => quicknodeClient.request(m, p) }
    ].filter(provider => provider.configured);
    let lastError;
    for (let i = 0; i < providers.length; i++) {
      try { return await providers[i].request(method, params); }
      catch (error) {
        lastError = error;
        if (i === providers.length - 1 || !isRetryableRpcError(error)) throw error;
        console.warn('Tensor RPC provider fallback:', providers[i].name, 'to', providers[i + 1].name, error.message);
      }
    }
    throw lastError || new Error('No Tensor RPC provider configured');
  },
  enrichMint: async mint => {
    const payload = await magicEdenGet('/tokens/' + encodeURIComponent(mint), {}, { priority: 2 });
    const token = payload?.token || payload?.nft || payload?.item || payload || {};
    return { name: pickText(token.name, token.title, token.metadata?.name, token.json?.name, token.content?.metadata?.name) };
  }
});
const arbitragePaperEngine = createArbitragePaperEngine({
  // QuickNode is the verified WebSocket provider for this project.
  providers: [{ name: 'QuickNode', url: QUICKNODE_RPC_URL }]
});

const MAGIC_EDEN_API_BASE = 'https://api-mainnet.magiceden.dev/v2';
const magicEdenScheduler = createPriorityRequestScheduler({ minIntervalMs: 1000, maxIntervalMs: 5000 });
// One shared paced lane: hot activity scans outrank directory backfill. A 429
// slows the whole lane so independent scanners cannot continue at the old rate.
let bitqueryToken = null;
let bitqueryTokenExpiresAt = 0;

async function getBitqueryToken() {
  if (bitqueryToken && Date.now() < bitqueryTokenExpiresAt - 60000) return bitqueryToken;
  if (!BITQUERY_CLIENT_ID || !BITQUERY_CLIENT_SECRET) {
    const error = new Error('Bitquery client credentials are not configured');
    error.status = 503;
    throw error;
  }
  const form = new URLSearchParams({
    grant_type: 'client_credentials',
    client_id: BITQUERY_CLIENT_ID,
    client_secret: BITQUERY_CLIENT_SECRET,
    scope: 'api'
  });
  const response = await fetch(BITQUERY_TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'accept': 'application/json' },
    body: form,
    signal: AbortSignal.timeout(20000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.access_token) {
    const error = new Error(payload.error_description || payload.error || 'Bitquery OAuth token request failed');
    error.status = response.status || 502;
    throw error;
  }
  bitqueryToken = payload.access_token;
  bitqueryTokenExpiresAt = Date.now() + (Number(payload.expires_in) || 3600) * 1000;
  return bitqueryToken;
}

async function bitqueryGraphql(query) {
  const token = await getBitqueryToken();
  const response = await fetch(BITQUERY_GRAPHQL_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'authorization': 'Bearer ' + token, 'accept': 'application/json' },
    body: JSON.stringify({ query }),
    signal: AbortSignal.timeout(30000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.errors?.[0]?.message || 'Bitquery GraphQL request failed');
    error.status = response.status || 502;
    error.details = payload.errors || undefined;
    throw error;
  }
  return payload;
}


app.use(express.json({ limit: '32kb' }));
app.use(express.static('public'));

async function apiShGet(path, query = {}) {
  if (!API_SH_KEY) {
    const error = new Error('API_SH_KEY is not configured on this NFT Aggregator service');
    error.status = 503;
    throw error;
  }

  const url = new URL(path, API_SH_BASE);
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && String(value).length) {
      url.searchParams.set(key, String(value));
    }
  }

  const response = await fetch(url, {
    method: 'GET',
    headers: { 'x-api-key': API_SH_KEY, 'accept': 'application/json' },
    signal: AbortSignal.timeout(30000)
  });

  const bodyText = await response.text();
  let body;
  try { body = JSON.parse(bodyText); }
  catch { body = { raw: bodyText.slice(0, 2000) }; }

  if (!response.ok) {
    const error = new Error(body?.error || body?.message || `API.SH returned HTTP ${response.status}`);
    error.status = response.status;
    error.details = body;
    throw error;
  }
  return body;
}


const directoryCache = { at: 0, data: null };
const salesCache = new Map();
const salesPending = new Map();
let bitquerySalesSnapshot = { at: 0, data: null, pending: null };
const collectionLookupCache = new Map();
const collectionLookupPending = new Map();
const listingsCache = new Map();
const traitAttributesCache = new Map();
const traitListingsCache = new Map();
const activitiesCache = new Map();
const launchCache = { at: 0, data: null };
let launchScanError = null;

function quicknodeRpc(method, params) {
  return quicknodeClient.request(method, params);
}

async function getRecentSolanaMints() {
  if (launchCache.data && Date.now() - launchCache.at < 45000) return launchCache.data;
  if (!QUICKNODE_RPC_URL) return { configured: false, scannedAt: null, assets: [], collections: [], note: 'Add QUICKNODE_RPC_URL to enable Solana mint discovery.' };
  if (!BITQUERY_CLIENT_ID || !BITQUERY_CLIENT_SECRET) {
    return { configured: false, scannedAt: null, assets: [], collections: [], note: 'Bitquery credentials are required for recent mint discovery.' };
  }

  // Discover creation instructions across Token Metadata (standard NFTs),
  // Bubblegum (compressed NFTs), and MPL Core. This is deliberately separate
  // from the marketplace sales/collection pipeline.
  const tokenMetadataProgram = 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s';
  const bubblegumProgram = 'BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPUY';
  const coreProgram = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d';
  const launchMyNftProgram = 'ArAA6CZC123yMJLUe4uisBEgvfuw2WEvex9iFmFCYiXv';
  const query = 'query { Solana { Instructions(limit: {count: 100}, orderBy: {descending: Block_Time}, where: {Transaction: {Result: {Success: true}}, any: [' +
    '{Instruction: {Program: {Address: {is: "' + tokenMetadataProgram + '"}, Method: {in: ["CreateMetadataAccount", "CreateMetadataAccountV2", "CreateMetadataAccountV3", "CreateV1"]}}}} ' +
    '{Instruction: {Program: {Address: {is: "' + bubblegumProgram + '"}, Method: {in: ["MintV1", "MintToCollectionV1", "MintV2"]}}}} ' +
    '{Instruction: {Program: {Address: {is: "' + coreProgram + '"}, Method: {in: ["create", "createV1"]}}}} ' +
    '{Instruction: {Program: {Address: {is: "' + launchMyNftProgram + '"}, Method: {in: ["MintV6"]}}}}' +
    ']}) { Block { Time } Transaction { Signature Signer } Instruction { Accounts { Address } Logs Program { Address Method AccountNames } } } } }';
  const payload = await bitqueryGraphql(query);
  if (payload.errors?.length) {
    const error = new Error(payload.errors[0].message || 'Bitquery mint discovery query failed');
    error.details = payload.errors;
    throw error;
  }
  const rows = payload.data?.Solana?.Instructions || [];
  const candidates = new Map();
  for (const row of rows) {
    const instruction = row.Instruction || {};
    const program = instruction.Program || {};
    const programAddress = program.Address || '';
    const method = program.Method || '';
    const accounts = (instruction.Accounts || []).map(x => x?.Address).filter(Boolean);
    const names = (program.AccountNames || []).map(x => String(x || '').toLowerCase());
    let assetId = null;
    let standard = 'NFT';

    if (programAddress === bubblegumProgram) {
      standard = 'cNFT';
      const logs = Array.isArray(instruction.Logs) ? instruction.Logs.join('\n') : String(instruction.Logs || '');
      const match = logs.match(/Leaf asset ID:\s*([1-9A-HJ-NP-Za-km-z]{32,44})/i);
      if (match) assetId = match[1];
    } else if (programAddress === coreProgram) {
      standard = 'MPL Core';
      const namedIndex = names.findIndex(x => x === 'asset' || x === 'asset_account');
      assetId = namedIndex >= 0 ? accounts[namedIndex] : accounts[0] || null;
    } else if (programAddress === tokenMetadataProgram) {
      const namedIndex = names.findIndex(x => x === 'mint');
      assetId = namedIndex >= 0 ? accounts[namedIndex] : accounts[1] || null;
    } else if (programAddress === launchMyNftProgram) {
      const namedIndex = names.findIndex(x => x === 'mint' || x === 'nft_mint');
      assetId = namedIndex >= 0 ? accounts[namedIndex] : null;
      standard = 'LaunchMyNFT';
    }
    if (!assetId || candidates.has(assetId)) continue;
    candidates.set(assetId, {
      id: assetId, standard, method, signature: row.Transaction?.Signature || null,
      creator: row.Transaction?.Signer || null, createdAt: row.Block?.Time || null
    });
  }

  // QuickNode's DAS searchAssets is a filtered search, not a global mint feed.
  // Hydrate IDs discovered from Bitquery one-by-one to respect the endpoint's
  // 2 requests/second limit and avoid the previous parallel 429 failures.
  const assets = [];
  const discovered = [...candidates.values()].slice(0, 30);
  for (const candidate of discovered) {
    try {
      const asset = await quicknodeRpc('getAsset', { id: candidate.id, options: { showCollectionMetadata: true } });
      if (!asset?.id) continue;
      if (isPokemonTradingCard(asset)) { pokemonCardsSkipped++; continue; }
      const metadata = asset.content?.metadata || {};
      const file = (asset.content?.files || []).find(x => x.mime?.startsWith('image/')) || (asset.content?.files || [])[0];
      const collection = (asset.grouping || []).find(x => x.group_key === 'collection');
      const creators = (asset.creators || []).map(x => x.address).filter(Boolean);
      assets.push({
        id: asset.id, name: metadata.name || 'Unnamed NFT', symbol: metadata.symbol || '',
        image: file?.uri || null, interface: asset.interface || candidate.standard,
        collectionAddress: collection?.group_value || null,
        collectionName: collection?.collection_metadata?.name || collection?.name || null,
        collectionImage: collection?.collection_metadata?.image || null,
        verified: Boolean(collection?.verified), creators,
        createdAt: candidate.createdAt || asset.created_at || asset.createdAt || null,
        printCurrentSupply: asset.supply?.print_current_supply ?? null,
        printMaxSupply: asset.supply?.print_max_supply ?? null,
        mint: asset.id, standard: candidate.standard, mintMethod: candidate.method,
        transaction: candidate.signature, creator: candidate.creator
      });
    } catch (error) {
      console.error('QuickNode getAsset hydration failed for', candidate.standard, error.status || 'network', error.message);
    }
    await new Promise(resolve => setTimeout(resolve, 400));
  }

  const grouped = new Map();
  for (const asset of assets) {
    const key = asset.collectionAddress || 'unverified:' + (asset.creators[0] || asset.id);
    const group = grouped.get(key) || {
      id: key, name: asset.collectionName || (asset.collectionAddress ? 'Unverified collection' : 'Unverified / ungrouped mints'),
      image: asset.collectionImage || asset.image, collectionAddress: asset.collectionAddress,
      verified: asset.verified, observedMints: 0, latestMintAt: asset.createdAt,
      sampleAssets: [], supply: null, supplySource: 'Not reported by asset indexer'
    };
    group.observedMints++;
    group.mintedCount = group.observedMints;
    if (asset.createdAt && (!group.latestMintAt || new Date(asset.createdAt) > new Date(group.latestMintAt))) group.latestMintAt = asset.createdAt;
    if (group.sampleAssets.length < 6) group.sampleAssets.push(asset);
    grouped.set(key, group);
  }
  const collections = [...grouped.values()].filter(group => group.observedMints >= 1).sort((a,b) => new Date(b.latestMintAt || 0).getTime() - new Date(a.latestMintAt || 0).getTime());
  const data = {
    configured: true, scannedAt: new Date().toISOString(), assets: assets.slice(0, 80), collections,
    diagnostics: {
      source: 'Bitquery Solana Instructions + QuickNode Metaplex DAS',
      instructionsFound: rows.length, uniqueAssetCandidates: candidates.size,
      hydratedAssets: assets.length, candidatesHydrated: discovered.length,
      standards: ['standard Token Metadata NFTs', 'compressed NFTs (Bubblegum, when the transaction log exposes Leaf asset ID)', 'MPL Core', 'LaunchMyNFT'],
      note: 'Only successfully hydrated assets are shown. Bubblegum mints without a decoded Leaf asset ID are not yet resolvable by this feed.'
    },
    note: 'Recent creations are discovered from on-chain program instructions and hydrated through DAS. Collection counts are observed mints in this scan, not total collection supply.'
  };
  launchCache.at = Date.now();
  launchCache.data = data;
  return data;
}

const SOLANA_PUBLIC_RPC_URL = 'https://api.mainnet-beta.solana.com';
const TATUM_SOLANA_MAINNET_RPC_URL = 'https://solana-mainnet.gateway.tatum.io';
const TATUM_MAINNET_API_KEY = process.env.TATUM_MAINNET_API_KEY;
let solanaRpcQueue = Promise.resolve();
let solanaRpcLastStartedAt = 0;

async function postSolanaRpc(url, method, params, extraHeaders = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'accept': 'application/json',
      ...extraHeaders
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'nft-mint-scan', method, params }),
    signal: AbortSignal.timeout(20000)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.error) {
    const error = new Error(payload.error?.message || 'Solana RPC returned HTTP ' + response.status);
    error.status = response.status || 502;
    throw error;
  }
  return payload.result;
}

let tatumRpcQueue = Promise.resolve();
let tatumRpcLastStartedAt = 0;
const TATUM_RPC_MIN_INTERVAL_MS = 1100;

async function tatumRpc(method, params) {
  if (!TATUM_MAINNET_API_KEY) throw new Error('TATUM_MAINNET_API_KEY is not configured');
  for (let attempt = 0; attempt < 3; attempt++) {
    const scheduled = tatumRpcQueue.then(async () => {
      const wait = Math.max(0, TATUM_RPC_MIN_INTERVAL_MS - (Date.now() - tatumRpcLastStartedAt));
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      tatumRpcLastStartedAt = Date.now();
    });
    tatumRpcQueue = scheduled.catch(() => {});
    await scheduled;
    try {
      return await postSolanaRpc(TATUM_SOLANA_MAINNET_RPC_URL, method, params, {
        'x-api-key': TATUM_MAINNET_API_KEY
      });
    } catch (error) {
      if (!isRetryableRpcError(error) || attempt === 2) throw error;
      const backoffMs = 1500 * (2 ** attempt);
      console.warn('Tatum Mainnet RPC transient failure; retrying through shared rate limiter', {
        method, status: error.status || 'network', attempt: attempt + 1, backoffMs
      });
      await new Promise(resolve => setTimeout(resolve, backoffMs));
    }
  }
  throw new Error('Tatum Mainnet RPC retry attempts exhausted');
}

async function solanaPublicRpcRequest(method, params) {
  const wait = Math.max(0, 900 - (Date.now() - solanaRpcLastStartedAt));
  if (wait) await new Promise(resolve => setTimeout(resolve, wait));

  let primaryError;
  for (let attempt = 0; attempt < 4; attempt++) {
    solanaRpcLastStartedAt = Date.now();
    try {
      return await postSolanaRpc(SOLANA_PUBLIC_RPC_URL, method, params);
    } catch (error) {
      primaryError = error;
      const rateLimited = error.status === 429 || /too many requests|rate.?limit/i.test(error.message || '');
      // A 429 means this shared public endpoint is throttling us. Do not spend
      // another 10+ seconds retrying the same endpoint for every transaction;
      // switch to the configured Tatum Mainnet RPC immediately.
      if (rateLimited || attempt === 3) break;
      const backoff = 1000 * (2 ** attempt);
      console.warn('Solana public RPC request failed; retrying before Tatum fallback', { method, status: error.status || 'network', backoffMs: backoff });
      await new Promise(resolve => setTimeout(resolve, backoff));
    }
  }

  if (!TATUM_MAINNET_API_KEY) {
    console.error('Solana public RPC failed and TATUM_MAINNET_API_KEY is not configured; no RPC fallback available', {
      method, status: primaryError?.status || 'network'
    });
    throw primaryError || new Error('Solana public RPC failed');
  }

  try {
    console.warn('Solana public RPC failed; trying Tatum Mainnet RPC fallback', {
      method, primaryStatus: primaryError?.status || 'network'
    });
    const result = await tatumRpc(method, params);
    console.info('Tatum Mainnet RPC fallback succeeded', { method });
    return result;
  } catch (fallbackError) {
    console.error('Tatum Mainnet RPC fallback failed', {
      method, status: fallbackError.status || 'network', message: fallbackError.message
    });
    const combinedError = new Error('Solana public RPC and Tatum fallback both failed: ' + fallbackError.message);
    combinedError.status = fallbackError.status || primaryError?.status || 502;
    throw combinedError;
  }
}
function solanaPublicRpc(method, params) {
  const request = solanaRpcQueue.then(
    () => solanaPublicRpcRequest(method, params),
    () => solanaPublicRpcRequest(method, params)
  );
  solanaRpcQueue = request.catch(() => {});
  return request;
}
let launchScanPending = null;
function isPokemonTradingCard(asset) {
  const name = String(asset?.content?.metadata?.name || '').toLowerCase();
  const symbol = String(asset?.content?.metadata?.symbol || '').toLowerCase();
  const collection = (asset?.grouping || []).find(x => x.group_key === 'collection');
  const collectionName = String(collection?.collection_metadata?.name || collection?.name || '').toLowerCase();
  const explicitPokemon = /pok[eé]mon|pokemon\s*(tcg|trading card)/i.test(name + ' ' + symbol + ' ' + collectionName);
  if (explicitPokemon) return true;
  const cardContext = /\b(psa\s*\d|bgs\s*\d|cgc\s*\d|1st edition|first edition|black star promo|mega evolution|team rocket|fossil set|jungle set|base set)\b/i.test(name);
  if (!cardContext) return false;
  const pokemonNames = /\b(pikachu|charizard|bulbasaur|ivysaur|venusaur|charmander|charmeleon|squirtle|wartortle|blastoise|caterpie|butterfree|weedle|kakuna|beedrill|pidgey|pidgeotto|pidgeot|rattata|raticate|spearow|fearow|ekans|arbok|raichu|sandshrew|sandslash|nidoran|nidorina|nidoqueen|nidorino|nidoking|clefairy|clefable|vulpix|ninetales|jigglypuff|wigglytuff|zubat|golbat|oddish|gloom|vileplume|paras|parasect|venonat|venomoth|diglett|dugtrio|meowth|persian|psyduck|golduck|mankey|primeape|growlithe|arcanine|poliwag|poliwhirl|poliwrath|abra|kadabra|alakazam|machop|machoke|machamp|bellsprout|weepinbell|victreebel|tentacool|tentacruel|geodude|graveler|golem|ponyta|rapidash|slowpoke|slowbro|magnemite|magneton|farfetch|doduo|dodrio|seel|dewgong|grimer|muk|shellder|cloyster|gastly|haunter|gengar|onix|drowzee|hypno|krabby|kingler|voltorb|electrode|exeggcute|exeggutor|cubone|marowak|hitmonlee|hitmonchan|lickitung|koffing|weezing|rhyhorn|rhydon|chansey|tangela|kangaskhan|horsea|seadra|goldeen|seaking|staryu|starmie|mr\.?\s*mime|scyther|jynx|electabuzz|magmar|pinsir|tauros|magikarp|gyarados|lapras|ditto|eevee|vaporeon|jolteon|flareon|porygon|omanyte|omastar|kabuto|kabutops|aerodactyl|snorlax|articuno|zapdos|moltres|dratini|dragonair|dragonite|mewtwo|mew|chikorita|cyndaquil|totodile|lugia|ho-oh|celebi|mudkip|treecko|torchic|rayquaza|gible|lucario|riolu|greninja|mimikyu|rowlet|litten|popplio|sprigatito|fuecoco|quaxly)\b/i;
  return pokemonNames.test(name);
}

async function scanRecentSolanaMintsFree() {
  if (launchCache.data && Date.now() - launchCache.at < 45000) return launchCache.data;
  if (!QUICKNODE_RPC_URL) return { configured:false, scannedAt:null, assets:[], collections:[], note:'QuickNode DAS is required to hydrate detected NFT mint IDs. No paid indexer is used for discovery.' };
  const programs = [
    { id:'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s', standard:'NFT', kind:'metadata' },
    { id:'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d', standard:'MPL Core', kind:'core' },
    { id:'BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPUY', standard:'cNFT', kind:'bubblegum' },
    { id:'ArAA6CZC123yMJLUe4uisBEgvfuw2WEvex9iFmFCYiXv', standard:'LaunchMyNFT', kind:'launchmynft' }
  ];
  const candidates = new Map();
  let signaturesScanned = 0, transactionsRead = 0;
  for (const program of programs) {
    try {
      const signatures = await solanaPublicRpc('getSignaturesForAddress', [program.id, { limit:20, commitment:'finalized' }]);
      signaturesScanned += Array.isArray(signatures) ? signatures.length : 0;
      for (const sig of (signatures || [])) {
        if (sig.err) continue;
        try {
          const tx = await solanaPublicRpc('getTransaction', [sig.signature, { encoding:'jsonParsed', commitment:'finalized', maxSupportedTransactionVersion:1 }]);
          transactionsRead++;
          const message = tx?.transaction?.message || {};
          const keys = (message.accountKeys || []).map(k => typeof k === 'string' ? k : k.pubkey);
          const instructions = [...(message.instructions || []), ...((tx?.meta?.innerInstructions || []).flatMap(x => x.instructions || []))];
          const logs = (tx?.meta?.logMessages || []).join('\n');
            const targetInstructions = program.kind === 'launchmynft'
              ? instructions.filter(item => [
                  'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s',
                  'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d',
                  'BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPUY'
                ].includes(item.programId || keys[item.programIdIndex] || ''))
              : instructions.filter(item => (item.programId || keys[item.programIdIndex] || '') === program.id);
            for (const targetIx of targetInstructions) {
              const targetProgramId = targetIx.programId || keys[targetIx.programIdIndex] || '';
              const accounts = (targetIx.accounts || []).map(a => typeof a === 'number' ? keys[a] : (typeof a === 'string' ? a : a?.pubkey)).filter(Boolean);
              let id = null, detectedStandard = program.standard;
              const parsedType = String(targetIx.parsed?.type || '').toLowerCase();
              if (targetProgramId === 'metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s') {
                // Only metadata-creation instructions contain the newly created mint at account[1].
                // Update/verify/master-edition instructions use different account layouts.
                if (!parsedType.startsWith('createmetadataaccount')) continue;
                id = targetIx.parsed?.info?.mint || accounts[1] || null;
                detectedStandard = 'NFT';
              }
              else if (targetProgramId === 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d') {
                if (parsedType && !parsedType.includes('createv1')) continue;
                id = targetIx.parsed?.info?.asset || accounts[0] || null;
                detectedStandard = 'MPL Core';
              }
              else if (targetProgramId === 'BGUMAp9Gq7iTEuizy4pqaxsTyUCBK68MDfK752saRPUY') {
                const match = logs.match(/Leaf asset ID:\s*([1-9A-HJ-NP-Za-km-z]{32,44})/i);
                id = match?.[1] || null; detectedStandard = 'cNFT';
              }
              if (!id || candidates.has(id)) continue;
              candidates.set(id, { id, standard:detectedStandard, method:targetIx.parsed?.type || targetIx.data || 'create', signature:sig.signature,
                creator:tx?.transaction?.message?.accountKeys?.find(k => typeof k === 'object' && k.signer)?.pubkey || null,
                createdAt:tx?.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null });
            }
        } catch (error) {
          console.error('Solana public RPC transaction lookup failed:', error.status || 'network', error.message);
        }
        await new Promise(resolve => setTimeout(resolve, 250));
      }
    } catch (error) {
      console.error('Solana public RPC signature scan failed for', program.standard, error.status || 'network', error.message);
    }
  }
  const assets = [];
  const discovered = [...candidates.values()].slice(0, 60);
  let pokemonCardsSkipped = 0;
  for (const candidate of discovered) {
    try {
      const asset = await quicknodeRpc('getAsset', { id:candidate.id, options:{ showCollectionMetadata:true } });
      if (!asset?.id) continue;
      if (isPokemonTradingCard(asset)) { pokemonCardsSkipped++; continue; }
      const metadata = asset.content?.metadata || {};
      const files = asset.content?.files || [];
      const file = files.find(x => x.mime?.startsWith('image/')) || files[0];
      const collection = (asset.grouping || []).find(x => x.group_key === 'collection');
      const creators = (asset.creators || []).map(x => x.address).filter(Boolean);
      assets.push({
        id:asset.id, name:metadata.name || 'Unnamed NFT', symbol:metadata.symbol || '', image:file?.uri || null,
        interface:asset.interface || candidate.standard, collectionAddress:collection?.group_value || null,
        collectionName:collection?.collection_metadata?.name || collection?.name || null,
        collectionImage:collection?.collection_metadata?.image || null, verified:Boolean(collection?.verified), creators,
        createdAt:candidate.createdAt || asset.created_at || asset.createdAt || null,
        printCurrentSupply:asset.supply?.print_current_supply ?? null, printMaxSupply:asset.supply?.print_max_supply ?? null,
        mint:asset.id, standard:candidate.standard, mintMethod:candidate.method, transaction:candidate.signature, creator:candidate.creator
      });
    } catch (error) {
      console.error('QuickNode DAS hydration failed:', candidate.standard, error.status || 'network', error.message);
    }
    await new Promise(resolve => setTimeout(resolve, 400));
  }
  const grouped = new Map();
  for (const asset of assets) {
    const key = asset.collectionAddress || 'unverified:' + (asset.creators[0] || asset.id);
    const group = grouped.get(key) || { id:key, name:asset.collectionName || 'Unverified / ungrouped mints',
      image:asset.collectionImage || asset.image, collectionAddress:asset.collectionAddress, verified:asset.verified,
      observedMints:0, mintedCount:0, latestMintAt:asset.createdAt, sampleAssets:[], supply:null, supplySource:'Maximum collection supply is not published in DAS asset metadata' };
    group.observedMints++;
    group.mintedCount = group.observedMints;
    if (asset.createdAt && (!group.latestMintAt || new Date(asset.createdAt) > new Date(group.latestMintAt))) group.latestMintAt = asset.createdAt;
    if (group.sampleAssets.length < 6) group.sampleAssets.push(asset);
    grouped.set(key, group);
  }
  // QuickNode DAS does not support the getGrouping method on this endpoint.
  // Keep counts honest and request-free: these are observed mints from this scan,
  // not the collection's total supply.
  const collectionRows = [...grouped.values()].filter(group => group.observedMints >= 1)
    .sort((a,b)=>new Date(b.latestMintAt||0)-new Date(a.latestMintAt||0));
  for (const group of collectionRows) {
    group.mintedCount = group.observedMints;
    group.mintedCountSource = 'Observed in this scan';
  }
  const data = { configured:true, scannedAt:new Date().toISOString(), assets, collections:collectionRows,
    diagnostics:{ source:'Solana public RPC + QuickNode DAS', signaturesScanned, transactionsRead, uniqueAssetCandidates:candidates.size,
      hydratedAssets:assets.length, pokemonCardsSkipped, standards:['standard Token Metadata NFTs','MPL Core','compressed NFTs only when the transaction log exposes Leaf asset ID'],
      note:'Free public RPC is rate-limited. Bubblegum cNFT asset IDs are not guaranteed to be present in logs, so cNFT coverage is incomplete.' },
    note:'Collection cards show QuickNode DAS indexed asset counts where available; unverified groups fall back to mints observed in this scan. Maximum collection supply is not reliably published by DAS for most Solana collections, so no total supply or progress percentage is invented.' };
  launchCache.at = Date.now(); launchCache.data = data; return data;
}
function getRecentSolanaMintsFree() {
  if (launchCache.data) return { ...launchCache.data, scanInProgress: Boolean(launchScanPending), quicknodeDiagnostics: quicknodeClient.getStats() };
  return {
    configured: Boolean(QUICKNODE_RPC_URL), scannedAt: null, assets: [], collections: [],
    scanInProgress: Boolean(launchScanPending), quicknodeDiagnostics: quicknodeClient.getStats(),
    note: QUICKNODE_RPC_URL
      ? 'No mint scan has been run yet. Tap Scan Now to discover recent on-chain NFT mints.'
      : 'QuickNode DAS is required to hydrate detected NFT mint IDs.'
  };
}
function startRecentSolanaMintsManualScan() {
  if (launchScanPending) return getRecentSolanaMintsFree();
  if (!QUICKNODE_RPC_URL) return getRecentSolanaMintsFree();
  launchScanPending = scanRecentSolanaMintsFree()
    .catch(error => {
      console.error('Manual free-source mint scan failed:', error.status || 'network', error.message);
      launchScanError = error.message || 'Mint scan failed';
      return null;
    })
    .finally(() => { launchScanPending = null; });
  launchScanError = null;
  return getRecentSolanaMintsFree();
}

function findArray(value, predicate, depth = 0) {
  if (!value || depth > 5) return [];
  if (Array.isArray(value)) {
    if (value.some(x => x && typeof x === 'object' && predicate(x))) return value;
    for (const x of value) { const found = findArray(x, predicate, depth + 1); if (found.length) return found; }
    return [];
  }
  if (typeof value === 'object') {
    for (const key of ['collections','results','items','data','listings','activities','tokens','records']) {
      if (key in value) { const found = findArray(value[key], predicate, depth + 1); if (found.length) return found; }
    }
    for (const child of Object.values(value)) { const found = findArray(child, predicate, depth + 1); if (found.length) return found; }
  }
  return [];
}

function isListingRecord(x) {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false;
  const keys = Object.keys(x).join(' ').toLowerCase();
  const nested = x.token || x.nft || x.item || x.asset;
  return /mint|price|token|listing|seller|image|rarity|name/.test(keys) ||
    (nested && typeof nested === 'object');
}
function findListingRows(value, depth = 0) {
  if (!value || depth > 9) return [];
  if (Array.isArray(value)) {
    const rows = value.filter(x => x && typeof x === 'object' && !Array.isArray(x));
    const score = rows.reduce((n, x) => {
      const k = Object.keys(x).join(' ').toLowerCase();
      return n + (/mint|token|price|listing|seller|pda|escrow|rarity|image|name|bidamount|offer|buyer|expiry|auctionhouse/.test(k) || x.token || x.nft || x.asset ? 1 : 0);
    }, 0);
    if (rows.length && score > 0) return rows;
    for (const item of value) { const found = findListingRows(item, depth + 1); if (found.length) return found; }
    return [];
  }
  if (typeof value === 'object') {
    for (const key of ['listings','activities','items','results','tokens','nfts','assets','records','data']) {
      if (key in value) { const found = findListingRows(value[key], depth + 1); if (found.length) return found; }
    }
    for (const child of Object.values(value)) { const found = findListingRows(child, depth + 1); if (found.length) return found; }
  }
  return [];
}

function normalizeCollection(x) {
  const symbol = x.symbol || x.collectionSymbol || x.collection_symbol || x.id || '';
  const collectionAddress = x.collectionAddress || x.collection_address ||
    x.collectionMintAddress || x.collection_mint_address ||
    x.collectionMint || x.collection_mint || x.mintAddress || x.mint_address || null;
  return { symbol: String(symbol), name: x.name || x.title || x.collectionName || String(symbol),
    image: x.image || x.imageUrl || x.imageURL || x.imageUri || x.imageURI || x.logo || x.logoUrl || null,
    floorPrice: x.floorPrice ?? x.floor_price ?? x.floor ?? null,
    listedCount: x.listedCount ?? x.listed_count ?? x.listed ?? null,
    verified: x.isVerified ?? x.verified ?? false, collectionAddress, raw: x };
}
async function magicEdenGetUnshared(path, query = {}, priority = 10) {
  return magicEdenScheduler.schedule(async () => {
    const url = new URL(MAGIC_EDEN_API_BASE + path);
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && String(value).length) url.searchParams.set(key, String(value));
    }

    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const response = await fetch(url, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(15000)
        });
        const body = await response.json().catch(() => ({}));
        if (response.ok) return body;

        const error = new Error(body?.error || body?.message || 'Magic Eden returned HTTP ' + response.status);
        error.status = response.status;
        error.details = body;
        if (response.status !== 429 && response.status < 500) throw error;

        const retryAfterHeader = response.headers.get('retry-after');
        const retryAfterSeconds = retryAfterHeader && Number.isFinite(Number(retryAfterHeader)) ? Number(retryAfterHeader) : null;
        const retryAfterDate = retryAfterHeader && retryAfterSeconds === null ? Date.parse(retryAfterHeader) : NaN;
        const retryAfterMs = retryAfterSeconds !== null ? retryAfterSeconds * 1000 :
          (Number.isFinite(retryAfterDate) ? Math.max(0, retryAfterDate - Date.now()) : 0);
        const backoffMs = Math.max(retryAfterMs, Math.min(30000, 1500 * (2 ** attempt)));
        if (response.status === 429) magicEdenScheduler.noteRateLimit(backoffMs);
        if (attempt === 3) throw error;
        console.warn('Magic Eden rate/server limit; retrying request', { path, status: response.status, attempt: attempt + 1, backoffMs });
        await new Promise(resolve => setTimeout(resolve, backoffMs));
      } catch (error) {
        if (error.status && error.status !== 429 && error.status < 500) throw error;
        if (attempt === 3) throw error;
        const backoffMs = Math.min(30000, 1500 * (2 ** attempt));
        const cause = error.cause || {};
        console.warn('Magic Eden request failed; retrying', { path, status: error.status || 'network',
          errorName: error.name || 'Error', errorMessage: error.message || 'Unknown fetch error',
          causeCode: cause.code || cause.errno || null, causeMessage: cause.message || null,
          attempt: attempt + 1, backoffMs });
        await new Promise(resolve => setTimeout(resolve, backoffMs));
      }
    }
    throw new Error('Magic Eden request exhausted retry attempts');
  }, { priority, label: path });
}
const { createRequestDeduper } = require('./magiceden-request-dedupe');
const dedupeMagicEdenRequest = createRequestDeduper();
function magicEdenGet(path, query = {}, options = {}) {
  const priority = Number.isFinite(Number(options.priority)) ? Number(options.priority) : 10;
  return dedupeMagicEdenRequest(path, query, () => magicEdenGetUnshared(path, query, priority));
}

const ARBITRAGE_SCANNER_ENABLED = false; // Paused to conserve Railway resources; sales and directory scanners remain enabled.
const arbitrageScanner = {
  queue: new Map(), opportunities: new Map(), running: false, scanned: 0,
  checked: 0, errors: 0, lastScanAt: null, lastError: null, dropped: 0
};
function enqueueArbitrageListing(item, collection) {
  if (!ARBITRAGE_SCANNER_ENABLED) return;
  const type = String(item?.type || item?.activityType || item?.activity_type || item?.txType || '').toLowerCase().replace(/[^a-z]/g, '');
  if (!['list','listing','listitem','listnft','listnow','listtoken'].includes(type)) return;
  const token = item.token || item.nft || item.item || item.asset || {};
  const mint = pickText(item.tokenMint, item.token_mint, item.mint, item.mintAddress,
    token.tokenMint, token.mint, token.mintAddress, token.id);
  if (!mint || mint.length < 32 || mint.length > 48) return;
  const name = pickText(token.name, token.title, item.name, item.tokenName, item.title) || 'Solana NFT';
  const image = pickText(token.image, token.imageUrl, token.imageURI, item.image, item.imageUrl);
  const prior = arbitrageScanner.opportunities.get(mint);
  if (prior && Date.now() - new Date(prior.checkedAt).getTime() < 5 * 60 * 1000) return;
  arbitrageScanner.queue.delete(mint);
  arbitrageScanner.queue.set(mint, { mint, name, image, symbol:collection?.symbol || '',
    collectionName:collection?.name || collection?.symbol || '', queuedAt:Date.now() });
  while (arbitrageScanner.queue.size > 300) {
    arbitrageScanner.queue.delete(arbitrageScanner.queue.keys().next().value);
    arbitrageScanner.dropped++;
  }
}
function rowsFromMagicEden(value) {
  return findListingRows(value);
}
function marketPriceSol(row, kind) {
  if (!row || typeof row !== 'object') return null;
  const currency = pickText(row.currency, row.paymentSymbol, row.priceCurrency, row.tokenSymbol,
    row.paymentToken?.symbol, row.currency?.symbol);
  if (currency && !['SOL','WSOL'].includes(currency.toUpperCase())) return null;
  const fields = kind === 'offer'
    ? ['bidAmount','priceSol','price_sol','price','amount','offerPrice','value']
    : ['price','listPrice','priceSol','price_sol','amount','salePrice'];
  let raw = null;
  for (const field of fields) {
    if (row[field] !== undefined && row[field] !== null) { raw = row[field]; break; }
  }
  if (raw && typeof raw === 'object') raw = raw.sol ?? raw.amount ?? raw.value ?? raw.price ?? null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function timestampMillis(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const n = Number(value);
    return n < 1000000000000 ? n * 1000 : n;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}
function offerIsEligible(offer, mint) {
  const status = String(offer.status || offer.state || offer.orderStatus || '').toLowerCase();
  if (status && !['active','open','valid','live','listed'].includes(status)) return false;
  const expires = timestampMillis(offer.expiry ?? offer.expiresAt ?? offer.expires_at ??
    offer.expiration ?? offer.expirationTime ?? offer.endTime ?? offer.end_time);
  if (expires !== null && expires > 0 && expires <= Date.now()) return false;
  const offerMint = pickText(offer.tokenMint, offer.token_mint, offer.mint, offer.mintAddress);
  if (offerMint && offerMint !== mint) return false;
  return Boolean(marketPriceSol(offer, 'offer'));
}
async function inspectArbitrageMint(candidate) {
  const [listingPayload, offersPayload] = await Promise.all([
    magicEdenGet('/tokens/' + encodeURIComponent(candidate.mint) + '/listings', { offset:0, limit:20 }),
    magicEdenGet('/tokens/' + encodeURIComponent(candidate.mint) + '/offers_received', { offset:0, limit:100, sort:'bidAmount', sort_direction:'desc' })
  ]);
  const listings = rowsFromMagicEden(listingPayload).map(row => ({ row, price:marketPriceSol(row,'listing') }))
    .filter(x => x.price !== null);
  if (!listings.length) { arbitrageScanner.opportunities.delete(candidate.mint); return; }
  const listing = listings.sort((a,b)=>a.price-b.price)[0];
  const offers = rowsFromMagicEden(offersPayload).filter(offer=>offerIsEligible(offer,candidate.mint))
    .map(row=>({row,price:marketPriceSol(row,'offer')})).filter(x=>x.price!==null)
    .sort((a,b)=>b.price-a.price);
  if (!offers.length) { arbitrageScanner.opportunities.delete(candidate.mint); return; }
  const best = offers[0];
  const listingRow = listing.row;
  const listingSeller = pickText(listingRow.seller, listingRow.owner, listingRow.sellerAddress);
  const bidBuyer = pickText(best.row.buyer, best.row.buyerAddress, best.row.bidder, best.row.owner);
  const spread = best.price - listing.price;
  if (spread <= 0) { arbitrageScanner.opportunities.delete(candidate.mint); return; }
  arbitrageScanner.opportunities.set(candidate.mint, {
    mint:candidate.mint, name:candidate.name || 'Solana NFT', image:candidate.image || null,
    symbol:candidate.symbol || '', collectionName:candidate.collectionName || '',
    listingPrice:listing.price, highestOffer:best.price, grossSpread:spread,
    listingSeller, bidBuyer, offerExpiry:best.row.expiry ?? best.row.expiresAt ?? best.row.expiration ?? null,
    checkedAt:new Date().toISOString(), marketplace:'Magic Eden',
    url:'https://magiceden.io/item-details/'+encodeURIComponent(candidate.mint)
  });
}
async function runArbitrageScanner() {
  if (!ARBITRAGE_SCANNER_ENABLED || arbitrageScanner.running) return;
  arbitrageScanner.running = true;
  try {
    while (ARBITRAGE_SCANNER_ENABLED) {
      const next = arbitrageScanner.queue.entries().next();
      if (next.done) { await new Promise(resolve=>setTimeout(resolve,5000)); continue; }
      const [mint,candidate] = next.value;
      arbitrageScanner.queue.delete(mint);
      try {
        await inspectArbitrageMint(candidate);
        arbitrageScanner.checked++;
        arbitrageScanner.lastError = null;
      } catch (error) {
        arbitrageScanner.errors++;
        arbitrageScanner.lastError = error.message;
        console.warn('Magic Eden arbitrage lookup failed for', mint, error.status || 'network', error.message);
      }
      arbitrageScanner.scanned++;
      arbitrageScanner.lastScanAt = new Date().toISOString();
      await new Promise(resolve=>setTimeout(resolve,20000));
    }
  } finally { arbitrageScanner.running = false; }
}
function ensureArbitrageScanner() {
  if (!ARBITRAGE_SCANNER_ENABLED) return;
  if (!arbitrageScanner.running) runArbitrageScanner().catch(error=>{
    arbitrageScanner.running=false; arbitrageScanner.lastError=error.message;
    console.error('Magic Eden arbitrage scanner stopped:',error.message);
  });
}

function pickText(...values) { return values.find(value => typeof value === 'string' && value.trim())?.trim() || null; }
function readMagicEdenCollection(token) {
  const collection = token?.collection && typeof token.collection === 'object' ? token.collection : {};
  const onChain = token?.onChainCollection || token?.on_chain_collection || {};
  return {
    collectionSymbol: pickText(token?.collectionSymbol, token?.collection_symbol, token?.collectionSlug, token?.collection_slug, collection.symbol, collection.collectionSymbol, collection.collection_symbol, collection.slug, typeof token?.collection === 'string' ? token.collection : null),
    collectionAddress: pickText(token?.collectionAddress, token?.collection_address, collection.address, collection.key, onChain.address, onChain.key, onChain.collectionAddress),
    name: pickText(token?.collectionName, token?.collection_name, collection.name, collection.title, onChain.name),
    image: pickText(token?.collectionImage, token?.collection_image, collection.image, collection.imageUrl, collection.image_url, onChain.image),
    verified: Boolean(collection.verified || onChain.verified)
  };
}
const collectionDetailsCache = new Map();
let magicEdenCollectionsIndex = { at:0, map:null, pending:null };
async function getMagicEdenCollectionsIndex() {
  if (magicEdenCollectionsIndex.map && Date.now() - magicEdenCollectionsIndex.at < 6 * 60 * 60 * 1000) return magicEdenCollectionsIndex.map;
  if (magicEdenCollectionsIndex.pending) return magicEdenCollectionsIndex.pending;
  magicEdenCollectionsIndex.pending = (async () => {
    try {
      const raw = await magicEdenGet('/collections', { offset:0, limit:500 });
      const rows = Array.isArray(raw) ? raw : (raw?.collections || raw?.results || raw?.data || []);
      const map = new Map(rows.filter(x => x?.symbol).map(x => [String(x.symbol).toLowerCase(), x]));
      magicEdenCollectionsIndex = { at:Date.now(), map, pending:null };
      return map;
    } catch (error) {
      console.error('Magic Eden collection directory lookup failed:', error.status || 'network', error.message);
      magicEdenCollectionsIndex.pending = null;
      return new Map();
    }
  })();
  return magicEdenCollectionsIndex.pending;
}
async function getMagicEdenCollectionDetails(symbol) {
  if (!symbol) return null;
  const key = String(symbol).toLowerCase(), cached = collectionDetailsCache.get(key);
  if (cached && Date.now() - cached.at < 6 * 60 * 60 * 1000) return cached.data;
  try {
    // Use the single cached collection index. Do not fan out to one /collections/:symbol
    // request per NFT group; that was exhausting Magic Eden's public rate limit.
    const index = await getMagicEdenCollectionsIndex();
    const data = index.get(key);
    if (!data) {
      collectionDetailsCache.set(key, { at:Date.now(), data:null });
      return null;
    }
    const result = {
      collectionSymbol: pickText(data?.symbol, data?.collectionSymbol, symbol),
      name: pickText(data?.name, data?.title, data?.collectionName),
      image: pickText(data?.image, data?.imageUrl, data?.imageURL, data?.imageURI, data?.logo),
      collectionAddress: pickText(data?.collectionAddress, data?.collection_address, data?.mintAddress),
      floorPrice: data?.floorPrice ?? data?.floor_price ?? null,
      listedCount: data?.listedCount ?? data?.listed_count ?? null,
      verified: Boolean(data?.isVerified || data?.verified)
    };
    collectionDetailsCache.set(key, { at:Date.now(), data:result }); return result;
  } catch (error) {
    console.error('Magic Eden collection metadata failed:', symbol, error.status || 'network', error.message);
    collectionDetailsCache.set(key, { at:Date.now(), data:null }); return null;
  }
}
const dasCollectionAddressCache = new Map();
const dasCollectionAddressPending = new Map();
async function resolveDasCollectionAddress(symbol) {
  const key = String(symbol || '').toLowerCase();
  const cached = dasCollectionAddressCache.get(key);
  if (cached && Date.now() - cached.at < (cached.address ? 6 * 60 * 60 * 1000 : 60 * 1000)) return cached;
  if (dasCollectionAddressPending.has(key)) return dasCollectionAddressPending.get(key);
  const pending = (async () => {
    const details = await getMagicEdenCollectionDetails(symbol);
    const candidateMints = new Set();
    const paths = [
      '/collections/' + encodeURIComponent(symbol) + '/listings',
      '/collections/' + encodeURIComponent(symbol) + '/activities'
    ];
    for (const path of paths) {
      try {
        const payload = await magicEdenGet(path, { offset:0, limit:20 });
        for (const row of findListingRows(payload)) {
          const token = row.token || row.nft || row.item || row.asset || {};
          const mint = pickText(row.tokenMint, row.token_mint, row.mint, row.mintAddress,
            row.mint_address, row.tokenAddress, token.tokenMint, token.mint, token.mintAddress, token.id);
          if (mint && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) candidateMints.add(mint);
          if (candidateMints.size >= 6) break;
        }
      } catch (error) {
        console.warn('Collection address sample lookup failed:', symbol, path.endsWith('/listings') ? 'listings' : 'activities', error.status || 'network');
      }
      if (candidateMints.size >= 6) break;
    }

    const discoveredAddresses = new Map();
    for (const mint of [...candidateMints].slice(0, 6)) {
      try {
        const [tokenPayload, asset] = await Promise.all([
          magicEdenGet('/tokens/' + encodeURIComponent(mint)).catch(() => null),
          quicknodeRpc('getAsset', { id:mint, options:{ showCollectionMetadata:true } })
        ]);
        const token = tokenPayload?.token || tokenPayload?.nft || tokenPayload?.item || tokenPayload || {};
        const tokenCollection = readMagicEdenCollection(token);
        if (tokenCollection.collectionSymbol && tokenCollection.collectionSymbol.toLowerCase() !== key) continue;
        const grouping = (asset?.grouping || []).find(item => item.group_key === 'collection');
        const dasAddress = grouping?.group_value;
        if (!dasAddress || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(dasAddress)) continue;
        if (tokenCollection.collectionAddress && tokenCollection.collectionAddress !== dasAddress) {
          console.warn('Collection address mismatch between Magic Eden and DAS:', symbol);
          continue;
        }
        discoveredAddresses.set(dasAddress, (discoveredAddresses.get(dasAddress) || 0) + 1);
        if (discoveredAddresses.size > 1) break;
      } catch (error) {
        console.warn('Collection address DAS sample failed:', symbol, error.status || 'network');
      }
    }
    let address = null;
    if (discoveredAddresses.size === 1) {
      address = [...discoveredAddresses.keys()][0];
    } else if (discoveredAddresses.size > 1) {
      console.warn('Collection address resolver found conflicting DAS groups:', symbol);
    } else if (details?.collectionAddress && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(details.collectionAddress)) {
      address = details.collectionAddress;
    }
    const result = { address, source:address ? (discoveredAddresses.size ? 'Magic Eden token sample verified by QuickNode DAS' : 'Magic Eden collection directory') : null };
    dasCollectionAddressCache.set(key, { ...result, at:Date.now() });
    return result;
  })().finally(() => dasCollectionAddressPending.delete(key));
  dasCollectionAddressPending.set(key, pending);
  return pending;
}

async function lookupCollectionFromMint(mint) {
  if (!mint) return null;
  const cached = collectionLookupCache.get(mint), cacheAge = cached?.data ? 6 * 60 * 60 * 1000 : 5 *  60 * 1000;
  if (cached && Date.now() - cached.at < cacheAge) return cached.data;
  if (collectionLookupPending.has(mint)) return collectionLookupPending.get(mint);

  const pending = (async () => {
    let result = null;
    try {
      const token = await magicEdenGet('/tokens/' + encodeURIComponent(mint));
      const fromToken = readMagicEdenCollection(token?.token || token?.nft || token?.item || token);
      if (fromToken.collectionSymbol) {
        const details = await getMagicEdenCollectionDetails(fromToken.collectionSymbol);
        result = { ...fromToken, ...(details || {}), collectionSymbol: fromToken.collectionSymbol,
          name: details?.name || fromToken.name || fromToken.collectionSymbol.replace(/[_-]+/g, ' '),
          image: details?.image || fromToken.image || null,
          collectionAddress: fromToken.collectionAddress || details?.collectionAddress || null,
          source: 'Magic Eden public API' };
      } else if (fromToken.collectionAddress && (fromToken.name || fromToken.image)) {
        result = { ...fromToken, source: 'Magic Eden public API' };
      }
    } catch (error) {
      console.error('Magic Eden token collection lookup failed:', error.status || 'network', error.message);
    }
    if (!result?.collectionSymbol && (!result?.collectionAddress || !result?.name || !result?.image)) {
      try {
        const asset = await quicknodeRpc('getAsset', { id: mint, options: { showCollectionMetadata: true } });
        const grouping = (asset?.grouping || []).find(x => x.group_key === 'collection'), cm = grouping?.collection_metadata || {};
        const das = grouping?.group_value ? { collectionAddress: grouping.group_value, name: cm.name || grouping.name || null,
          onChainSymbol: cm.symbol || null, image: cm.image || null, verified: Boolean(grouping.verified), source: 'QuickNode Metaplex DAS' } : null;
        if (das) result = { ...(result || {}), ...das, collectionSymbol: result?.collectionSymbol || null, onChainSymbol: result?.onChainSymbol || das.onChainSymbol || null,
          name: result?.name || das.name || null, image: result?.image || das.image || null };
      } catch (error) { console.error('QuickNode DAS collection lookup failed:', error.status || 'network', error.message); }
    }
    collectionLookupCache.set(mint, { at: Date.now(), data: result });
    return result;
  })();
  collectionLookupPending.set(mint, pending);
  try { return await pending; }
  finally { collectionLookupPending.delete(mint); }
}
async function getBitquerySalesSnapshot() {
  if (bitquerySalesSnapshot.data && Date.now() - bitquerySalesSnapshot.at < 60000) return bitquerySalesSnapshot.data;
  if (bitquerySalesSnapshot.pending) return bitquerySalesSnapshot.pending;
  bitquerySalesSnapshot.pending = (async () => {
    // Fetch one 24-hour snapshot and derive 5m/15m/1h/24h windows locally.
    // Switching dashboard filters therefore does not create four Bitquery requests.
    const since = new Date(Date.now() - 1440 * 60000).toISOString();
    const query = 'query { Solana { DEXTradeByTokens(limit: {count: 250}, orderBy: {descending: Block_Time}, where: {Block: {Time: {since: "' + since + '"}}, Trade: {Currency: {Fungible: false}, Dex: {ProtocolFamily: {is: "MagicEden"}}}, Transaction: {Result: {Success: true}}}) { Block { Time } Transaction { Signature } Trade { Dex { ProtocolFamily ProtocolName } Currency { Name Symbol MintAddress CollectionAddress } Amount Side { Amount Currency { Symbol MintAddress } } } } } }';
    const payload = await bitqueryGraphql(query);
    if (payload.errors?.length) { const e = new Error(payload.errors[0].message); e.details = payload.errors; throw e; }
    const sales = (payload.data?.Solana?.DEXTradeByTokens || []).map(row => {
      const t = row.Trade || {};
      return { time: row.Block?.Time || null, signature: row.Transaction?.Signature || null,
        symbol: t.Currency?.Symbol || 'Unknown', name: t.Currency?.Name || t.Currency?.Symbol || 'Unknown',
        mint: t.Currency?.MintAddress || null, collectionAddress: t.Currency?.CollectionAddress || null,
        nftAmount: t.Amount ?? null, price: t.Side?.Amount ?? null,
        priceCurrency: t.Side?.Currency?.Symbol || null, priceCurrencyMint: t.Side?.Currency?.MintAddress || null,
        marketplace: t.Dex?.ProtocolName || t.Dex?.ProtocolFamily || 'Magic Eden' };
    });
    bitquerySalesSnapshot = { at: Date.now(), data: sales, pending: null };
    return sales;
  })().catch(error => {
    bitquerySalesSnapshot.pending = null;
    throw error;
  });
  return bitquerySalesSnapshot.pending;
}


const magicEdenSalesCache = new Map();
const magicEdenDirectorySnapshot = { at: 0, collections: null, pages: 0, pending: null };
const SALES_STATE_FILE = process.env.SALES_STATE_FILE || '/tmp/nft-sales-scanner-state.json';
const magicEdenScanner = {
  running: false, collections: [], index: 0, cycle: 0,
  salesById: new Map(), rawActivityRows: 0, recognizedSaleRows: 0,
  knownDirectorySymbols: new Set(), directoryFirstSeenAt: new Map(), priorityCollections: [], priorityCollectionSymbols: new Set(), lastScannedSymbol: null,
  missingTimestampSales: 0, activityTypeCounts: {}, activitySamples: [], errors: [],
  directoryPages: 0, directoryCollectionsAvailable: 0,
  cycleStartedAt: null, lastCycleCompletedAt: null, lastUpdatedAt: null,
  stateLoaded: false, savePending: false,
  hotCollections: [], hotCollectionIndex: 0, hotCollectionScanAt: 0,
  activityPagesFetched: 0, activityPagesTruncated: 0,
  activityOffsets: new Map(), scanMetrics: [], cooldownSkips: 0
};

function loadMagicEdenScannerState() {
  if (magicEdenScanner.stateLoaded) return;
  magicEdenScanner.stateLoaded = true;
  try {
    const saved = JSON.parse(fs.readFileSync(SALES_STATE_FILE, 'utf8'));
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const sales = Array.isArray(saved.sales) ? saved.sales.filter(x => x?.time && new Date(x.time).getTime() >= cutoff) : [];
    magicEdenScanner.salesById = new Map(sales.map(sale => {
      const identity = sale.signature ? sale.signature + '|' + (sale.mint || [sale.time, sale.price ?? '', sale.name].join('|')) :
        [sale.collectionSymbol || '', sale.mint || '', sale.time, sale.price ?? '', sale.name].join('|');
      return [identity, sale];
    }));
    magicEdenScanner.index = Number.isInteger(saved.index) ? Math.max(0, saved.index) : 0;
    magicEdenScanner.knownDirectorySymbols = new Set(Array.isArray(saved.directorySymbols) ? saved.directorySymbols.map(x => String(x).toLowerCase()) : []);
    magicEdenScanner.directoryFirstSeenAt = new Map(Object.entries(saved.directoryFirstSeenAt || {}).map(([symbol, at]) => [String(symbol).toLowerCase(), at]));
    magicEdenScanner.priorityCollectionSymbols = new Set(Array.isArray(saved.priorityCollectionSymbols) ? saved.priorityCollectionSymbols.map(x => String(x).toLowerCase()) : []);
    magicEdenScanner.lastScannedSymbol = saved.lastScannedSymbol || null;
    magicEdenScanner.activityOffsets = new Map(Object.entries(saved.activityOffsets || {}).map(([symbol, offset]) => [symbol, Math.max(0, Number(offset) || 0)]));
    if (!magicEdenScanner.knownDirectorySymbols.size && magicEdenScanner.index > 0) {
      // Older state files did not persist the directory cursor symbol. Restart one full pass to avoid skipping collections.
      magicEdenScanner.index = 0;
      magicEdenScanner.lastScannedSymbol = null;
    }
    magicEdenScanner.cycle = Number(saved.cycle) || 0;
    magicEdenScanner.lastUpdatedAt = saved.lastUpdatedAt || null;
    magicEdenScanner.lastCycleCompletedAt = saved.lastCycleCompletedAt || null;
    console.log('Restored NFT sales scanner state:', sales.length, 'recent sales; scan index', magicEdenScanner.index);
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Could not restore NFT scanner state:', error.message);
  }
}

function saveMagicEdenScannerState() {
  if (magicEdenScanner.savePending) return;
  magicEdenScanner.savePending = true;
  try {
    const state = {
      savedAt: new Date().toISOString(),
      index: magicEdenScanner.index,
      cycle: magicEdenScanner.cycle,
      lastUpdatedAt: magicEdenScanner.lastUpdatedAt,
      lastCycleCompletedAt: magicEdenScanner.lastCycleCompletedAt,
      lastScannedSymbol: magicEdenScanner.lastScannedSymbol,
      directorySymbols: [...magicEdenScanner.knownDirectorySymbols],
      directoryFirstSeenAt: Object.fromEntries(magicEdenScanner.directoryFirstSeenAt),
      priorityCollectionSymbols: [...magicEdenScanner.priorityCollectionSymbols],
      activityOffsets: Object.fromEntries(magicEdenScanner.activityOffsets),
      sales: [...magicEdenScanner.salesById.values()]
    };
    const temp = SALES_STATE_FILE + '.tmp';
    fs.mkdirSync(path.dirname(SALES_STATE_FILE), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(state));
    fs.renameSync(temp, SALES_STATE_FILE);
  } catch (error) {
    console.warn('Could not persist NFT scanner state:', error.message);
  } finally {
    magicEdenScanner.savePending = false;
  }
}

function normalizeMagicEdenActivityTime(rawTime) {
  if (typeof rawTime === 'number' && Number.isFinite(rawTime)) {
    return new Date(rawTime < 1000000000000 ? rawTime * 1000 : rawTime).toISOString();
  }
  if (typeof rawTime === 'string') {
    if (/^\d{10}$/.test(rawTime)) return new Date(Number(rawTime) * 1000).toISOString();
    const parsed = Date.parse(rawTime);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

async function getAllMagicEdenCollections() {
  if (magicEdenDirectorySnapshot.collections &&
      Date.now() - magicEdenDirectorySnapshot.at < 15 * 60 * 1000) {
    return magicEdenDirectorySnapshot;
  }
  if (magicEdenDirectorySnapshot.pending) return magicEdenDirectorySnapshot.pending;

  magicEdenDirectorySnapshot.pending = (async () => {
    const bySymbol = new Map();
    let pages = 0;

    // Prioritize collections with recent marketplace activity so the first
    // results appear quickly, then append the complete public directory.
    try {
      const popularRaw = await magicEdenGet('/marketplace/popular_collections', { timeRange: '1d' });
      const popularRows = Array.isArray(popularRaw) ? popularRaw :
        (popularRaw?.collections || popularRaw?.results || popularRaw?.data || popularRaw?.items || []);
      popularRows
        .filter(row => row && (row.symbol || row.collectionSymbol))
        .sort((a, b) => Number(b.volumeAll || b.volume24hr || b.volume_24hr || b.volume_24hr_sol || 0) -
                        Number(a.volumeAll || a.volume24hr || a.volume_24hr || a.volume_24hr_sol || 0))
        .forEach(row => {
          const symbol = String(row.symbol || row.collectionSymbol).trim();
          if (symbol && !bySymbol.has(symbol.toLowerCase())) bySymbol.set(symbol.toLowerCase(), normalizeCollection(row));
        });
    } catch (error) {
      console.warn('Magic Eden popular collections lookup failed; continuing with full directory:', error.status || 'network', error.message);
    }

    for (let offset = 0; offset < 10000; offset += 500) {
      const raw = await magicEdenGet('/collections', { offset, limit: 500 });
      const rows = Array.isArray(raw) ? raw :
        (raw?.collections || raw?.results || raw?.data || raw?.items || []);
      pages++;
      for (const row of rows) {
        const symbol = String(row?.symbol || row?.collectionSymbol || '').trim();
        if (symbol && !bySymbol.has(symbol.toLowerCase())) bySymbol.set(symbol.toLowerCase(), normalizeCollection(row));
      }
      if (rows.length < 500) break;
    }
    const result = { at: Date.now(), collections: [...bySymbol.values()], pages, pending: null };
    const pendingPrioritySymbols = magicEdenScanner.priorityCollectionSymbols;
    for (const collection of result.collections) {
      const symbol = String(collection.symbol || '').toLowerCase();
      if (symbol && pendingPrioritySymbols.has(symbol) && !magicEdenScanner.priorityCollections.some(item => String(item.symbol || '').toLowerCase() === symbol)) {
        magicEdenScanner.priorityCollections.push(collection);
      }
    }
    const knownSymbols = magicEdenScanner.knownDirectorySymbols;
    const newlyDiscovered = knownSymbols.size
      ? result.collections.filter(collection => !knownSymbols.has(String(collection.symbol || '').toLowerCase()))
      : [];
    const detectedAt = new Date().toISOString();
    for (const collection of result.collections) {
      const symbol = String(collection.symbol || '').toLowerCase();
      if (!symbol) continue;
      const raw = collection.raw || {};
      const rawCreatedAt = raw.createdAt ?? raw.created_at ?? raw.created ?? raw.creationDate ?? raw.creation_date ?? null;
      collection.sourceCreatedAt = normalizeMagicEdenActivityTime(rawCreatedAt);
      if (!magicEdenScanner.directoryFirstSeenAt.has(symbol) && knownSymbols.size && !knownSymbols.has(symbol)) {
        magicEdenScanner.directoryFirstSeenAt.set(symbol, detectedAt);
      }
      collection.firstSeenAt = magicEdenScanner.directoryFirstSeenAt.get(symbol) || null;
    }
    for (const collection of newlyDiscovered) {
      const symbol = String(collection.symbol || '').toLowerCase();
      if (symbol && !magicEdenScanner.priorityCollectionSymbols.has(symbol)) {
        magicEdenScanner.priorityCollectionSymbols.add(symbol);
        magicEdenScanner.priorityCollections.push(collection);
      }
    }
    magicEdenScanner.knownDirectorySymbols = new Set(result.collections.map(collection => String(collection.symbol || '').toLowerCase()).filter(Boolean));
    // Persist the initial directory baseline even when no new symbols were found.
    // Without this, a restart repeatedly forgets its baseline and cannot detect launches.
    saveMagicEdenScannerState();
    if (newlyDiscovered.length) {
      console.log('Magic Eden directory refresh discovered', newlyDiscovered.length,
        'new collections; queued', magicEdenScanner.priorityCollections.length, 'for priority scanning');
    }
    magicEdenDirectorySnapshot.at = result.at;
    magicEdenDirectorySnapshot.collections = result.collections;
    magicEdenDirectorySnapshot.pages = result.pages;
    magicEdenDirectorySnapshot.pending = null;
    return result;
  })().catch(error => {
    magicEdenDirectorySnapshot.pending = null;
    throw error;
  });
  return magicEdenDirectorySnapshot.pending;
}

async function refreshMagicEdenHotCollections() {
  if (magicEdenScanner.hotCollections.length &&
      Date.now() - magicEdenScanner.hotCollectionScanAt < 60000) return;
  try {
    const raw = await magicEdenGet('/marketplace/popular_collections', { timeRange: '1h' });
    const rows = Array.isArray(raw) ? raw :
      (raw?.collections || raw?.results || raw?.data || raw?.items || []);
    const bySymbol = new Map();
    rows.filter(row => row && (row.symbol || row.collectionSymbol))
      .sort((a, b) => Number(b.volumeAll || b.volume24hr || b.volume_24hr || b.volume_24hr_sol || 0) -
                      Number(a.volumeAll || a.volume24hr || a.volume_24hr || a.volume_24hr_sol || 0))
      .forEach(row => {
        const symbol = String(row.symbol || row.collectionSymbol).trim();
        if (symbol && !bySymbol.has(symbol.toLowerCase())) bySymbol.set(symbol.toLowerCase(), normalizeCollection(row));
      });
    magicEdenScanner.hotCollections = [...bySymbol.values()].slice(0, 60);
    if (!magicEdenScanner.hotCollections.length) magicEdenScanner.hotCollections = magicEdenScanner.collections.slice(0, 60);
    magicEdenScanner.hotCollectionIndex = 0;
    magicEdenScanner.hotCollectionScanAt = Date.now();
    console.log('Magic Eden priority collection refresh:', magicEdenScanner.hotCollections.length);
  } catch (error) {
    console.warn('Magic Eden priority collection refresh failed:', error.status || 'network', error.message);
    if (!magicEdenScanner.hotCollections.length) magicEdenScanner.hotCollections = magicEdenScanner.collections.slice(0, 60);
    magicEdenScanner.hotCollectionIndex = 0;
    magicEdenScanner.hotCollectionScanAt = Date.now();
  }
}

function recordMagicEdenActivitySale(item, collection) {
  const originalType = String(item.type || item.activityType || item.activity_type || item.txType || '').trim();
  const normalizedType = originalType.toLowerCase().replace(/[^a-z]/g, '');
  const typeLabel = originalType || '(missing)';
  magicEdenScanner.activityTypeCounts[typeLabel] = (magicEdenScanner.activityTypeCounts[typeLabel] || 0) + 1;
  if (magicEdenScanner.activitySamples.length < 8) {
    const timeFields = ['blockTime','block_time','blocktime','time','createdAt','created_at','timestamp','ts'];
    magicEdenScanner.activitySamples.push({
      keys: Object.keys(item || {}).slice(0, 60),
      type: originalType || null,
      timeFields: Object.fromEntries(timeFields.filter(key => item?.[key] !== undefined).map(key => [key, item[key]])),
      tokenKeys: Object.keys(item?.token || item?.nft || item?.item || item?.asset || {}).slice(0, 30)
    });
  }
  const isSale = ['buynow','acceptbid','buy','sale','auctionbuy','sold','purchase','purchasesale'].includes(normalizedType);
  if (!isSale) return false;

  magicEdenScanner.recognizedSaleRows++;
  // Return a per-row result so overlapping hot/backfill scans can report
  // accurate local counts without diffing a shared global counter.
  const token = item.token || item.nft || item.item || item.asset || {};
  const rawTime = item.blockTime ?? item.block_time ?? item.blocktime ?? item.time ??
    item.createdAt ?? item.created_at ?? item.timestamp ?? item.ts ?? null;
  const time = normalizeMagicEdenActivityTime(rawTime);
  if (!time) {
    magicEdenScanner.missingTimestampSales++;
    return true;
  }
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  if (new Date(time).getTime() < cutoff) return true;

  const rawPrice = item.priceSol ?? item.price_sol ?? item.price ?? item.amount ?? item.paymentAmount ?? null;
  const price = typeof rawPrice === 'object' && rawPrice ? (rawPrice.sol ?? rawPrice.amount ?? null) : rawPrice;
  const mint = item.tokenMint || item.token_mint || item.mint || item.mintAddress ||
    token.tokenMint || token.mint || token.mintAddress || token.id || null;
  const symbol = String(collection.symbol || '');
  const collectionMeta = {
    collectionSymbol: symbol,
    name: collection.name || symbol,
    image: collection.image || null,
    collectionAddress: collection.collectionAddress || null,
    floorPrice: collection.floorPrice ?? null,
    listedCount: collection.listedCount ?? null,
    verified: Boolean(collection.verified)
  };
  const signature = item.signature || item.txSignature || item.tx_signature || item.transaction_id || null;
  const sale = {
    time, signature,
    symbol: token.symbol || symbol,
    name: token.name || token.title || item.name || item.tokenName || collection.name || symbol,
    mint, collectionAddress: collectionMeta.collectionAddress, collectionSymbol: symbol,
    collectionMeta, nftAmount: 1,
    price: price === null ? null : Number(price),
    priceCurrency: item.currency || item.paymentSymbol || item.priceCurrency || 'SOL',
    priceCurrencyMint: item.currencyMint || item.paymentMint || item.priceInfo?.solPrice?.address || null,
    buyer: item.buyer || null,
    seller: item.seller || null,
    verifiedBy: item.verifiedBy || null,
    marketplace: 'Magic Eden'
  };
  const identity = signature ? signature + '|' + (mint || [time, sale.price ?? '', sale.name].join('|')) : [symbol, mint || '', time, sale.price ?? '', sale.name].join('|');
  const prior = magicEdenScanner.salesById.get(identity);
  // Preserve the stronger on-chain + exact Magic Eden activity verification if
  // the rotating collection scanner later sees the same transaction.
  if (prior?.verifiedBy && !sale.verifiedBy) return true;
  magicEdenScanner.salesById.set(identity, prior && sale.verifiedBy ? { ...prior, ...sale } : sale);
  return true;
}

const magicEdenProgramActivityCache = new Map();

async function promoteVerifiedMagicEdenProgramSale(result) {
  if (!['sale_candidate_unverified', 'purchase_transfer_candidate_unverified'].includes(result?.classification)) return null;
  const transfers = Array.isArray(result.nftTransfers) ? result.nftTransfers : [];
  for (const transfer of transfers) {
    if (!transfer?.mint || !transfer?.from || !transfer?.to) continue;
    try {
      const cacheKey = String(transfer.mint);
      const cached = magicEdenProgramActivityCache.get(cacheKey);
      let rows;
      if (cached && Date.now() - cached.at < 10000) {
        rows = cached.rows;
      } else {
        const payload = await magicEdenGet('/tokens/' + encodeURIComponent(cacheKey) + '/activities', { offset: 0, limit: 100 });
        rows = Array.isArray(payload) ? payload : findListingRows(payload);
        magicEdenProgramActivityCache.set(cacheKey, { at: Date.now(), rows });
        while (magicEdenProgramActivityCache.size > 500) {
          magicEdenProgramActivityCache.delete(magicEdenProgramActivityCache.keys().next().value);
        }
      }
      if (result.slot === undefined || result.slot === null) continue;
      const m2Participants = result.program === 'M2' && result.marketplaceParticipants?.buyer === transfer.to
        ? result.marketplaceParticipants : null;
      const activity = findMatchingMagicEdenSaleActivity(rows, {
        signature: result.signature, mint: transfer.mint,
        from: m2Participants?.seller || transfer.from,
        to: m2Participants?.buyer || transfer.to, slot: result.slot
      });
      if (!activity) continue;
      const verifiedIdentity = result.signature + '|' + transfer.mint;
      const priorVerifiedSale = magicEdenScanner.salesById.get(verifiedIdentity);
      if (priorVerifiedSale?.verifiedBy) {
        result.feedPromotion = 'already_verified';
        result.promotedSale = {
          signature: result.signature, mint: transfer.mint,
          seller: priorVerifiedSale.seller || activity.seller || transfer.from,
          buyer: priorVerifiedSale.buyer || activity.buyer || transfer.to,
          collectionSymbol: priorVerifiedSale.collectionSymbol || activity.collectionSymbol || null,
          price: priorVerifiedSale.price ?? Number(activity.price), currency: 'SOL', slot: result.slot
        };
        return result.promotedSale;
      }

      // Token name/image are optional enrichment. A metadata endpoint failure
      // must not suppress a sale already verified by exact activity + chain data.
      let token = {};
      try {
        const tokenPayload = await magicEdenGet('/tokens/' + encodeURIComponent(cacheKey));
        token = tokenPayload?.token || tokenPayload?.nft || tokenPayload?.item || tokenPayload || {};
      } catch (metadataError) {
        console.warn('Magic Eden token metadata unavailable for verified sale:', cacheKey, metadataError.message);
      }
      const collectionSymbol = String(activity.collectionSymbol || activity.collection_symbol || token.collectionSymbol || '');
      let collectionDetails = null;
      if (collectionSymbol) {
        try {
          collectionDetails = await getMagicEdenCollectionDetails(collectionSymbol);
        } catch (collectionError) {
          console.warn('Magic Eden collection metadata unavailable for verified sale:', collectionSymbol, collectionError.message);
        }
      }
      const collection = {
        symbol: collectionSymbol,
        name: collectionDetails?.name || collectionSymbol || 'Unknown Collection',
        image: collectionDetails?.image || null,
        collectionAddress: collectionDetails?.collectionAddress || null,
        floorPrice: collectionDetails?.floorPrice ?? null,
        listedCount: collectionDetails?.listedCount ?? null,
        verified: Boolean(collectionDetails?.verified)
      };
      recordMagicEdenActivitySale({
        ...activity,
        type: activity.type || 'buyNow',
        tokenMint: transfer.mint,
        token: {
          ...token,
          mint: transfer.mint,
          name: token.name || token.title || activity.name || activity.tokenName || null
        },
        priceCurrency: activity.priceCurrency || activity.currency || 'SOL',
        verifiedBy: 'finalized-onchain-transfer+magiceden-exact-activity'
      }, collection);
      saveMagicEdenScannerState();
      const promoted = {
        signature: result.signature, mint: transfer.mint,
        seller: activity.seller || transfer.from, buyer: transfer.to,
        collectionSymbol, price: Number(activity.price),
        currency: 'SOL', slot: result.slot
      };
      magicEdenProgramMonitor.promotedSales++;
      result.feedPromotion = 'verified_magiceden_activity';
      result.promotedSale = promoted;
      return promoted;
    } catch (error) {
      magicEdenProgramMonitor.enrichmentErrors++;
      magicEdenProgramMonitor.lastError = 'Magic Eden activity enrichment: ' + error.message;
      console.warn('Magic Eden on-chain sale enrichment failed:', error.status || 'network', error.message);
    }
  }
  result.feedPromotion = 'not_promoted_no_exact_magiceden_match';
  return null;
}

const magicEdenCollectionScanAt = new Map();
// Hot collections and full-directory backfill must not share cooldowns:
// a backfill scan must never suppress the hot scan's fresh offset-0 request.
const magicEdenHotCollectionScanAt = new Map();
async function scanMagicEdenCollection(collection, options = {}) {
  const symbol = String(collection.symbol || '').trim();
  if (!symbol) return false;
  const scanKey = symbol.toLowerCase();
  const hotScan = options.mode === 'hot';
  const scanTimes = hotScan ? magicEdenHotCollectionScanAt : magicEdenCollectionScanAt;
  const lastScanAt = scanTimes.get(scanKey) || 0;
  // Independent cooldowns prevent either scanner from suppressing the other.
  // Hot scans always refresh newest activity (offset 0); directory scans keep
  // their own persisted cursor for bounded 24-hour historical backfill.
  if (recordCollectionCooldownSkip({
    scanner: magicEdenScanner, scanTimes, scanKey, symbol, hotScan, now: Date.now()
  })) return true;

  let succeeded = false;
  const scanStartedAt = Date.now();
  let scanRawRows = 0;
  let scanRecognizedSaleRows = 0;
  let scanError = null;
  try {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const scanPlan = getMagicEdenActivityScanPlan(
      hotScan ? 'hot' : 'backfill',
      magicEdenScanner.activityOffsets.get(scanKey) || 0
    );
    const currentOffset = scanPlan.offset;
    const pageResult = await fetchRecentActivityPages(
      async (offset, limit) => findListingRows(await magicEdenGet(
        '/collections/' + encodeURIComponent(symbol) + '/activities',
        { offset, limit }, { priority: hotScan ? 0 : 20 }
      )),
      {
        cutoff,
        limit: 100,
        startOffset: currentOffset,
        maxPages: 1,
        onPage: rows => {
          magicEdenScanner.rawActivityRows += rows.length;
          scanRawRows += rows.length;
          for (const item of rows) {
            if (recordMagicEdenActivitySale(item, collection)) scanRecognizedSaleRows++;
            enqueueArbitrageListing(item, collection);
          }
        }
      }
    );
    magicEdenScanner.activityPagesFetched += pageResult.pages;
    if (scanPlan.persistOffset) {
      magicEdenScanner.activityOffsets.set(scanKey, pageResult.nextOffset || 0);
      if (pageResult.truncated) {
        magicEdenScanner.activityPagesTruncated++;
        console.log('Magic Eden backfill cursor advanced:', symbol, currentOffset, '->', pageResult.nextOffset);
      }
    }
    succeeded = true;
    scanTimes.set(scanKey, Date.now());
  } catch (error) {
    scanError = error.message;
    magicEdenScanner.errors.push(symbol + ': ' + error.message);
    if (magicEdenScanner.errors.length > 40) magicEdenScanner.errors.shift();
    console.error('Magic Eden activity lookup failed for', symbol, error.status || 'network', error.message, error.details ? JSON.stringify(error.details).slice(0, 500) : '');
  }

  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [id, sale] of magicEdenScanner.salesById) {
    if (!sale.time || new Date(sale.time).getTime() < cutoff) magicEdenScanner.salesById.delete(id);
  }
  magicEdenScanner.lastUpdatedAt = new Date().toISOString();
  magicEdenScanner.scanMetrics.push({ symbol, mode: hotScan ? 'hot' : 'backfill', startedAt: new Date(scanStartedAt).toISOString(), durationMs: Date.now() - scanStartedAt, rawRows: scanRawRows, recognizedSaleRows: scanRecognizedSaleRows, success: succeeded, error: scanError });
  if (magicEdenScanner.scanMetrics.length > 100) magicEdenScanner.scanMetrics.shift();
  saveMagicEdenScannerState();
  return succeeded;
}

async function runMagicEdenSalesScanner() {
  if (magicEdenScanner.running) return;
  loadMagicEdenScannerState();
  magicEdenScanner.running = true;
  try {
    while (true) {
      try {
        const directory = await getAllMagicEdenCollections();
        magicEdenScanner.collections = directory.collections;
        if (magicEdenScanner.lastScannedSymbol) {
          const cursorIndex = magicEdenScanner.collections.findIndex(collection =>
            String(collection.symbol || '').toLowerCase() === String(magicEdenScanner.lastScannedSymbol).toLowerCase());
          if (cursorIndex >= 0) magicEdenScanner.index = cursorIndex + 1;
        }
        magicEdenScanner.directoryPages = directory.pages;
        magicEdenScanner.directoryCollectionsAvailable = directory.collections.length;

        if (!magicEdenScanner.cycleStartedAt) {
          magicEdenScanner.cycleStartedAt = new Date().toISOString();
          // Keep rolling diagnostic counters across cycles; sales themselves
          // are independently pruned to the requested 24-hour window.
          magicEdenScanner.errors = [];
        }

        if (!magicEdenScanner.collections.length) {
          await new Promise(resolve => setTimeout(resolve, 30000));
          continue;
        }

        if (magicEdenScanner.priorityCollections.length) {
          const priorityCollection = magicEdenScanner.priorityCollections.shift();
          magicEdenScanner.priorityCollectionSymbols.delete(String(priorityCollection.symbol || '').toLowerCase());
          await scanMagicEdenCollection(priorityCollection);
          saveMagicEdenScannerState();
          continue;
        }

        if (magicEdenScanner.index >= magicEdenScanner.collections.length) {
          magicEdenScanner.lastCycleCompletedAt = new Date().toISOString();
          magicEdenScanner.cycle++;
          magicEdenScanner.index = 0;
          magicEdenScanner.lastScannedSymbol = null;
          magicEdenScanner.cycleStartedAt = new Date().toISOString();
          saveMagicEdenScannerState();
          // Keep rolling diagnostic counters across cycles; sales themselves
          // are independently pruned to the requested 24-hour window.
          magicEdenScanner.errors = [];
        }

        const collection = magicEdenScanner.collections[magicEdenScanner.index];
        const scanned = await scanMagicEdenCollection(collection);
        if (!scanned) {
          // Keep the cursor on this collection; magicEdenGet has already
          // performed bounded 429/network retries before this cooldown.
          await new Promise(resolve => setTimeout(resolve, 15000));
          continue;
        }
        magicEdenScanner.lastScannedSymbol = String(collection.symbol || '');
        magicEdenScanner.index++;
        saveMagicEdenScannerState();
      } catch (error) {
        magicEdenScanner.errors.push('Scanner: ' + error.message);
        if (magicEdenScanner.errors.length > 40) magicEdenScanner.errors.shift();
        console.error('Magic Eden all-collection scanner error:', error.status || 'network', error.message);
        await new Promise(resolve => setTimeout(resolve, 10000));
      }
    }
  } finally {
    magicEdenScanner.running = false;
  }
}

let magicEdenHotScannerRunning = false;
async function runMagicEdenHotSalesScanner() {
  if (magicEdenHotScannerRunning) return;
  magicEdenHotScannerRunning = true;
  try {
    while (true) {
      try {
        await refreshMagicEdenHotCollections();
        const hot = magicEdenScanner.hotCollections.slice();
        for (const collection of hot) {
          await scanMagicEdenCollection(collection, { mode: 'hot' });
        }
        // A complete hot pass is kept independent from the slower full-directory pass.
        await new Promise(resolve => setTimeout(resolve, 15000));
      } catch (error) {
        console.warn('Magic Eden hot sales scanner cycle failed:', error.status || 'network', error.message);
        await new Promise(resolve => setTimeout(resolve, 10000));
      }
    }
  } finally {
    magicEdenHotScannerRunning = false;
  }
}
function ensureMagicEdenSalesScanner() {
  if (!magicEdenScanner.running) {
    runMagicEdenSalesScanner().catch(error => {
      magicEdenScanner.running = false;
      console.error('Magic Eden sales scanner stopped:', error.message);
    });
  }
  if (!magicEdenHotScannerRunning) {
    runMagicEdenHotSalesScanner().catch(error => {
      magicEdenHotScannerRunning = false;
      console.error('Magic Eden hot sales scanner stopped:', error.message);
    });
  }
}

async function getMagicEdenSalesSnapshot() {
  loadMagicEdenScannerState();
  ensureMagicEdenSalesScanner();
  const collections = magicEdenScanner.collections;
  const magicEdenSales = [...magicEdenScanner.salesById.values()];
  let bitquerySales = [], bitqueryError = null;
  // Paid-credit Bitquery enrichment is opt-in. The free Magic Eden collection
  // activity scanner remains the default sales source; enable this only when
  // the operator explicitly configures BITQUERY_SALES_ENABLED=true.
  if (process.env.BITQUERY_SALES_ENABLED === 'true') {
    try {
      bitquerySales = await getBitquerySalesSnapshot();
    } catch (error) {
      bitqueryError = error.message;
      console.warn('Bitquery supplemental Magic Eden sales feed unavailable:', error.status || 'network', error.message);
    }
  }
  const merged = new Map();
  for (const sale of [...magicEdenSales, ...bitquerySales]) {
    if (!sale?.time || !Number.isFinite(Date.parse(sale.time))) continue;
    const mint = sale.mint || '';
    const signature = sale.signature || '';
    const identity = signature
      ? signature + '|' + mint
      : [mint, sale.time, sale.price ?? '', sale.priceCurrency || ''].join('|');
    const prior = merged.get(identity);
    // Prefer the Magic Eden collection-enriched row when both feeds report a trade.
    if (!prior || (sale.collectionMeta && !prior.collectionMeta)) merged.set(identity, sale);
  }
  const sales = [...merged.values()]
    .sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime());
  return {
    sales, collections, errors: [...magicEdenScanner.errors],
    discoverySource: process.env.BITQUERY_SALES_ENABLED === 'true' ? 'Magic Eden collection activity + exact-match M2/MMM on-chain sales + optional Bitquery trades' : 'Magic Eden collection activity + exact-match M2/MMM on-chain sales (Bitquery disabled by default)',
    bitquerySalesRows: bitquerySales.length,
    bitqueryError,
    directoryPages: magicEdenScanner.directoryPages,
    directoryCollectionsAvailable: magicEdenScanner.directoryCollectionsAvailable,
    timeRange: '1d',
    sampledCollections: magicEdenScanner.index,
    rawActivityRows: magicEdenScanner.rawActivityRows,
    activityTypeCounts: { ...magicEdenScanner.activityTypeCounts },
    activitySamples: magicEdenScanner.activitySamples.slice(0, 8),
    activityPagesFetched: magicEdenScanner.activityPagesFetched,
    activityPagesTruncated: magicEdenScanner.activityPagesTruncated,
    recentCollectionScans: magicEdenScanner.scanMetrics.slice(-30),
    cooldownSkips: magicEdenScanner.cooldownSkips,
    requestScheduler: magicEdenScheduler.getStats(),
    recognizedSaleRows: magicEdenScanner.recognizedSaleRows,
    missingTimestampSales: magicEdenScanner.missingTimestampSales,
    scanProgress: {
      running: magicEdenScanner.running,
      cycle: magicEdenScanner.cycle + 1,
      scanned: magicEdenScanner.index,
      total: magicEdenScanner.directoryCollectionsAvailable,
      percent: magicEdenScanner.directoryCollectionsAvailable
        ? Math.round(magicEdenScanner.index / magicEdenScanner.directoryCollectionsAvailable * 100) : 0,
      lastUpdatedAt: magicEdenScanner.lastUpdatedAt,
      lastCycleCompletedAt: magicEdenScanner.lastCycleCompletedAt
    }
  };
}

async function getGlobalNftSales(minutes) {
  // Magic Eden is the only source in this pipeline. Tensor has its own endpoint
  // and never participates in this cache, grouping, collection directory, or deduplication path.
  const old = salesCache.get(minutes);
  if (old && Date.now() - old.at < 5000) return old.data;
  if (salesPending.has(minutes)) return salesPending.get(minutes);
  const pending = (async () => {
    const snapshotData = await getMagicEdenSalesSnapshot(minutes);
    const cutoff = Date.now() - minutes * 60000;
    const sales = snapshotData.sales.filter(sale => !sale.time || new Date(sale.time).getTime() >= cutoff)
      .sort((a,b) => new Date(b.time).getTime() - new Date(a.time).getTime());
    const groups = new Map();
    for (const sale of sales) {
      const address = sale.collectionAddress || sale.collectionMeta?.collectionAddress || null;
      const key = address ? 'collection:' + String(address).toLowerCase() : (sale.collectionSymbol ? 'symbol:' + String(sale.collectionSymbol).toLowerCase() : (sale.mint ? 'mint:' + sale.mint : 'ticker:' + sale.symbol));
      const g = groups.get(key) || { key, collectionAddress:address, sampleMint:sale.mint, symbol:sale.symbol, name:sale.name, salesCount:0, volumeSol:0, lastSale:sale.time, marketplace:'Magic Eden', collectionMeta:sale.collectionMeta || null };
      g.salesCount++;
      if ((['SOL','WSOL'].includes(String(sale.priceCurrency || '').toUpperCase()) || sale.priceCurrencyMint === 'So11111111111111111111111111111111111111112') && Number.isFinite(Number(sale.price))) g.volumeSol += Number(sale.price);
      if (sale.time && (!g.lastSale || new Date(sale.time) > new Date(g.lastSale))) g.lastSale = sale.time;
      groups.set(key,g);
    }
    const lookupCandidates = [...groups.values()].filter(g => g.sampleMint && !g.collectionMeta).sort((a,b) => b.salesCount-a.salesCount).slice(0,50);
    await Promise.all(lookupCandidates.slice(0,16).map(async g => { g.collectionMeta = await lookupCollectionFromMint(g.sampleMint); }));
    for (const g of lookupCandidates.slice(16)) lookupCollectionFromMint(g.sampleMint).catch(() => null);
    const groupedSales = [...groups.values()].sort((a,b) => b.salesCount-a.salesCount || b.volumeSol-a.volumeSol);
    const data = { sales, groups:groupedSales, sourceDiagnostics:{ source:'Magic Eden public collection activity + exact-signature M2/MMM token-activity matches', sampledCollections:snapshotData.sampledCollections, directoryPages:snapshotData.directoryPages || 0, directoryCollectionsAvailable:snapshotData.directoryCollectionsAvailable || 0, discoverySource:snapshotData.discoverySource, timeRange:snapshotData.timeRange, rawActivityRows:snapshotData.rawActivityRows || 0, activityTypeCounts:snapshotData.activityTypeCounts || {}, activityPagesFetched:snapshotData.activityPagesFetched || 0, activityPagesTruncated:snapshotData.activityPagesTruncated || 0, requestScheduler:snapshotData.requestScheduler || null, recentCollectionScans:snapshotData.recentCollectionScans || [], recognizedSaleRows:snapshotData.recognizedSaleRows || 0, missingTimestampSales:snapshotData.missingTimestampSales || 0, scanProgress:snapshotData.scanProgress || null, errors:snapshotData.errors || [] } };
    salesCache.set(minutes,{at:Date.now(),data});
    return data;
  })();
  salesPending.set(minutes,pending);
  try { return await pending; } finally { salesPending.delete(minutes); }
}
// Read-only reveal watcher: discovers an entire collection through QuickNode DAS,
 // then watches each public HTTPS metadata JSON URI.
revealWatcher.start();
app.get('/api/reveal-watch', (_req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(revealWatcher.getSnapshot());
});
app.post('/api/reveal-watch/collection', async (req, res) => {
  const raw = String(req.body?.collection || req.body?.url || '').trim();
  let symbol = raw;
  try {
    if (/^https:\/\//i.test(raw)) {
      const parsed = new URL(raw);
      if (!/(^|\.)magiceden\.io$/i.test(parsed.hostname)) throw new Error('Paste a Magic Eden collection link.');
      const parts = parsed.pathname.split('/').filter(Boolean);
      symbol = parts[0] === 'marketplace' ? parts[1] : parts[0];
    }
    symbol = decodeURIComponent(String(symbol || '').trim()).replace(/\/$/, '');
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(symbol)) throw new Error('Enter a valid Magic Eden collection URL or collection symbol.');
    const resolved = await resolveDasCollectionAddress(symbol);
    const collectionAddress = resolved?.address;
    if (!collectionAddress || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(collectionAddress)) {
      return res.status(422).json({ success:false, error:'Could not resolve this collection on-chain. Check that it is a supported Magic Eden Solana collection and QuickNode is configured.' });
    }
    const limit = 1000;
    let page = 1, discovered = 0, added = 0, skipped = 0, hasMore = true;
    const MAX_COLLECTION_ASSETS = 5000;
    while (hasMore && discovered < MAX_COLLECTION_ASSETS) {
      const payload = await quicknodeRpc('getAssetsByGroup', {
        groupKey:'collection', groupValue:collectionAddress, limit, page,
        options:{ showCollectionMetadata:true, showUnverifiedCollections:false }
      });
      const rows = Array.isArray(payload?.items) ? payload.items : [];
      if (!rows.length) break;
      for (const row of rows) {
        const asset = row?.asset && typeof row.asset === 'object' ? row.asset : row;
        if (!asset?.id || asset.burnt === true) continue;
        const grouping = (asset.grouping || []).find(x => x.group_key === 'collection');
        if (!grouping || grouping.group_value !== collectionAddress) continue;
        discovered++;
        const metadata = asset.content?.metadata || {};
        const uri = asset.content?.json_uri || asset.content?.metadata?.uri || asset.json_uri || asset.metadata_uri;
        if (!uri || !/^https:\/\//i.test(String(uri))) { skipped++; continue; }
        try {
          const item = revealWatcher.addWatch({
            name: metadata.name || asset.name || (symbol + ' · ' + asset.id.slice(0, 6)),
            uri, collectionSymbol:symbol
          });
          if (item.status === 'queued') added++;
        } catch (_) { skipped++; }
      }
      hasMore = rows.length === limit;
      page++;
    }
    revealWatcher.pollAll().catch(() => {});
    const snapshot = revealWatcher.getSnapshot();
    const collectionItems = snapshot.items.filter(x => x.collectionSymbol === symbol.toLowerCase());
    res.status(201).json({
      success:true, symbol, collectionAddress, discovered, added,
      watching:collectionItems.length, skipped, truncated:discovered >= MAX_COLLECTION_ASSETS,
      source:'QuickNode Metaplex DAS full collection inventory',
      note:'Metadata is checked in batches every 5 minutes. Only publicly accessible HTTPS metadata can be monitored.'
    });
  } catch (error) {
    res.status(error.status || 400).json({ success:false, error:error.message || 'Could not start collection reveal monitoring.' });
  }
});
app.delete('/api/reveal-watch/collection/:symbol', (req, res) => {
  res.json({ success:true, removed:revealWatcher.removeCollection(req.params.symbol) });
});
app.delete('/api/reveal-watch/:id', (req, res) => {
  res.json({ success:true, removed:revealWatcher.removeWatch(req.params.id) });
});


function proxyApiSh(path, allowedParams) {
  return async (req, res) => {
    try {
      const query = {};
      for (const name of allowedParams) {
        if (req.query[name] !== undefined) query[name] = req.query[name];
      }
      const data = await apiShGet(path, query);
      res.json(data);
    } catch (error) {
      console.error(`API.SH ${path} failed:`, error.status || 'network', error.message);
      res.status(error.status || 502).json({
        success: false,
        source: 'api.sh',
        error: error.message,
        details: error.details || undefined
      });
    }
  };
}

// Read-only Magic Eden data through API.SH. Each successful upstream call costs 1 credit.
app.get('/api/collections', proxyApiSh('/magiceden/v1/collections',
  ['page', 'limit']));
app.get('/api/activities', proxyApiSh('/magiceden/v1/activities',
  ['symbol', 'type', 'limit', 'page']));
app.get('/api/listings', proxyApiSh('/magiceden/v1/listings',
  ['symbol', 'offset', 'limit', 'sort', 'order', 'minPrice', 'maxPrice', 'attributes']));

// Authentication + schema smoke test against Bitquery V2 Solana NFT trade data.
app.get('/api/bitquery/test', async (req, res) => {
  const query = 'query { Solana { DEXTradeByTokens(limit: { count: 5 }, where: { Trade: { Currency: { Fungible: false } }, Transaction: { Result: { Success: true } } }) { Trade { Dex { ProtocolName ProtocolFamily } Currency { Symbol MintAddress } Amount Side { Currency { Symbol } Amount } } } } }';
  try {
    const payload = await bitqueryGraphql(query);
    res.json({ success: !payload.errors, provider: 'Bitquery V2', endpoint: BITQUERY_GRAPHQL_URL, authentication: 'OAuth client credentials accepted', data: payload.data || null, errors: payload.errors || null });
  } catch (error) {
    console.error('Bitquery test failed:', error.status || 'network', error.message);
    res.status(error.status || 502).json({ success: false, provider: 'Bitquery V2', error: error.message, details: error.details || undefined });
  }
});

app.get('/api/market/tensor-sales', (req, res) => {
  const minutes = Math.min(1440, Math.max(1, Number(req.query.minutes) || 15));
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.json({
    success: true,
    source: 'Tensor Marketplace + Tensor AMM confirmed on-chain transaction events',
    minutes,
    sales: tensorSalesObserver.getSales(minutes),
    status: tensorSalesObserver.getStatus()
  });
});

app.get('/api/arbitrage/paper', (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.json(arbitragePaperEngine.snapshot());
});

app.get('/api/market/directory', async (req, res) => {
  try {
    loadMagicEdenScannerState();
    const directory = await getAllMagicEdenCollections();
    magicEdenScanner.collections = directory.collections;
    magicEdenScanner.directoryPages = directory.pages;
    magicEdenScanner.directoryCollectionsAvailable = directory.collections.length;
    const q = String(req.query.q || '').trim().toLowerCase();
    const limit = Math.min(100, Math.max(10, Number(req.query.limit) || 50));
    const totalItems = directory.collections.filter(c =>
      !q || String(c.name || '').toLowerCase().includes(q) ||
        String(c.symbol || '').toLowerCase().includes(q)
    );
    const total = totalItems.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(pages, Math.max(1, Number(req.query.page) || 1));
    const items = totalItems.slice((page - 1) * limit, page * limit);
    res.set('Cache-Control', 'public, max-age=10');
    res.json({
      success: true, source: 'Magic Eden public collection directory',
      items, pagination: { page, limit, total, pages },
      scanProgress: {
        running: magicEdenScanner.running, scanned: magicEdenScanner.index,
        total: magicEdenScanner.directoryCollectionsAvailable,
        lastUpdatedAt: magicEdenScanner.lastUpdatedAt,
        lastCycleCompletedAt: magicEdenScanner.lastCycleCompletedAt
      }
    });
  } catch (error) {
    console.error('Magic Eden collection directory failed:', error.status || 'network', error.message);
    res.status(error.status || 502).json({ success: false, error: error.message });
  }
});

// Newest collections are ranked only by a source-provided creation timestamp or
// the first time this scanner observed them in Magic Eden's full directory.
// The latter is explicitly an observation time, not a claimed marketplace launch date.
app.get('/api/market/new-collections', async (req, res) => {
  try {
    loadMagicEdenScannerState();
    const directory = await getAllMagicEdenCollections();
    const q = String(req.query.q || '').trim().toLowerCase();
    const limit = Math.min(100, Math.max(10, Number(req.query.limit) || 50));
    const dated = directory.collections.map(collection => {
      const sourceCreatedAt = collection.sourceCreatedAt || null;
      const firstSeenAt = collection.firstSeenAt || magicEdenScanner.directoryFirstSeenAt.get(String(collection.symbol || '').toLowerCase()) || null;
      const sortAt = sourceCreatedAt || firstSeenAt;
      return { ...collection, sourceCreatedAt, firstSeenAt, sortAt,
        dateSource: sourceCreatedAt ? 'Magic Eden source timestamp' : (firstSeenAt ? 'First detected by scanner' : null) };
    }).filter(collection => collection.sortAt && (!q || String(collection.name || '').toLowerCase().includes(q) || String(collection.symbol || '').toLowerCase().includes(q)))
      .sort((a, b) => Date.parse(b.sortAt) - Date.parse(a.sortAt));
    const total = dated.length;
    const pages = Math.max(1, Math.ceil(total / limit));
    const page = Math.min(pages, Math.max(1, Number(req.query.page) || 1));
    const items = dated.slice((page - 1) * limit, page * limit).map(({ raw, ...item }) => item);
    const undatedCount = directory.collections.length - dated.length;
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ success:true, source:'Magic Eden public collection directory', items,
      pagination:{ page, limit, total, pages },
      diagnostics:{ directoryCollections:directory.collections.length, datedCollections:total, undatedCollections:undatedCount,
        note: total ? 'Sorted by source creation timestamp when supplied; otherwise by first time the scanner observed the collection in Magic Eden’s directory. First-detected time is not the exact listing time.' : 'No creation timestamps are supplied for the current directory baseline. Newly appearing collections will be recorded on the next directory refresh.' },
      lastDirectoryRefreshAt:directory.at });
  } catch (error) {
    console.error('Magic Eden newest collection directory failed:', error.status || 'network', error.message);
    res.status(error.status || 502).json({ success:false, error:error.message });
  }
});

app.get('/api/market/collections', async (req, res) => {
  const minutes = [10,15,60,1440].includes(Number(req.query.minutes)) ? Number(req.query.minutes) : 15;
  try {
    const salesData = await getGlobalNftSales(minutes), collectionsByKey = new Map();
    for (const g of salesData.groups) {
      const meta = g.collectionMeta || {}, address = meta.collectionAddress || g.collectionAddress || null;
      const marketSymbol = meta.collectionSymbol || null;
      if (!address && !marketSymbol) continue;
      // Prefer the on-chain collection address as the canonical identity. Use the
      // Magic Eden symbol only when no collection address is available.
      const key = address ? 'address:' + String(address).toLowerCase() : 'magiceden:' + String(marketSymbol).toLowerCase();
      const symbol = marketSymbol || meta.onChainSymbol || ('COLL-' + String(address).slice(0, 7));
      const name = meta.name || (marketSymbol ? marketSymbol.replace(/[_-]+/g, ' ') : (meta.onChainSymbol || null));
      if (!name) continue;
      const current = collectionsByKey.get(key) || { id:key, symbol, magicEdenSymbol:marketSymbol, name, image:meta.image || null,
        floorPrice:meta.floorPrice ?? null, listedCount:meta.listedCount ?? null, verified:Boolean(meta.verified),
        collectionAddress:address, salesCount:0, volumeSol:0, lastSale:null, marketplace:g.marketplace || 'Magic Eden', collectionResolved:true };
      current.salesCount += Number(g.salesCount || 0); current.volumeSol += Number(g.volumeSol || 0);
      if (!current.collectionAddress && address) current.collectionAddress = address;
      if (!current.magicEdenSymbol && marketSymbol) { current.magicEdenSymbol = marketSymbol; current.symbol = marketSymbol; }
      if ((!current.name || current.name.startsWith('COLL-')) && name) current.name = name;
      if (!current.image && meta.image) current.image = meta.image;
      if (meta.floorPrice !== null && meta.floorPrice !== undefined) current.floorPrice = meta.floorPrice;
      if (meta.listedCount !== null && meta.listedCount !== undefined) current.listedCount = meta.listedCount;
      if (g.lastSale && (!current.lastSale || new Date(g.lastSale) > new Date(current.lastSale))) current.lastSale = g.lastSale;
      collectionsByKey.set(key, current);
    }
    const collections = [...collectionsByKey.values()].sort((a,b) => b.salesCount-a.salesCount || b.volumeSol-a.volumeSol || a.name.localeCompare(b.name));
    const resolvedGroups = salesData.groups.filter(g => Boolean(g.collectionMeta?.collectionAddress || g.collectionAddress || g.collectionMeta?.collectionSymbol)).length;
    const magicEdenGroups = salesData.groups.filter(g => Boolean(g.collectionMeta?.collectionSymbol)).length;
    const unresolvedGroups = salesData.groups.filter(g => !(g.collectionMeta?.collectionAddress || g.collectionAddress || g.collectionMeta?.collectionSymbol))
      .slice(0,8).map(g => ({ nftSymbol:g.symbol, sampleMint:g.sampleMint, salesCount:g.salesCount }));
    const salesDiagnostics = { requestedWindowMinutes:minutes, source:'Magic Eden public API only', sampledCollections:salesData.sourceDiagnostics?.sampledCollections || 0, directoryPages:salesData.sourceDiagnostics?.directoryPages || 0, directoryCollectionsAvailable:salesData.sourceDiagnostics?.directoryCollectionsAvailable || 0, scanProgress:salesData.sourceDiagnostics?.scanProgress || null, missingTimestampSales:salesData.sourceDiagnostics?.missingTimestampSales || 0, sourceTimeRange:salesData.sourceDiagnostics?.timeRange || null, discoverySource:salesData.sourceDiagnostics?.discoverySource || null, sourceErrors:salesData.sourceDiagnostics?.errors || [], rawActivityRows:salesData.sourceDiagnostics?.rawActivityRows || 0, activityTypeCounts:salesData.sourceDiagnostics?.activityTypeCounts || {}, activityPagesFetched:salesData.sourceDiagnostics?.activityPagesFetched || 0, activityPagesTruncated:salesData.sourceDiagnostics?.activityPagesTruncated || 0, activitySamples:salesData.sourceDiagnostics?.activitySamples || [], recognizedSaleRows:salesData.sourceDiagnostics?.recognizedSaleRows || 0, onchainVerifiedSales:magicEdenProgramMonitor.promotedSales, decodedSales:salesData.sales.length,
      groupedSaleIdentities:salesData.groups.length, groupsResolvedToCollections:resolvedGroups, groupsResolvedToMagicEden:magicEdenGroups,
      groupsNotMatchedToCollections:Math.max(0,salesData.groups.length-resolvedGroups), unresolvedSamples:unresolvedGroups,
      note:salesData.sales.length===0?(salesData.sourceDiagnostics?.rawActivityRows ? 'Activity records were returned, but no timestamped sales in the last 24 hours were decoded. Check activityTypeCounts and missingTimestampSales.' : 'The all-collection background scan is still running; results fill in as each collection is checked.'):(salesData.sourceDiagnostics?.scanProgress?.percent < 100 ? 'Background scan in progress: '+salesData.sourceDiagnostics.scanProgress.scanned+' of '+salesData.sourceDiagnostics.scanProgress.total+' Magic Eden collections checked. The list grows as the scan continues.' : 'Magic Eden directory scan completed. This endpoint contains Magic Eden sales only; Tensor sales are available from the separate Tensor Sales endpoint.') };
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.json({ success:true, minutes, collections, activeCollections:collections.length, directoryCount:collections.length,
      directoryPages:1, directoryHasMore:false, sales:salesData.sales, salesDiagnostics, providerErrors:{},
      sources:{ sales:'Magic Eden collection activity + exact-signature M2/MMM on-chain matches', tensorSales:'Separate Tensor Marketplace + AMM live WebSocket observer via public Solana RPC', collectionMetadata:'Magic Eden public Solana API + optional QuickNode Metaplex DAS' },
      limitations:[
        'Collection cards are grouped by Magic Eden collection symbol or on-chain collection address, never by an individual NFT name.',
        'Magic Eden public read endpoints are rate-limited; collection metadata is cached.',
        'Unresolved assets remain in recent sales and diagnostics but are not shown as collections.',
        'Magic Eden collection activity is limited to the rotating directory scan and 100 activity rows per collection request.',
         'M2/MMM on-chain supplement currently samples up to 5 recent signatures per program every 2 minutes and processes that batch in the same cycle; it is not a complete global chain index.',
      ] });
  } catch (error) {
    console.error('NFT marketplace feed failed:', error.status || 'network', error.message);
    res.status(error.status || 502).json({ success:false, source:'NFT marketplace feed', error:error.message, details:error.details || undefined });
  }
});

app.get('/api/market/arbitrage', (req, res) => {
  ensureArbitrageScanner();
  const freshCutoff=Date.now()-5*60*1000;
  for (const [mint,item] of arbitrageScanner.opportunities) if (!item.checkedAt || new Date(item.checkedAt).getTime()<freshCutoff) arbitrageScanner.opportunities.delete(mint);
  const opportunities=[...arbitrageScanner.opportunities.values()]
    .sort((a,b)=>b.grossSpread-a.grossSpread).slice(0,100);
  res.json({success:true,source:'Magic Eden public Solana API',mode:'read-only',
    opportunities,stats:{queued:arbitrageScanner.queue.size,checked:arbitrageScanner.checked,
      scanned:arbitrageScanner.scanned,errors:arbitrageScanner.errors,dropped:arbitrageScanner.dropped,
      running:arbitrageScanner.running,lastScanAt:arbitrageScanner.lastScanAt,lastError:arbitrageScanner.lastError},
    note:'Only current Magic Eden token listings are compared with token-specific received offers. Expired or explicitly inactive offers are excluded. Gross spread is before marketplace fees, royalties and transaction costs. Scanner discovers listing activity while the existing all-collection activity scan rotates through Magic Eden collections; coverage is limited to Magic Eden.'});
});
app.get('/api/market/collection/:symbol/traits', async (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(symbol)) {
    return res.status(400).json({ success:false, error:'Invalid Magic Eden collection symbol' });
  }
  const key = symbol.toLowerCase(), cached = traitAttributesCache.get(key);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000) return res.json(cached.data);
  try {
    const data = await magicEdenGet('/collections/' + encodeURIComponent(symbol) + '/attributes');
    const sample = Array.isArray(data) ? data[0] : (data && typeof data === 'object' ? Object.values(data)[0] : null);
    console.info('Magic Eden trait response shape:', JSON.stringify({
      symbol,
      topLevelType: Array.isArray(data) ? 'array' : typeof data,
      topLevelKeys: data && !Array.isArray(data) && typeof data === 'object' ? Object.keys(data).slice(0, 30) : [],
      arrayLength: Array.isArray(data) ? data.length : null,
      firstItemType: sample === null || sample === undefined ? null : Array.isArray(sample) ? 'array' : typeof sample,
      firstItemKeys: sample && typeof sample === 'object' && !Array.isArray(sample) ? Object.keys(sample).slice(0, 30) : []
    }));
    const result = { success:true, symbol, source:'Magic Eden public Solana API', attributes:data };
    traitAttributesCache.set(key, { at:Date.now(), data:result });
    res.set('Cache-Control','public, max-age=300');
    res.json(result);
  } catch (error) {
    console.error('Magic Eden collection traits failed:', error.status || 'network', error.message);
    res.status(error.status || 502).json({ success:false, source:'Magic Eden public Solana API', error:error.message });
  }
});

app.get('/api/market/collection/:symbol/trait-listings', async (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(symbol)) {
    return res.status(400).json({ success:false, error:'Invalid Magic Eden collection symbol' });
  }
  let groups;
  try { groups = JSON.parse(String(req.query.attributes || '')); }
  catch { return res.status(400).json({ success:false, error:'Trait filters must be valid JSON' }); }
  if (!Array.isArray(groups) || !groups.length || groups.length > 12) {
    return res.status(400).json({ success:false, error:'Select between 1 and 12 trait types' });
  }
  const normalized = [];
  for (const group of groups) {
    if (!Array.isArray(group) || !group.length || group.length > 30) {
      return res.status(400).json({ success:false, error:'Each trait type must contain 1 to 30 selected values' });
    }
    const values = [];
    let traitType = null;
    for (const entry of group) {
      const type = typeof entry?.traitType === 'string' ? entry.traitType.trim() : '';
      const value = typeof entry?.value === 'string' ? entry.value.trim() : String(entry?.value ?? '').trim();
      if (!type || !value || type.length > 120 || value.length > 200 || (traitType && traitType !== type)) {
        return res.status(400).json({ success:false, error:'Invalid trait type or value' });
      }
      traitType = type;
      values.push({ traitType:type, value });
    }
    normalized.push(values);
  }
  const key = symbol.toLowerCase() + ':' + JSON.stringify(normalized);
  const cached = traitListingsCache.get(key);
  if (cached && Date.now() - cached.at < 15000) return res.json(cached.data);
  try {
    const data = await magicEdenGet('/collections/' + encodeURIComponent(symbol) + '/listings', {
      offset:0, limit:100, sort:'listPrice', sort_direction:'asc',
      listingAggMode:true, attributes:JSON.stringify(normalized)
    });
    const items = findListingRows(data);
    const result = {
      success:true, symbol, source:'Magic Eden public Solana API',
      count:items.length, limit:100, hasMore:items.length >= 100, items,
      note:'Matches are active Magic Eden listings only, not every NFT owned or every unlisted NFT in the collection. At most the first 100 matching listings are shown.'
    };
    traitListingsCache.set(key, { at:Date.now(), data:result });
    res.json(result);
  } catch (error) {
    console.error('Magic Eden trait-filtered listings failed:', error.status || 'network', error.message);
    res.status(error.status || 502).json({ success:false, source:'Magic Eden public Solana API', error:error.message });
  }
});

app.get('/api/market/collection/:symbol/trait-assets', async (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(symbol)) {
    return res.status(400).json({ success:false, error:'Invalid Magic Eden collection symbol' });
  }
  let groups;
  try { groups = JSON.parse(String(req.query.attributes || '')); }
  catch { return res.status(400).json({ success:false, error:'Trait filters must be valid JSON' }); }
  if (!Array.isArray(groups) || !groups.length || groups.length > 12) {
    return res.status(400).json({ success:false, error:'Select between 1 and 12 trait types' });
  }
  const normalized = [];
  for (const group of groups) {
    if (!Array.isArray(group) || !group.length || group.length > 30) {
      return res.status(400).json({ success:false, error:'Each trait type must contain 1 to 30 selected values' });
    }
    const values = [];
    let traitType = null;
    for (const entry of group) {
      const type = typeof entry?.traitType === 'string' ? entry.traitType.trim() : '';
      const value = String(entry?.value ?? '').trim();
      if (!type || !value || type.length > 120 || value.length > 200 || (traitType && traitType !== type)) {
        return res.status(400).json({ success:false, error:'Invalid trait type or value' });
      }
      traitType = type;
      values.push({ traitType:type, value });
    }
    normalized.push(values);
  }
  const requestedLimit = Number(req.query.limit) || 500;
  const limit = Math.min(1000, Math.max(1, Math.floor(requestedLimit)));
  const page = Math.min(100000, Math.max(1, Math.floor(Number(req.query.page) || 1)));
  try {
    const resolved = await resolveDasCollectionAddress(symbol);
    const collectionAddress = resolved?.address;
    if (!collectionAddress || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(collectionAddress)) {
      return res.status(422).json({
        success:false,
        error:'Could not safely resolve this collection’s on-chain address from Magic Eden token samples and QuickNode DAS. No full inventory scan was run.',
        symbol, resolver:'Magic Eden listings/activities → token metadata → QuickNode DAS grouping'
      });
    }
    const params = {
      groupKey:'collection', groupValue:collectionAddress, limit, page,
      options:{ showCollectionMetadata:true, showUnverifiedCollections:false }
    };
    const payload = await quicknodeRpc('getAssetsByGroup', params);
    const rows = Array.isArray(payload?.items) ? payload.items : [];
    const items = [];
    for (const entry of rows) {
      const asset = entry?.asset && typeof entry.asset === 'object' ? entry.asset : entry;
      if (!asset?.id || asset.burnt === true) continue;
      const grouping = (asset.grouping || []).find(x => x.group_key === 'collection');
      if (!grouping || grouping.group_value !== collectionAddress) continue;
      const metadata = asset.content?.metadata || {};
      const attributes = Array.isArray(metadata.attributes) ? metadata.attributes : [];
      const matches = normalized.every(group => group.some(selected =>
        attributes.some(attribute =>
          String(attribute?.trait_type ?? attribute?.traitType ?? '').trim() === selected.traitType &&
          String(attribute?.value ?? '').trim() === selected.value
        )
      ));
      if (!matches) continue;
      const file = (asset.content?.files || []).find(x => x.mime?.startsWith('image/')) || (asset.content?.files || [])[0];
      items.push({
        mint:asset.id, id:asset.id, name:metadata.name || 'Unnamed NFT',
        image:file?.uri || asset.content?.links?.image || null,
        attributes, interface:asset.interface || null,
        compressed:Boolean(asset.compression?.compressed),
        collectionAddress, source:'QuickNode Metaplex DAS'
      });
    }
    const hasMore = rows.length === limit;
    res.set('Cache-Control','private, max-age=10');
    res.json({
      success:true, symbol, collectionAddress, resolver:resolved.source,
      source:'QuickNode Metaplex DAS', page, scanned:rows.length,
      matched:items.length, limit, hasMore, nextPage:hasMore ? page + 1 : null, items,
      note:'This is indexed on-chain collection inventory, not just marketplace listings. Listed status is not inferred from Magic Eden listing results. Burnt assets are excluded. Continue with the next page to scan the remaining indexed assets.'
    });
  } catch (error) {
    console.error('QuickNode full-collection trait scan failed:', symbol, error.status || 'network', error.message);
    res.status(error.status || 502).json({
      success:false, source:'QuickNode Metaplex DAS',
      error:error.message || 'Full collection asset scan failed'
    });
  }
});

app.get('/api/market/collection/:symbol/activities', async (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol || symbol.length > 120) return res.status(400).json({ success:false, error:'Invalid Magic Eden collection symbol' });
  const key = symbol.toLowerCase(), cached = activitiesCache.get(key);
  if (cached && Date.now() - cached.at < 15000) return res.json(cached.data);
  try {
    const data = await magicEdenGet('/collections/' + encodeURIComponent(symbol) + '/activities', { offset:0, limit:100 });
    const activityRows = findListingRows(data);
    const items = activityRows.filter(item => {
      const type = String(item.type || item.activityType || '').toLowerCase();
      if (['buynow','acceptbid','buy','sale','auctionbuy'].includes(type)) return true;
      return !type && Boolean(item.buyer && item.seller && (item.price !== undefined || item.amount !== undefined));
    });
    const result = { success:true, symbol, source:'Magic Eden public Solana API', count:items.length, items, data };
    activitiesCache.set(key, { at:Date.now(), data:result }); res.json(result);
  } catch (error) {
    console.error('Magic Eden collection activities failed:', error.status || 'network', error.message);
    res.status(error.status || 502).json({ success:false, source:'Magic Eden public Solana API', error:error.message, details:error.details || undefined });
  }
});
app.get('/api/market/collection/:symbol/listings', async (req, res) => {
  const symbol = String(req.params.symbol || '').trim();
  if (!symbol || symbol.length > 120) return res.status(400).json({ success:false, error:'Invalid Magic Eden collection symbol' });
  const key = symbol.toLowerCase(), cached = listingsCache.get(key);
  if (cached && Date.now() - cached.at < 15000) return res.json(cached.data);
  try {
    const data = await magicEdenGet('/collections/' + encodeURIComponent(symbol) + '/listings', { offset:0, limit:40, sort:'listPrice', sort_direction:'asc', listingAggMode:true });
    const items = findListingRows(data), result = { success:true, symbol, source:'Magic Eden public Solana API', count:items.length, items, data };
    listingsCache.set(key, { at:Date.now(), data:result }); res.json(result);
  } catch (error) {
    console.error('Magic Eden listings failed:', error.status || 'network', error.message);
    res.status(error.status || 502).json({ success:false, source:'Magic Eden public Solana API', error:error.message, details:error.details || undefined });
  }
});
app.get('/api/launches/recent', (req, res) => {
  const data = getRecentSolanaMintsFree();
  res.json({ success: true, ...data, scanError: launchScanError });
});
app.post('/api/launches/recent/scan', (req, res) => {
  if (!QUICKNODE_RPC_URL) {
    return res.status(503).json({ success:false, error:'QuickNode DAS is not configured.' });
  }
  const data = startRecentSolanaMintsManualScan();
  res.json({ success:true, ...data, scanError:launchScanError });
});

// Read-only wallet SOL balance. Keeps the RPC URL and any provider credentials server-side.
app.get('/api/wallet/balance', async (req, res) => {
  const address = String(req.query.address || '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
    return res.status(400).json({ success:false, error:'Invalid Solana wallet address' });
  }
  try {
    const rpcUrl = QUICKNODE_RPC_URL || 'https://api.mainnet-beta.solana.com';
    const response = await fetch(rpcUrl, {
      method:'POST',
      headers:{ 'content-type':'application/json', 'accept':'application/json' },
      body:JSON.stringify({ jsonrpc:'2.0', id:1, method:'getBalance', params:[address,{ commitment:'confirmed' }] }),
      signal:AbortSignal.timeout(12000)
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.error || !Number.isFinite(payload.result?.value)) {
      const error = new Error(payload.error?.message || 'Solana RPC balance request failed');
      error.status = response.status || 502;
      throw error;
    }
    res.set('Cache-Control','private, max-age=5');
    res.json({ success:true, address, lamports:payload.result.value, sol:payload.result.value / 1e9, source:QUICKNODE_RPC_URL ? 'configured RPC' : 'Solana public RPC' });
  } catch (error) {
    console.error('Wallet balance RPC failed:', error.status || 'network', error.message);
    res.status(error.status || 502).json({ success:false, error:'Wallet balance temporarily unavailable' });
  }
});



// Read-only marketplace-only wallet activity. Generic transfers and ordinary wallet
// transactions are intentionally excluded. Cached briefly to avoid repeated RPC scans.
const walletMarketplaceActivityCache = new Map();
const walletNftEnrichmentCache = new Map();

// Enrich a detected wallet trade from Magic Eden's token metadata and exact
// mint activity. Price is accepted only when the activity row matches this tx.
async function enrichWalletMarketplaceTrade(activity) {
  const mint = String(activity.mint || '');
  if (!mint) return activity;
  const cached = walletNftEnrichmentCache.get(mint);
  let token = cached && Date.now() - cached.at < 10 * 60 * 1000 ? cached.token : null;
  if (!token) {
    try {
      const payload = await magicEdenGet('/tokens/' + encodeURIComponent(mint), {}, { priority: 2 });
      token = payload?.token || payload?.nft || payload?.item || payload || {};
      walletNftEnrichmentCache.set(mint, { at:Date.now(), token });
      while (walletNftEnrichmentCache.size > 500) walletNftEnrichmentCache.delete(walletNftEnrichmentCache.keys().next().value);
    } catch (error) {
      console.warn('Wallet NFT metadata lookup unavailable:', mint, error.message);
      token = {};
    }
  }
  const name = pickText(token.name, token.title, token.metadata?.name, token.json?.name,
    token.content?.metadata?.name, token.offchainMetadata?.name);
  let enriched = { ...activity, name:name || 'Solana NFT' };
  if (activity.marketplace === 'Magic Eden') {
    try {
      const payload = await magicEdenGet('/tokens/' + encodeURIComponent(mint) + '/activities',
        { offset:0, limit:100 }, { priority:2 });
      const rows = findListingRows(payload);
      const signature = String(activity.signature || '');
      const exact = rows.find(row => {
        const rowMint = pickText(row.tokenMint, row.token_mint, row.mint, row.mintAddress,
          row.token?.mint, row.token?.id, row.nft?.mint, row.nft?.id);
        const rowSignature = pickText(row.signature, row.txSignature, row.tx_signature,
          row.transaction_id, row.transactionId, row.txid, row.transaction?.signature);
        return rowSignature === signature && (!rowMint || rowMint === mint);
      });
      if (exact) {
        const price = marketPriceSol(exact, 'listing');
        const currency = pickText(exact.currency, exact.paymentSymbol, exact.priceCurrency,
          exact.tokenSymbol, exact.paymentToken?.symbol) || 'SOL';
        if (price !== null) enriched.price = price;
        enriched.priceCurrency = currency;
        enriched.name = pickText(exact.token?.name, exact.token?.title, exact.nft?.name,
          exact.nft?.title, exact.name, exact.tokenName, enriched.name) || 'Solana NFT';
      }
    } catch (error) {
      console.warn('Wallet NFT sale price lookup unavailable:', mint, error.message);
    }
  }
  return enriched;
}
const TENSOR_MARKETPLACE_PROGRAMS = new Set([
  'TCMPhJdwDryooaGtiocG1u3xcYbRpiJzb283XfCZsDp',
  'TAMM6ub33ij1mbetoMyVBLeKY5iP41i4UPUJQGkhfsg'
]);

const walletMarketplaceActivityPending = new Map();
const walletMarketplaceActivityErrors = new Map();

async function refreshWalletMarketplaceActivity(address) {
  const signatures = await solanaPublicRpc('getSignaturesForAddress', [
    address, { limit:3, commitment:'confirmed' }
  ]);
  const signatureRows = Array.isArray(signatures) ? signatures : [];
  const checked = await Promise.all(signatureRows.map(async item => {
    try {
      const tx = await solanaPublicRpc('getTransaction', [
        item.signature,
        { encoding:'jsonParsed', commitment:'confirmed', maxSupportedTransactionVersion:0 }
      ]);
      if (!tx || tx.meta?.err) return null;
      const message = tx.transaction?.message || {};
      const keys = (message.accountKeys || []).map(key =>
        typeof key === 'string' ? key : (key.pubkey || key.toString())
      );
      const instructions = [
        ...(message.instructions || []),
        ...((tx.meta?.innerInstructions || []).flatMap(group => group.instructions || []))
      ];
      const invoked = new Set(instructions.map(ix =>
        ix.programId || keys[ix.programIdIndex] || ''
      ));
      const activities = [];
      const addActivity = (marketplace, mint, direction) => {
        if (!mint || !['bought','sold'].includes(direction)) return;
        const marketplaceUrl = marketplace === 'Tensor'
          ? 'https://www.tensor.trade/item/' + encodeURIComponent(mint)
          : 'https://magiceden.io/item-details/' + encodeURIComponent(mint);
        activities.push({
          signature:item.signature, blockTime:tx.blockTime || item.blockTime || null,
          status:'Confirmed', marketplace, mint, direction,
          activity:marketplace + ' NFT ' + direction,
          marketplaceUrl
        });
      };

      for (const [label, programId] of Object.entries(MAGIC_EDEN_PROGRAMS)) {
        if (!invoked.has(programId)) continue;
        const inspected = inspectProgramTransaction(tx, programId, item.signature);
        if (!['sale_candidate_unverified','purchase_transfer_candidate_unverified'].includes(inspected.classification) ||
            !inspected.paymentEvidence) continue;
        for (const transfer of (inspected.nftTransfers || [])) {
          if (transfer.to === address) addActivity('Magic Eden', transfer.mint, 'bought');
          if (transfer.from === address) addActivity('Magic Eden', transfer.mint, 'sold');
        }
      }

      if ([...invoked].some(programId => TENSOR_MARKETPLACE_PROGRAMS.has(programId))) {
        const before = new Map(), after = new Map();
        for (const balance of (tx.meta?.preTokenBalances || [])) {
          if (Number(balance.uiTokenAmount?.decimals) !== 0 || !balance.mint || !balance.owner) continue;
          before.set(balance.mint + '|' + balance.owner, Number(balance.uiTokenAmount?.amount || 0));
        }
        for (const balance of (tx.meta?.postTokenBalances || [])) {
          if (Number(balance.uiTokenAmount?.decimals) !== 0 || !balance.mint || !balance.owner) continue;
          after.set(balance.mint + '|' + balance.owner, Number(balance.uiTokenAmount?.amount || 0));
        }
        const mints = new Set([...before.keys(), ...after.keys()].map(key => key.split('|')[0]));
        const preLamports = tx.meta?.preBalances || [], postLamports = tx.meta?.postBalances || [];
        const walletIndex = keys.indexOf(address);
        const solMoved = walletIndex >= 0 &&
          Math.abs(Number(postLamports[walletIndex] || 0) - Number(preLamports[walletIndex] || 0)) >
            Number(tx.meta?.fee || 0) + 1000;
        const tokenPaymentMoved = (tx.meta?.preTokenBalances || []).some(balance =>
          Number(balance.uiTokenAmount?.decimals) > 0 && balance.owner === address &&
          (tx.meta?.postTokenBalances || []).some(next =>
            next.mint === balance.mint && next.owner === address &&
            next.uiTokenAmount?.amount !== balance.uiTokenAmount?.amount
          )
        );
        if (solMoved || tokenPaymentMoved) {
          for (const mint of mints) {
            const beforeWallet = before.get(mint + '|' + address) || 0;
            const afterWallet = after.get(mint + '|' + address) || 0;
            if (beforeWallet === afterWallet) continue;
            addActivity('Tensor', mint, afterWallet > beforeWallet ? 'bought' : 'sold');
          }
        }
      }
      return activities;
    } catch (error) {
      console.warn('Wallet marketplace transaction lookup unavailable:', item.signature, error.message);
      return null;
    }
  }));
  const detectedActivities = checked.flat().filter(Boolean)
    .sort((a,b) => Number(b.blockTime || 0) - Number(a.blockTime || 0));
  const activities = await Promise.all(detectedActivities.map(enrichWalletMarketplaceTrade));
  return {
    success:true, address, source:'Magic Eden M2/MMM + Tensor marketplace transaction decoding',
    scannedSignatures:signatureRows.length, activities,
    note:'Only detected marketplace NFT trades are shown. Generic transfers and non-marketplace wallet transactions are excluded; some escrow, bundled, compressed and program-mediated trades may not be decoded.'
  };
}

app.get('/api/wallet/activity', async (req, res) => {
  const address = String(req.query.address || '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
    return res.status(400).json({ success:false, error:'Invalid Solana wallet address' });
  }
  const cached = walletMarketplaceActivityCache.get(address);
  if (cached && Date.now() - cached.at < 30000 && req.query.refresh !== '1') {
    res.set('Cache-Control','no-store');
    return res.json({ ...cached.data, cached:true, refreshing:false });
  }
  if (!walletMarketplaceActivityPending.has(address)) {
    walletMarketplaceActivityErrors.delete(address);
    const pending = refreshWalletMarketplaceActivity(address)
      .then(data => {
        walletMarketplaceActivityCache.set(address, { at:Date.now(), data });
        walletMarketplaceActivityErrors.delete(address);
      })
      .catch(error => {
        walletMarketplaceActivityErrors.set(address, error.message || 'RPC lookup failed');
        console.error('Wallet marketplace activity lookup failed:', error.status || 'network', error.message);
      })
      .finally(() => walletMarketplaceActivityPending.delete(address));
    walletMarketplaceActivityPending.set(address, pending);
  }
  const refreshing = walletMarketplaceActivityPending.has(address);
  const current = cached?.data || {
    success:true, address, source:'Magic Eden M2/MMM + Tensor marketplace transaction decoding',
    scannedSignatures:0, activities:[]
  };
  res.set('Cache-Control','no-store');
  return res.json({
    ...current, cached:Boolean(cached), stale:Boolean(cached), refreshing,
    refreshError:walletMarketplaceActivityErrors.get(address) || null
  });
});

// Read-only current outbid status for the three tracked wallets.
// It compares each active wallet offer with the highest current offer on that NFT.
const walletOutbidCache = new Map();
const walletOutbidPending = new Map();
const walletOutbidErrors = new Map();

async function refreshWalletOutbids(address) {
  const madePayload = await magicEdenGet('/wallets/' + encodeURIComponent(address) + '/offers_made',
    { offset:0, limit:100, sort:'updatedAt', sort_direction:'desc' }, { priority:3 });
  const made = rowsFromMagicEden(madePayload);
  const active = made.filter(row => {
    const state = String(row.status || row.state || row.orderStatus || '').toLowerCase();
    if (state && !['active','open','valid','live','listed'].includes(state)) return false;
    const expiry = timestampMillis(row.expiry ?? row.expiresAt ?? row.expires_at ??
      row.expiration ?? row.expirationTime ?? row.endTime ?? row.end_time);
    return expiry === null || expiry <= 0 || expiry > Date.now();
  });
  const perMint = new Map();
  let unmatchedCollectionOffers = 0;
  for (const offer of active) {
    const mint = pickText(offer.tokenMint, offer.token_mint, offer.mint, offer.mintAddress,
      offer.token?.mint, offer.token?.id, offer.nft?.mint, offer.nft?.id);
    const ownBid = marketPriceSol(offer, 'offer');
    if (!mint || ownBid === null) { unmatchedCollectionOffers++; continue; }
    const prior = perMint.get(mint);
    if (!prior || ownBid > prior.yourBid) perMint.set(mint, { offer, mint, yourBid:ownBid });
  }
  // Keep the read-only refresh bounded so three tracked wallets cannot occupy
  // the shared Magic Eden request scheduler for minutes at a time.
  const selectedBids = [...perMint.values()].slice(0,8);
  const checks = await Promise.all(selectedBids.map(async own => {
    try {
      const payload = await magicEdenGet('/tokens/' + encodeURIComponent(own.mint) + '/offers_received',
        { offset:0, limit:100, sort:'bidAmount', sort_direction:'desc' }, { priority:4 });
      const offers = rowsFromMagicEden(payload).filter(row => offerIsEligible(row, own.mint));
      const competitors = offers.map(row => ({
        price:marketPriceSol(row,'offer'),
        bidder:pickText(row.buyer, row.buyerAddress, row.bidder, row.bidderAddress, row.maker)
      })).filter(x => x.price !== null && x.bidder !== address)
        .sort((a,b) => b.price-a.price);
      const best = competitors[0];
      if (!best || best.price <= own.yourBid) return null;
      const token = own.offer.token || own.offer.nft || {};
      return {
        marketplace:'Magic Eden', mint:own.mint,
        name:pickText(token.name, token.title, own.offer.name, own.offer.title) || 'Solana NFT',
        collectionName:pickText(own.offer.collectionName, own.offer.collection_name,
          own.offer.collection?.name, own.offer.collectionSymbol, own.offer.collection_symbol),
        yourBid:own.yourBid, highestBid:best.price, difference:best.price-own.yourBid,
        outbidder:best.bidder, updatedAt:timestampMillis(own.offer.updatedAt ?? own.offer.updated_at ??
          own.offer.createdAt ?? own.offer.created_at),
        marketplaceUrl:'https://magiceden.io/item-details/'+encodeURIComponent(own.mint)
      };
    } catch (error) {
      console.warn('Wallet outbid lookup failed for NFT:', own.mint, error.message);
      return null;
    }
  }));
  const outbids = checks.filter(Boolean).sort((a,b)=>Number(b.updatedAt||0)-Number(a.updatedAt||0));
  return {
    success:true, address, source:'Magic Eden wallet offers_made + token offers_received',
    checkedBids:selectedBids.length, totalIndividualBids:perMint.size,
    unmatchedCollectionOffers, outbids,
    note:'Current outbid status only. Up to 8 most recently updated individual NFT bids are checked per wallet on each refresh; collection-level bids are not matched.'
  };
}

app.get('/api/wallet/outbids', async (req, res) => {
  const address = String(req.query.address || '').trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
    return res.status(400).json({ success:false, error:'Invalid Solana wallet address' });
  }
  const cached = walletOutbidCache.get(address);
  if (cached && Date.now() - cached.at < 60000 && req.query.refresh !== '1') {
    res.set('Cache-Control','no-store');
    return res.json({ ...cached.data, cached:true, refreshing:false });
  }
  if (!walletOutbidPending.has(address)) {
    walletOutbidErrors.delete(address);
    const pending = refreshWalletOutbids(address)
      .then(data => {
        walletOutbidCache.set(address, { at:Date.now(), data });
        walletOutbidErrors.delete(address);
      })
      .catch(error => {
        walletOutbidErrors.set(address, error.message || 'Magic Eden lookup failed');
        console.error('Wallet outbid lookup failed:', error.status || 'network', error.message);
      })
      .finally(() => walletOutbidPending.delete(address));
    walletOutbidPending.set(address, pending);
  }
  const refreshing = walletOutbidPending.has(address);
  const current = cached?.data || {
    success:true, address, source:'Magic Eden wallet offers_made + token offers_received',
    checkedBids:0, totalIndividualBids:0, unmatchedCollectionOffers:0, outbids:[]
  };
  res.set('Cache-Control','no-store');
  return res.json({
    ...current, cached:Boolean(cached), stale:Boolean(cached), refreshing,
    refreshError:walletOutbidErrors.get(address) || null
  });
});

app.get('/api/config', (req, res) => {
  res.json({
    provider: 'Magic Eden public API + Solana public RPC',
    configured: Boolean(QUICKNODE_RPC_URL),
    mode: 'read-only',
    heliusRequired: false
  });
});

app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', provider: 'Magic Eden + Solana public RPC', configured: true });
});

app.get('/', (req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Solana NFT Live Feed</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#080b14;color:#e8efff;font:15px system-ui,sans-serif}
main{max-width:1100px;margin:36px auto;padding:0 18px}.top{border:1px solid #202b43;background:#101729;border-radius:16px;padding:22px}
h1{margin:0 0 8px;color:#72e5ff;font-size:25px}.muted{color:#94a3bd}.actions{display:flex;gap:10px;flex-wrap:wrap;margin:20px 0}
button{background:#13243a;border:1px solid #23617b;color:#8beaff;padding:11px 15px;border-radius:9px;font-weight:650}
button:active{transform:scale(.98)}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#0c1220;border:1px solid #202b43;padding:16px;border-radius:12px;min-height:180px;color:#c6d7f4}
.status{margin-top:12px;color:#a5f3c5}.warning{color:#ffd18b}
</style></head><body><main>
<section class="top"><h1>Solana NFT Live Feed</h1>
<div class="muted">Read-only Magic Eden public data via API.SH · No wallet connection · No Helius dependency</div>
<div id="status" class="status">Checking API.SH configuration…</div></section>
<div class="actions">
<input id="symbolInput" value="okay_bears" placeholder="Collection symbol (e.g. okay_bears)" style="min-width:250px;background:#0c1220;border:1px solid #23617b;color:#e8efff;padding:11px;border-radius:9px"><button onclick="loadSales()">Recent sales</button>
<button onclick="loadData('/api/bitquery/test','Bitquery V2 test')">Test Bitquery V2</button>
<button onclick="loadData('/api/collections?limit=20','Collections')">Collections</button>
<button onclick="loadData('/api/listings?symbol=okay_bears&limit=20','Example listings (Okay Bears)')">Example listings</button>
</div>
<div class="muted">API response (raw JSON — no synthetic/demo records)</div><pre id="output">Choose an endpoint above to request live data.</pre>
<script>
const statusEl=document.getElementById('status');
fetch('/api/config').then(r=>r.json()).then(x=>{
 statusEl.textContent=x.configured?'API.SH key detected. Ready to request live marketplace data.':'API_SH_KEY is missing from Railway Variables.';
 if(!x.configured)statusEl.className='warning';
}).catch(()=>{statusEl.textContent='Could not read service configuration';statusEl.className='warning'});
function loadSales(){const symbol=document.getElementById('symbolInput').value.trim();if(!symbol){statusEl.textContent='Enter a collection symbol first.';return;}loadData('/api/activities?symbol='+encodeURIComponent(symbol)+'&type=buyNow&limit=100','Recent sales · '+symbol);}
async function loadData(path,label){
 const out=document.getElementById('output');out.textContent='Loading '+label+'…';
 try{const r=await fetch(path);const data=await r.json();out.textContent=JSON.stringify(data,null,2);
 if(!r.ok)statusEl.textContent='API.SH request failed: '+(data.error||r.status);
 else statusEl.textContent=label+' loaded from API.SH. Check credits_used in response.';
 }catch(e){out.textContent=e.message;statusEl.textContent='Request failed';}
}
</script></main></body></html>`);
});


const PROGRAM_MONITOR_STATE_FILE = process.env.PROGRAM_MONITOR_STATE_FILE || (SALES_STATE_FILE + '.program-monitor.json');
// Keep the read-only M2/MMM observer close to the chain tip and drain its
// signature queue continuously. The former 5 transactions / 120 seconds / program
// could not keep up with marketplace activity and let the backlog age indefinitely.
const PROGRAM_SCAN_INTERVAL_MS = 5000;
const PROGRAM_SIGNATURE_PAGE_SIZE = 20;
const PROGRAM_TXS_PER_PROGRAM_PER_CYCLE = 40;
const magicEdenProgramMonitor = {
  enabled: Boolean(QUICKNODE_RPC_URL || ALCHEMY_SOLANA_RPC_URL), running: false, lastScanAt: null, lastError: null,
  scannedSignatures: 0, fetchedTransactions: 0, failedTransactions: 0, droppedQueueItems: 0,
  requeuedTransactions: 0, promotedSales: 0, enrichmentErrors: 0, pagesFetched: 0,
  stateLoaded: false, stateSaveErrors: 0,
  programs: Object.fromEntries(Object.keys(MAGIC_EDEN_PROGRAMS).map(label => [label, createProgramCursorState()])),
  recent: []
};

function loadMagicEdenProgramMonitorState() {
  if (magicEdenProgramMonitor.stateLoaded) return;
  magicEdenProgramMonitor.stateLoaded = true;
  try {
    const saved = JSON.parse(fs.readFileSync(PROGRAM_MONITOR_STATE_FILE, 'utf8'));
    for (const label of Object.keys(MAGIC_EDEN_PROGRAMS)) {
      const prior = saved.programs?.[label];
      if (!prior || typeof prior !== 'object') continue;
      const current = magicEdenProgramMonitor.programs[label];
      current.cursor = typeof prior.cursor === 'string' ? prior.cursor : null;
      current.bootstrapped = Boolean(prior.bootstrapped);
      current.pageBefore = typeof prior.pageBefore === 'string' ? prior.pageBefore : null;
      current.pageNewest = typeof prior.pageNewest === 'string' ? prior.pageNewest : null;
      current.scanComplete = Boolean(prior.scanComplete);
      current.queue = Array.isArray(prior.queue) ? prior.queue.filter(item =>
        item && typeof item.signature === 'string' && item.signature.length > 20
      ) : [];
      current.processed = Number(prior.processed) || 0;
    }
    magicEdenProgramMonitor.recent = Array.isArray(saved.recent) ? saved.recent.slice(0, 100) : [];
    magicEdenProgramMonitor.lastScanAt = saved.lastScanAt || null;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      magicEdenProgramMonitor.lastError = 'Program monitor state restore: ' + error.message;
      console.warn('Could not restore Magic Eden program monitor state:', error.message);
    }
  }
}

function saveMagicEdenProgramMonitorState() {
  try {
    const state = {
      savedAt: new Date().toISOString(),
      lastScanAt: magicEdenProgramMonitor.lastScanAt,
      programs: magicEdenProgramMonitor.programs,
      recent: magicEdenProgramMonitor.recent.slice(0, 100)
    };
    const temp = PROGRAM_MONITOR_STATE_FILE + '.tmp';
    fs.mkdirSync(path.dirname(PROGRAM_MONITOR_STATE_FILE), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(state));
    fs.renameSync(temp, PROGRAM_MONITOR_STATE_FILE);
  } catch (error) {
    magicEdenProgramMonitor.stateSaveErrors++;
    magicEdenProgramMonitor.lastError = 'Program monitor state save: ' + error.message;
    console.warn('Could not persist Magic Eden program monitor state:', error.message);
  }
}

function waitForProgramScan(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function magicEdenProgramRpc(method, params, programLabel) {
  // Both providers actively process work in parallel: M2 is assigned to
  // QuickNode and MMM to Alchemy. If the assigned provider has a retryable
  // failure, the other configured provider takes over that request.
  const preferredProvider = programLabel === 'MMM' ? 'alchemy' : 'quicknode';
  const providers = preferredProvider === 'quicknode'
    ? [
        { name: 'QuickNode', configured: Boolean(QUICKNODE_RPC_URL), request: quicknodeRpc },
        { name: 'Alchemy', configured: Boolean(ALCHEMY_SOLANA_RPC_URL), request: (rpcMethod, rpcParams) => alchemyClient.request(rpcMethod, rpcParams) }
      ]
    : [
        { name: 'Alchemy', configured: Boolean(ALCHEMY_SOLANA_RPC_URL), request: (rpcMethod, rpcParams) => alchemyClient.request(rpcMethod, rpcParams) },
        { name: 'QuickNode', configured: Boolean(QUICKNODE_RPC_URL), request: quicknodeRpc }
      ];
  const available = providers.filter(provider => provider.configured);
  if (!available.length) {
    const error = new Error('Configure QUICKNODE_RPC_URL and/or ALCHEMY_SOLANA_RPC_URL to enable the Magic Eden monitor');
    error.status = 503;
    throw error;
  }

  let lastError;
  for (let index = 0; index < available.length; index++) {
    const provider = available[index];
    try {
      return await provider.request(method, params);
    } catch (error) {
      lastError = error;
      const nextProvider = available[index + 1];
      if (!nextProvider || !isRetryableRpcError(error)) throw error;
      console.warn(provider.name + ' Magic Eden RPC failed; switching this request to ' + nextProvider.name, {
        program: programLabel, method, status: error.status || 'network', message: error.message
      });
    }
  }
  throw lastError || new Error('All configured Solana RPC providers failed');
}

async function scanMagicEdenProgramSignatures(label, programId) {
  const state = magicEdenProgramMonitor.programs[label];
  if (!state.bootstrapped) {
    const latest = await magicEdenProgramRpc('getSignaturesForAddress', [
      programId, { limit: 1, commitment: 'confirmed' }
    ], label);
    bootstrapProgramCursor(state, latest);
    saveMagicEdenProgramMonitorState();
    return;
  }
  if (state.scanComplete) return;

  const options = buildProgramSignatureRequest(state, PROGRAM_SIGNATURE_PAGE_SIZE);
  const page = await magicEdenProgramRpc('getSignaturesForAddress', [programId, options], label);
  const rows = Array.isArray(page) ? page : [];
  magicEdenProgramMonitor.pagesFetched++;
  const merged = appendProgramSignaturePage(state, rows, programId, new Date().toISOString(), PROGRAM_SIGNATURE_PAGE_SIZE);
  magicEdenProgramMonitor.scannedSignatures += merged.added;
  saveMagicEdenProgramMonitorState();
}

async function runMagicEdenProgramMonitor() {
  if (magicEdenProgramMonitor.running || !magicEdenProgramMonitor.enabled) return;
  loadMagicEdenProgramMonitorState();
  magicEdenProgramMonitor.running = true;
  const programEntries = Object.entries(MAGIC_EDEN_PROGRAMS);
  try {
    // Signature discovery for M2/QuickNode and MMM/Alchemy runs concurrently.
    await Promise.all(programEntries.map(async ([label, programId]) => {
      try {
        await scanMagicEdenProgramSignatures(label, programId);
      } catch (error) {
        magicEdenProgramMonitor.lastError = label + ' signatures: ' + error.message;
        console.warn('Magic Eden program signature scan failed:', label, error.status || 'network', error.message);
      }
    }));

    // Drain both independent program queues concurrently. Each queue remains
    // serial internally, preserving its retry/backoff and cursor semantics.
    await Promise.all(programEntries.map(async ([label]) => {
      const state = magicEdenProgramMonitor.programs[label];
      let processedThisCycle = 0;
      let failedThisCycle = 0;
      for (let count = 0; state.queue.length && count < PROGRAM_TXS_PER_PROGRAM_PER_CYCLE; count++) {
        const queueIndex = findNewestEligibleProgramQueueIndex(state.queue);
        if (queueIndex < 0) break;
        const queued = state.queue[queueIndex];
        if (!queued) break;
        try {
          const transaction = await magicEdenProgramRpc('getTransaction', [
            queued.signature,
            { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 0 }
          ], label);
          if (!transaction) {
            const unavailable = new Error('Solana RPC has not indexed this transaction yet');
            unavailable.status = 503;
            throw unavailable;
          }
          const result = inspectProgramTransaction(transaction, queued.programId, queued.signature);
          if (!result.slot) result.slot = queued.slot;
          if (!result.blockTime) result.blockTime = queued.blockTime;
          result.program = label;
          result.checkedAt = new Date().toISOString();
          if (['sale_candidate_unverified', 'purchase_transfer_candidate_unverified'].includes(result.classification)) {
            await promoteVerifiedMagicEdenProgramSale(result);
          }
          state.queue.splice(queueIndex, 1);
          state.processed++;
          processedThisCycle++;
          magicEdenProgramMonitor.recent.unshift(result);
          magicEdenProgramMonitor.fetchedTransactions++;
        } catch (error) {
          queued.attempts = Number(queued.attempts || 0) + 1;
          queued.nextAttemptAt = Date.now() + Math.min(15 * 60 * 1000, 15000 * Math.pow(2, Math.min(queued.attempts - 1, 6)));
          magicEdenProgramMonitor.failedTransactions++;
          magicEdenProgramMonitor.requeuedTransactions++;
          failedThisCycle++;
          magicEdenProgramMonitor.lastError = label + ' transaction: ' + error.message;
          console.warn('Magic Eden program transaction lookup failed:', label, error.status || 'network', error.message, '(retained for retry; other eligible signatures will continue)');
        }
        if (magicEdenProgramMonitor.recent.length > 100) magicEdenProgramMonitor.recent.length = 100;
        saveMagicEdenProgramMonitorState();
        // RPC clients already enforce provider-specific request pacing; an extra\n        // 450ms sleep here needlessly halves queue-drain throughput.
      }
      const queueMetrics = getProgramQueueMetrics(state.queue);
      console.info('Magic Eden program queue cycle:', {
        program: label,
        assignedProvider: label === 'MMM' ? 'Alchemy' : 'QuickNode',
        queueDepth: queueMetrics.depth,
        eligibleQueued: queueMetrics.eligible,
        delayedQueued: queueMetrics.delayed,
        oldestQueueAgeMs: queueMetrics.oldestAgeMs,
        processedThisCycle,
        failedThisCycle
      });
      if (commitProgramCursor(state)) saveMagicEdenProgramMonitorState();
    }));

    magicEdenProgramMonitor.lastScanAt = new Date().toISOString();
    saveMagicEdenProgramMonitorState();
  } finally {
    magicEdenProgramMonitor.running = false;
    setTimeout(runMagicEdenProgramMonitor, PROGRAM_SCAN_INTERVAL_MS).unref?.();
  }
}

app.get('/api/market/magiceden-program-monitor', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    success: true,
    enabled: magicEdenProgramMonitor.enabled,
    provider: 'QuickNode + Alchemy active in parallel (M2 → QuickNode; MMM → Alchemy; cross-fallback enabled)',
    providersConfigured: { quicknode: Boolean(QUICKNODE_RPC_URL), alchemy: Boolean(ALCHEMY_SOLANA_RPC_URL) },
    providerStats: { quicknode: quicknodeClient.getStats(), alchemy: alchemyClient.getStats() },
    mode: 'read-only on-chain discovery; only exact Magic Eden token-activity matches are added to the Magic Eden sales feed',
    programs: MAGIC_EDEN_PROGRAMS,
    intervalMs: PROGRAM_SCAN_INTERVAL_MS,
    signaturePageSize: PROGRAM_SIGNATURE_PAGE_SIZE,
    transactionLimitPerProgramPerCycle: PROGRAM_TXS_PER_PROGRAM_PER_CYCLE,
    stateFileConfigured: Boolean(process.env.PROGRAM_MONITOR_STATE_FILE || process.env.SALES_STATE_FILE),
    stats: {
      running: magicEdenProgramMonitor.running,
      lastScanAt: magicEdenProgramMonitor.lastScanAt,
      lastError: magicEdenProgramMonitor.lastError,
      scannedSignatures: magicEdenProgramMonitor.scannedSignatures,
      fetchedTransactions: magicEdenProgramMonitor.fetchedTransactions,
      failedTransactions: magicEdenProgramMonitor.failedTransactions,
      requeuedTransactions: magicEdenProgramMonitor.requeuedTransactions,
      promotedSales: magicEdenProgramMonitor.promotedSales,
      enrichmentErrors: magicEdenProgramMonitor.enrichmentErrors,
      pagesFetched: magicEdenProgramMonitor.pagesFetched,
      stateSaveErrors: magicEdenProgramMonitor.stateSaveErrors,
      programs: Object.fromEntries(Object.entries(magicEdenProgramMonitor.programs).map(([key, value]) => { const queue = getProgramQueueMetrics(value.queue); return [key, { cursor: value.cursor, bootstrapped: value.bootstrapped, scanComplete: value.scanComplete, pageBefore: value.pageBefore, queued: queue.depth, eligibleQueued: queue.eligible, delayedQueued: queue.delayed, oldestQueuedAt: queue.oldestQueuedAt, oldestQueueAgeMs: queue.oldestAgeMs, oldestAttempts: value.queue[0]?.attempts || 0, processed: value.processed }]; })),
      droppedQueueItems: 0
    },
    recent: magicEdenProgramMonitor.recent,
    counts: magicEdenProgramMonitor.recent.reduce((out, item) => {
      out[item.classification] = (out[item.classification] || 0) + 1;
      return out;
    }, {}),
    note: 'The monitor bootstraps at the current chain tip, then paginates newer signatures oldest-first. Its cursor advances only after every signature in the discovered range is fetched; failed transactions remain queued with exponential backoff while later eligible signatures continue processing. A sale is added only after an exact Magic Eden activity match.'
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`NFT Aggregator server running on 0.0.0.0:${PORT}`);
  tensorSalesObserver.start();
  arbitragePaperEngine.start();
  console.log('NFT arbitrage paper engine:', arbitragePaperEngine.snapshot().status.enabled ? 'event-driven account subscriptions enabled (no initial scan)' : 'disabled: configure an RPC WebSocket provider');
  console.log('Tensor Marketplace + AMM observer:', tensorSalesObserver.getStatus().enabled ? 'enabled with configured RPC WebSocket providers' : 'disabled: configure ALCHEMY_SOLANA_RPC_URL and/or QUICKNODE_RPC_URL');
  if (magicEdenProgramMonitor.enabled) {
    console.log('Magic Eden M2/MMM monitor enabled in parallel (M2 → QuickNode; MMM → Alchemy; cross-fallback; exact Magic Eden token-activity match required).');
    setTimeout(runMagicEdenProgramMonitor, 8000).unref?.();
  } else {
    console.log('Magic Eden M2/MMM diagnostic monitor disabled: both QUICKNODE_RPC_URL and ALCHEMY_SOLANA_RPC_URL are missing.');
  }
  console.log('Sales feed: Magic Eden collection activity plus M2/MMM on-chain sales only after exact token-activity signature match.');
  console.log('Mint discovery: Solana public RPC. Asset metadata hydration: existing QuickNode Metaplex DAS endpoint.');
});