'use strict';

const assert = require('node:assert/strict');
const { PROGRAMS, inspectProgramTransaction, findMatchingMagicEdenSaleActivity } = require('../magiceden-program-monitor');

// Public Solscan-verified MMM Core fulfillment examples. No API key or paid
// data provider is used by this integration check.
const SIGNATURES = [
  '4Zr9NPSp5QaR2uCbSbCPowLSWugrTD8eDQYp4dAeCXHD841U36DPktqLSN3Jkc4QMsdYUVBkPSgmccaT95ognjuY',
  '5RSdh1CXQNkCQHxBBagdiGrvHRrcXGbgCNqAtpQzmDLRiEHGNVh6Kk8XYXvAe6frttbGrxZxoDR5kHHhgTmY4EwP',
  '3fGcvH1gL6fDAgBsXm6m8hjgUC6MzkmZSeN5oy6Ua6WfPWRuKRZUiaLUz41b5PVXaxV8DhSQtmbsHnJ3a9Co7ih4'
];
const M2_FIXTURE_SIGNATURE = '3xctQ39EHCXGN5nRKNKexVf4Cs2nrYMCX3k5JUV9QmppVowSi6CPx2h6f174xNyxkeKhQx6vzfZyF25bsKAe6P8f';
const M2_FIXTURE_MINT = '5bio1hkYVGrQKJSp7CVBAom5EKt7Abj5cnsS8VkJ2T9Z';
const RPC_URLS = [
  'https://api.mainnet-beta.solana.com',
  'https://solana-rpc.publicnode.com'
];

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function getTransactionFromRpc(url, signature) {
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'getTransaction',
          params: [signature, {
            encoding: 'jsonParsed',
            commitment: 'finalized',
            maxSupportedTransactionVersion: 0
          }]
        }),
        signal: controller.signal
      });
      if (response.status === 429 || response.status >= 500) {
        throw new Error('HTTP ' + response.status);
      }
      if (!response.ok) throw new Error('HTTP ' + response.status);
      const payload = await response.json();
      if (payload.error) throw new Error(payload.error.message || 'RPC error');
      return payload.result || null;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await delay(800 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new Error('RPC request failed');
}

async function fetchVerifiedTransaction(signature) {
  const errors = [];
  for (const url of RPC_URLS) {
    try {
      const transaction = await getTransactionFromRpc(url, signature);
      if (transaction) return transaction;
      errors.push(url + ': transaction not available');
    } catch (error) {
      errors.push(url + ': ' + error.message);
    }
  }
  throw new Error(errors.join('; '));
}

(async () => {
  const failures = [];
  let verified = 0;

  for (const signature of SIGNATURES) {
    let transaction;
    try {
      transaction = await fetchVerifiedTransaction(signature);
    } catch (error) {
      failures.push(signature.slice(0, 8) + '… unavailable (' + error.message + ')');
      continue;
    }

    const coreInstructions = (transaction.meta?.innerInstructions || [])
      .flatMap(group => group.instructions || [])
      .filter(ix => ix.programId === 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d')
      .map(ix => ({ accounts: ix.accounts || null, data: ix.data || null, parsed: ix.parsed || null }));
    console.log('Raw MPL Core transfer instructions:', JSON.stringify(coreInstructions));
    const result = inspectProgramTransaction(transaction, PROGRAMS.MMM, signature);

    // Probe the documented public token-activity endpoint for an authoritative
    // Magic Eden sale row keyed by the same finalized transaction signature.
    const mint = result.nftTransfers.find(item => item.standard === 'metaplex-core')?.mint;
    const activityResponse = await fetch(
      'https://api-mainnet.magiceden.dev/v2/tokens/' + encodeURIComponent(mint) + '/activities?offset=0&limit=100',
      { headers: { accept: 'application/json' } }
    );
    const activityBody = activityResponse.ok ? await activityResponse.json() : null;
    const activityRows = Array.isArray(activityBody) ? activityBody :
      Array.isArray(activityBody?.activities) ? activityBody.activities :
      Array.isArray(activityBody?.results) ? activityBody.results :
      Array.isArray(activityBody?.data) ? activityBody.data : [];
    const matchingActivity = activityRows.find(row =>
      [row.signature, row.txSignature, row.tx_signature, row.transaction_id, row.txid]
        .some(value => String(value || '') === signature)
    ) || null;
    const exactSaleMatch = findMatchingMagicEdenSaleActivity(activityRows, {
      signature, mint,
      from: result.nftTransfers.find(item => item.standard === 'metaplex-core')?.from,
      to: result.nftTransfers.find(item => item.standard === 'metaplex-core')?.to,
      slot: result.slot
    });
    assert.ok(exactSaleMatch, 'Magic Eden token activity must match the exact on-chain signature, mint, buyer, seller, slot and SOL price');
    assert.equal(Number(exactSaleMatch.price), 1.9, 'Expected the public Magic Eden recorded price for the fixture');

    const recentSaleRows = activityRows.filter(row =>
      ['buynow', 'acceptbid', 'buy', 'sale', 'auctionbuy', 'sold', 'purchase', 'purchasesale']
        .includes(String(row.type || '').toLowerCase().replace(/[^a-z]/g, ''))
    ).map(row => ({
      signature: row.signature, source: row.source, type: row.type,
      slot: row.slot, mint: row.tokenMint, buyer: row.buyer, seller: row.seller,
      price: row.price, priceInfo: row.priceInfo
    }));
    const m2SaleRow = recentSaleRows.find(row => row.signature === M2_FIXTURE_SIGNATURE) || null;
    assert.ok(m2SaleRow, 'Expected the known M2 mainnet sale fixture in Magic Eden token activity');
    assert.equal(m2SaleRow.mint, M2_FIXTURE_MINT);
    assert.equal(m2SaleRow.source, 'magiceden_v2');
    assert.equal(Number(m2SaleRow.price), 1.69);
    if (m2SaleRow?.signature) {
      try {
        const m2Transaction = await fetchVerifiedTransaction(m2SaleRow.signature);
        const m2Result = inspectProgramTransaction(m2Transaction, PROGRAMS.M2, m2SaleRow.signature);
        const mmmResult = inspectProgramTransaction(m2Transaction, PROGRAMS.MMM, m2SaleRow.signature);
        const m2Transfer = m2Result.nftTransfers.find(item => item.mint === m2SaleRow.mint && item.to === m2SaleRow.buyer);
        assert.equal(m2Result.classification, 'purchase_transfer_candidate_unverified');
        assert.ok(m2Transfer, 'Expected the M2 transaction to transfer the exact NFT to Magic Eden activity buyer');
        assert.equal(m2Result.paymentEvidence, true);
        assert.deepEqual(
          { buyer: m2Result.marketplaceParticipants?.buyer, seller: m2Result.marketplaceParticipants?.seller },
          { buyer: m2SaleRow.buyer, seller: m2SaleRow.seller },
          'Expected M2 sale account layout to identify the same buyer and seller as Magic Eden'
        );
        const m2ExactMatch = findMatchingMagicEdenSaleActivity(activityRows, {
          signature: m2SaleRow.signature, mint: m2SaleRow.mint,
          from: m2Result.marketplaceParticipants.seller,
          to: m2Result.marketplaceParticipants.buyer, slot: m2SaleRow.slot
        });
        assert.ok(m2ExactMatch, 'Expected exact Magic Eden activity match for real M2 buyV2 transaction');
        assert.equal(Number(m2ExactMatch.price), Number(m2SaleRow.price));
        const allInstructions = [
          ...(m2Transaction.transaction?.message?.instructions || []),
          ...(m2Transaction.meta?.innerInstructions || []).flatMap(group => group.instructions || [])
        ].map(ix => ({
          programId: ix.programId || null, programIdIndex: ix.programIdIndex ?? null,
          data: ix.data || null, parsed: ix.parsed || null,
          accounts: ix.accounts || null
        }));
        console.log('Magic Eden v2 M2 transaction probe:', JSON.stringify({
          activity: m2SaleRow,
          classification: m2Result.classification,
          instructionNames: m2Result.instructionNames,
          saleInstructionNames: m2Result.saleInstructionNames,
          nftTransfers: m2Result.nftTransfers,
          paymentEvidence: m2Result.paymentEvidence,
          mmmClassification: mmmResult.classification,
          mmmInstructionNames: mmmResult.instructionNames,
          mmmSaleInstructionNames: mmmResult.saleInstructionNames,
          allInstructions
        }));
      } catch (error) {
        console.log('Magic Eden v2 M2 transaction probe unavailable:', error.message);
      }
    }
    console.log('Magic Eden token activity probe:', JSON.stringify({
      status: activityResponse.status,
      bodyType: Array.isArray(activityBody) ? 'array' : typeof activityBody,
      rowCount: activityRows.length,
      firstRowKeys: activityRows[0] ? Object.keys(activityRows[0]) : [],
      firstRow: activityRows[0] || null,
      matchingSignature: Boolean(matchingActivity),
      matchingActivity,
      recentSaleRows
    }));
    assert.ok(
      result.saleInstructionNames.includes('solMplCoreFulfillBuy'),
      'Expected real MMM solMplCoreFulfillBuy instruction for ' + signature
    );
    assert.ok(
      result.nftTransfers.some(item => item.standard === 'metaplex-core'),
      'Expected decoded Metaplex Core TransferV1 for ' + signature
    );
    const coreTransfer = result.nftTransfers.find(item => item.standard === 'metaplex-core');
    assert.equal(coreTransfer.from, 'J4PsTJAG11fpsaXeJbJAFBj2qGVz8zyvepvC7MMQhAVy', 'Expected actual MMM fulfiller/seller');
    assert.equal(coreTransfer.to, 'BZhmPHBg6aTsinr2hBDnehLYJMsaoscHJuxRoJRsTG6V', 'Expected buy-pool owner/new NFT owner');
    assert.equal(result.paymentEvidence, true, 'Expected payment-like balance evidence for ' + signature);
    assert.equal(result.classification, 'sale_candidate_unverified');
    verified++;
    console.log(JSON.stringify({
      signature,
      slot: result.slot,
      instructionNames: result.instructionNames,
      nftTransfers: result.nftTransfers,
      classification: result.classification
    }));
    break;
  }

  assert.ok(verified > 0, 'No public mainnet MMM Core sale fixture could be fetched. ' + failures.join(' | '));
  console.log('Real Solana mainnet MMM Core sale fixture passed.');
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
