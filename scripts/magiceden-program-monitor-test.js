const assert = require('node:assert/strict');
const { PROGRAMS, inspectProgramTransaction } = require('../magiceden-program-monitor');

function tx({ program = PROGRAMS.M2, ownerChanged = true, payment = true, failed = false } = {}) {
  const keys = ['buyer', 'seller', program, 'system'];
  return {
    slot: 123,
    blockTime: 1700000000,
    transaction: { message: { accountKeys: keys, instructions: [{ programIdIndex: 2, accounts: [] }] } },
    meta: {
      err: failed ? { InstructionError: [0, 'Custom'] } : null,
      fee: 5000,
      preBalances: payment ? [5000000000, 1000000000, 1, 1] : [5000000000, 1000000000, 1, 1],
      postBalances: payment ? [4900000000, 1100000000, 1, 1] : [4999995000, 1000000000, 1, 1],
      preTokenBalances: [{ mint: 'nftMint', owner: 'seller', uiTokenAmount: { decimals: 0, amount: '1' } }],
      postTokenBalances: [
        { mint: 'nftMint', owner: ownerChanged ? 'buyer' : 'seller', uiTokenAmount: { decimals: 0, amount: '1' } },
        ...(payment ? [{ mint: 'usdcMint', owner: 'buyer', uiTokenAmount: { decimals: 6, amount: '1000000' } }] : [])
      ]
    }
  };
}

assert.equal(inspectProgramTransaction(tx(), PROGRAMS.M2, 'sig1').classification, 'sale_candidate_unverified');
assert.equal(inspectProgramTransaction(tx({ payment: false }), PROGRAMS.M2, 'sig2').classification, 'nft_transfer_without_payment_evidence');
assert.equal(inspectProgramTransaction(tx({ ownerChanged: false }), PROGRAMS.M2, 'sig3').classification, 'program_activity_no_nft_owner_change');
assert.equal(inspectProgramTransaction(tx({ failed: true }), PROGRAMS.M2, 'sig4').classification, 'failed_transaction');
assert.equal(inspectProgramTransaction(tx({ program: PROGRAMS.MMM }), PROGRAMS.M2, 'sig5').classification, 'program_not_invoked');
console.log('Magic Eden M2/MMM transaction diagnostics tests passed.');
