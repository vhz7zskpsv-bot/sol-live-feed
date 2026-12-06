const assert = require('node:assert/strict');
const {
  PROGRAMS, SALE_INSTRUCTIONS, NON_SALE_INSTRUCTIONS, anchorDiscriminator, findMatchingMagicEdenSaleActivity, isRetryableRpcError, inspectProgramTransaction
} = require('../magiceden-program-monitor');

// Keep the decoder's instruction inventory pinned to the public ME Foundation
// M2 IDLs and MMM program handlers reviewed for this implementation.
assert.deepEqual(SALE_INSTRUCTIONS.M2, [
  'executeSaleV2', 'mip1ExecuteSaleV2', 'ocpExecuteSaleV2'
]);
assert.deepEqual(SALE_INSTRUCTIONS.MMM, [
  'solFulfillBuy', 'solFulfillSell',
  'solOcpFulfillBuy', 'solOcpFulfillSell',
  'solMip1FulfillSell', 'solMip1FulfillBuy',
  'solExtFulfillSell', 'solExtFulfillBuy',
  'solMplCoreFulfillSell', 'solMplCoreFulfillBuy',
  'cnftFulfillBuy'
]);
assert.deepEqual(NON_SALE_INSTRUCTIONS.M2, [
  'withdrawFromTreasury', 'updateAuctionHouse', 'createAuctionHouse', 'withdrawByMmm',
  'sell', 'cancelSell', 'buy', 'buyV2', 'cancelBuy', 'deposit', 'withdraw',
  'mip1Sell', 'mip1CancelSell', 'ocpSell', 'ocpCancelSell'
]);
assert.deepEqual(NON_SALE_INSTRUCTIONS.MMM, [
  'createPool', 'updatePool', 'updateAllowlists', 'solClosePool',
  'solDepositBuy', 'solWithdrawBuy', 'withdrawSell', 'depositSell',
  'ocpDepositSell', 'ocpWithdrawSell', 'mip1DepositSell', 'mip1WithdrawSell',
  'mplCoreDepositSell', 'mplCoreWithdrawSell',
  'closeIfBalanceInvalid', 'setSharedEscrow', 'extDepositSell', 'extWithdrawSell'
]);

function encodeBase58(buffer) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = BigInt('0x' + buffer.toString('hex'));
  let encoded = '';
  while (number > 0n) {
    const remainder = Number(number % 58n);
    number /= 58n;
    encoded = alphabet[remainder] + encoded;
  }
  for (let i = 0; i < buffer.length && buffer[i] === 0; i++) encoded = '1' + encoded;
  return encoded || '1';
}

function instruction(programId, name) {
  return { programId, accounts: [], data: encodeBase58(anchorDiscriminator(name)) };
}

function tx({ program = 'M2', action, ownerChanged = true, payment = true, failed = false } = {}) {
  const programId = PROGRAMS[program];
  const name = action || SALE_INSTRUCTIONS[program][0];
  return {
    slot: 123,
    blockTime: 1700000000,
    transaction: { message: { accountKeys: ['buyer', 'seller', programId, 'system'], instructions: [instruction(programId, name)] } },
    meta: {
      err: failed ? { InstructionError: [0, 'Custom'] } : null,
      fee: 5000,
      preBalances: [5000000000, 1000000000, 1, 1],
      postBalances: payment ? [4900000000, 1100000000, 1, 1] : [4999995000, 1000000000, 1, 1],
      preTokenBalances: [{ accountIndex: 5, mint: 'nftMint', owner: 'seller', uiTokenAmount: { decimals: 0, amount: '1' } }],
      postTokenBalances: [
        { accountIndex: 6, mint: 'nftMint', owner: ownerChanged ? 'buyer' : 'seller', uiTokenAmount: { decimals: 0, amount: '1' } },
        ...(payment ? [{ accountIndex: 7, mint: 'usdcMint', owner: 'buyer', uiTokenAmount: { decimals: 6, amount: '1000000' } }] : [])
      ]
    }
  };
}

// Exercise every supported fulfillment/execution variant, not just the first
// entry in each list. Public explorer examples confirm MMM's
// solMplCoreFulfillBuy instruction is used by successful real transactions.
for (const [program, names] of Object.entries(SALE_INSTRUCTIONS)) {
  for (const name of names) {
    const noCnfTOwnershipProof = name === 'cnftFulfillBuy';
    const result = inspectProgramTransaction(tx({
      program, action: name, ownerChanged: !noCnfTOwnershipProof
    }), PROGRAMS[program], 'sig-' + program + '-' + name);
    assert.equal(
      result.classification,
      noCnfTOwnershipProof ? 'sale_instruction_without_observed_nft_transfer' : 'sale_candidate_unverified',
      program + ':' + name
    );
    assert.deepEqual(result.saleInstructionNames, [name]);
  }
}

for (const [program, names] of Object.entries(NON_SALE_INSTRUCTIONS)) {
  for (const name of names) {
    const result = inspectProgramTransaction(tx({
      program, action: name,
      ownerChanged: !(program === 'M2' && name === 'buyV2')
    }), PROGRAMS[program], 'sig-nonsale-' + program + '-' + name);
    assert.equal(result.classification, 'known_non_sale_instruction', program + ':' + name);
  }
}

// CoreSell is not in the published M2 IDL snapshot used for this decoder;
// do not silently classify a listing/unknown action as a sale.
assert.equal(SALE_INSTRUCTIONS.M2.includes('coreSell'), false);

const coreSale = tx({ program: 'MMM' });
coreSale.transaction.message.accountKeys.push('CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d');
coreSale.meta.innerInstructions = [{
  index: 0,
  instructions: [{
    programId: 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d',
    accounts: ['coreAsset', 'coreCollection', 'seller', 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d', 'buyer', 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d', 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d'],
    data: encodeBase58(Buffer.from([14]))
  }]
}];
const coreResult = inspectProgramTransaction(coreSale, PROGRAMS.MMM, 'sig-core');
assert.equal(coreResult.classification, 'sale_candidate_unverified');
assert.equal(coreResult.nftTransfers.some(item => item.standard === 'metaplex-core' && item.mint === 'coreAsset' && item.to === 'buyer'), true);

const parsedCoreSale = tx({ program: 'MMM' });
parsedCoreSale.meta.innerInstructions = [{
  index: 0,
  instructions: [{
    programId: 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d',
    parsed: { type: 'transferV1', info: { asset: 'parsedCoreAsset', authority: 'seller', newOwner: 'buyer' } }
  }]
}];
const parsedCoreResult = inspectProgramTransaction(parsedCoreSale, PROGRAMS.MMM, 'sig-core-parsed');
assert.equal(parsedCoreResult.nftTransfers.some(item => item.standard === 'metaplex-core' && item.mint === 'parsedCoreAsset' && item.from === 'seller' && item.to === 'buyer'), true);

assert.equal(inspectProgramTransaction(tx({ payment: false }), PROGRAMS.M2, 'sig3').classification, 'sale_instruction_and_nft_transfer_payment_unverified');
assert.equal(inspectProgramTransaction(tx({ ownerChanged: false }), PROGRAMS.M2, 'sig4').classification, 'sale_instruction_without_observed_nft_transfer');
assert.equal(inspectProgramTransaction(tx({ action: 'sell' }), PROGRAMS.M2, 'sig5').classification, 'known_non_sale_instruction');
assert.equal(inspectProgramTransaction(tx({ action: 'buyV2' }), PROGRAMS.M2, 'sig-buyv2-transfer').classification, 'purchase_transfer_candidate_unverified');
assert.equal(inspectProgramTransaction(tx({ action: 'buyV2', ownerChanged: false }), PROGRAMS.M2, 'sig-buyv2-no-transfer').classification, 'known_non_sale_instruction');


const m2CorePurchase = tx({ program: 'M2', action: 'buyV2' });
m2CorePurchase.transaction.message.instructions.push({
  programId: PROGRAMS.M2,
  accounts: ['buyer', 'buyer', 'seller', 'notary', 'programAsSigner'],
  data: 'E83UiFHzJvCHCCcqMWpVAud7bdpDm'
});
const m2Participants = inspectProgramTransaction(m2CorePurchase, PROGRAMS.M2, 'sig-m2-core-sale').marketplaceParticipants;
assert.deepEqual(m2Participants, {
  buyer: 'buyer', seller: 'seller', source: 'M2 legacy sale account prefix'
});
assert.equal(SALE_INSTRUCTIONS.M2.includes('coreSell'), false);
assert.equal(inspectProgramTransaction(tx({ action: 'coreSell' }), PROGRAMS.M2, 'sig-core-unknown').classification, 'program_activity_unclassified_instruction');
assert.equal(inspectProgramTransaction(tx({ action: 'cancelSell' }), PROGRAMS.M2, 'sig6').classification, 'known_non_sale_instruction');
assert.equal(inspectProgramTransaction(tx({ program: 'MMM', action: 'solDepositBuy' }), PROGRAMS.MMM, 'sig7').classification, 'known_non_sale_instruction');
assert.equal(inspectProgramTransaction(tx({ failed: true }), PROGRAMS.M2, 'sig8').classification, 'failed_transaction');

const unrelated = tx();
unrelated.transaction.message.instructions[0].programId = 'anotherProgram';
assert.equal(inspectProgramTransaction(unrelated, PROGRAMS.M2, 'sig9').classification, 'program_not_invoked');

const noPayment = tx({ payment: false });
noPayment.meta.postTokenBalances = noPayment.meta.postTokenBalances.filter(item => item.mint !== 'usdcMint');
assert.equal(inspectProgramTransaction(noPayment, PROGRAMS.M2, 'sig10').paymentEvidence, false);

assert.equal(isRetryableRpcError({ status: 429 }), true);
assert.equal(isRetryableRpcError({ status: 503 }), true);
assert.equal(isRetryableRpcError({ status: 400 }), false);
assert.equal(isRetryableRpcError(new Error('request timeout')), true);
assert.equal(isRetryableRpcError(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' })), true);

console.log('Magic Eden M2/MMM instruction decoder tests passed.');

// Exact signature + mint + seller + buyer + positive SOL-price match is required
// before an on-chain candidate may be promoted to the sales feed.
const expectedSale = {
  signature: 'fixture-signature', mint: 'fixture-mint',
  from: 'fixture-seller', to: 'fixture-buyer'
};
const matchedSale = {
  signature: 'fixture-signature', type: 'buyNow', source: 'mmm',
  tokenMint: 'fixture-mint', buyer: 'fixture-buyer', seller: 'fixture-seller',
  price: 1.9, priceInfo: { solPrice: { address: 'So11111111111111111111111111111111111111112', decimals: 9 } }
};
assert.equal(findMatchingMagicEdenSaleActivity([matchedSale], expectedSale), matchedSale);
assert.equal(findMatchingMagicEdenSaleActivity([matchedSale], { ...expectedSale, from: null }), matchedSale);
assert.equal(findMatchingMagicEdenSaleActivity([{ ...matchedSale, seller: '' }], { ...expectedSale, from: null }), null);
assert.equal(findMatchingMagicEdenSaleActivity([{ ...matchedSale, slot: 99 }], { ...expectedSale, slot: 100 }), null);
assert.equal(findMatchingMagicEdenSaleActivity([{ ...matchedSale, slot: 100 }], { ...expectedSale, slot: 100 }).signature, 'fixture-signature');
assert.equal(findMatchingMagicEdenSaleActivity([{ ...matchedSale }], { ...expectedSale, slot: 100 }), null);
assert.equal(findMatchingMagicEdenSaleActivity([{ ...matchedSale, signature: 'other-signature' }], expectedSale), null);
assert.equal(findMatchingMagicEdenSaleActivity([{ ...matchedSale, tokenMint: 'other-mint' }], expectedSale), null);
assert.equal(findMatchingMagicEdenSaleActivity([{ ...matchedSale, seller: 'wrong-seller' }], expectedSale), null);
assert.equal(findMatchingMagicEdenSaleActivity([{ ...matchedSale, buyer: 'wrong-buyer' }], expectedSale), null);
assert.equal(findMatchingMagicEdenSaleActivity([{ ...matchedSale, type: 'bid' }], expectedSale), null);
assert.equal(findMatchingMagicEdenSaleActivity([{ ...matchedSale, priceInfo: null }], expectedSale), null);
assert.equal(findMatchingMagicEdenSaleActivity([{ ...matchedSale, price: 0 }], expectedSale), null);
