const crypto = require('node:crypto');

const PROGRAMS = Object.freeze({
  M2: 'M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K',
  MMM: 'mmm3XBJg5gk8XJxEKBvdgptZz6SgK4tXvn36sodowMc'
});

// Names verified against me-foundation/m2 and me-foundation/mmm source/IDL.
// Only fulfillment/execution instructions are sale actions; list, bid, deposit,
// withdraw and cancellation instructions are deliberately excluded.
const SALE_INSTRUCTIONS = Object.freeze({
  M2: ['executeSaleV2', 'mip1ExecuteSaleV2', 'ocpExecuteSaleV2'],
  MMM: [
    'solFulfillBuy', 'solFulfillSell',
    'solOcpFulfillBuy', 'solOcpFulfillSell',
    'solMip1FulfillSell', 'solMip1FulfillBuy',
    'solExtFulfillSell', 'solExtFulfillBuy',
    'solMplCoreFulfillSell', 'solMplCoreFulfillBuy',
    // Recognize cNFT fulfillment for diagnostics only. Bubblegum ownership proof
    // is not decoded here, so it cannot become a sale candidate.
    'cnftFulfillBuy'
  ]
});

const NON_SALE_INSTRUCTIONS = Object.freeze({
  M2: ['withdrawFromTreasury', 'updateAuctionHouse', 'createAuctionHouse', 'withdrawByMmm',
    'sell', 'cancelSell', 'buy', 'buyV2', 'cancelBuy', 'deposit', 'withdraw',
    'mip1Sell', 'mip1CancelSell', 'ocpSell', 'ocpCancelSell'],
  MMM: ['createPool', 'updatePool', 'updateAllowlists', 'solClosePool',
    'solDepositBuy', 'solWithdrawBuy', 'withdrawSell', 'depositSell',
    'ocpDepositSell', 'ocpWithdrawSell', 'mip1DepositSell', 'mip1WithdrawSell',
    'mplCoreDepositSell', 'mplCoreWithdrawSell',
    'closeIfBalanceInvalid', 'setSharedEscrow', 'extDepositSell', 'extWithdrawSell']
});

function keyString(key) {
  if (typeof key === 'string') return key;
  return key && typeof key === 'object' ? String(key.pubkey || key.toBase58?.() || '') : '';
}

function camelToSnake(name) {
  return String(name).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

function anchorDiscriminator(name) {
  return crypto.createHash('sha256').update('global:' + camelToSnake(name)).digest().subarray(0, 8);
}

function decodeBase58(value) {
  if (typeof value !== 'string' || !value.length) return Buffer.alloc(0);
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let number = 0n;
  for (const char of value) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) return Buffer.alloc(0);
    number = number * 58n + BigInt(digit);
  }
  let hex = number.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  const body = number === 0n ? Buffer.alloc(0) : Buffer.from(hex, 'hex');
  let leadingZeroes = 0;
  while (leadingZeroes < value.length && value[leadingZeroes] === '1') leadingZeroes++;
  return Buffer.concat([Buffer.alloc(leadingZeroes), body]);
}

function buildInstructionLookup() {
  const lookup = new Map();
  for (const [label, names] of Object.entries({ M2: [...SALE_INSTRUCTIONS.M2, ...NON_SALE_INSTRUCTIONS.M2], MMM: [...SALE_INSTRUCTIONS.MMM, ...NON_SALE_INSTRUCTIONS.MMM] })) {
    for (const name of names) lookup.set(PROGRAMS[label] + ':' + anchorDiscriminator(name).toString('hex'), { program: label, name });
  }
  return lookup;
}
const INSTRUCTION_LOOKUP = buildInstructionLookup();

function flattenInstructions(transaction) {
  const message = transaction?.transaction?.message || transaction?.message || {};
  const outer = Array.isArray(message.instructions) ? message.instructions : [];
  const inner = (transaction?.meta?.innerInstructions || []).flatMap(group =>
    Array.isArray(group.instructions) ? group.instructions : []);
  return { message, instructions: [...outer, ...inner] };
}

function resolveProgramId(ix, keys) {
  if (ix?.programId) return keyString(ix.programId);
  if (Number.isInteger(ix?.programIdIndex)) return keys[ix.programIdIndex] || '';
  return '';
}

function decodeInstruction(ix, programId, programLabel) {
  const parsedName = ix?.parsed?.type || ix?.parsed?.info?.instruction || ix?.name || ix?.data?.name || null;
  const data = typeof ix?.data === 'string' ? decodeBase58(ix.data) : Buffer.alloc(0);
  const decoded = data.length >= 8 ? INSTRUCTION_LOOKUP.get(programId + ':' + data.subarray(0, 8).toString('hex')) : null;
  const name = decoded?.name || (parsedName ? String(parsedName) : null);
  const label = decoded?.program || programLabel;
  const sale = Boolean(name && SALE_INSTRUCTIONS[label]?.includes(name));
  const knownNonSale = Boolean(name && NON_SALE_INSTRUCTIONS[label]?.includes(name));
  return { program: label, name, sale, knownNonSale, discriminator: data.length >= 8 ? data.subarray(0, 8).toString('hex') : null };
}


const MPL_CORE_PROGRAM_ID = 'CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d';
const MPL_CORE_TRANSFER_V1_DISCRIMINATOR = 14;

function findMplCoreTransfers(instructions, keys) {
  const transfers = [];
  for (const ix of instructions) {
    if (resolveProgramId(ix, keys) !== MPL_CORE_PROGRAM_ID) continue;
    const parsed = ix?.parsed;
    const parsedType = String(parsed?.type || parsed?.info?.instruction || '');
    const data = typeof ix?.data === 'string' ? decodeBase58(ix.data) : Buffer.alloc(0);
    const isTransferV1 = parsedType.toLowerCase() === 'transferv1' ||
      parsedType.toLowerCase() === 'transfer_v1' ||
      data.length > 0 && data[0] === MPL_CORE_TRANSFER_V1_DISCRIMINATOR;
    if (!isTransferV1) continue;
    const accounts = Array.isArray(ix.accounts) ? ix.accounts.map(account => {
      if (typeof account === 'number') return keys[account] || '';
      return keyString(account);
    }) : [];
    const info = parsed?.info || {};
    const asset = String(info.asset || info.assetAddress || accounts[0] || '');
    const newOwner = String(info.newOwner || info.new_owner || accounts[4] || '');
    const authority = String(info.authority || info.owner || accounts[3] || '');
    // Anchor encodes an omitted optional Core authority as the Core program ID.
    // MMM fulfill-buy uses account 2 (payer) as the seller in that case.
    const from = authority && authority !== MPL_CORE_PROGRAM_ID ? authority : String(accounts[2] || '');
    if (asset && newOwner) transfers.push({ mint: asset, from, to: newOwner, standard: 'metaplex-core' });
  }
  return transfers;
}

function aggregateNftOwners(balances) {
  const owners = new Map();
  for (const balance of balances) {
    if (Number(balance.uiTokenAmount?.decimals) !== 0 || !balance.mint || !balance.owner) continue;
    const amount = BigInt(balance.uiTokenAmount?.amount || '0');
    if (amount <= 0n) continue;
    const key = balance.mint + '|' + balance.owner;
    owners.set(key, (owners.get(key) || 0n) + amount);
  }
  return owners;
}

function findNftOwnershipChanges(pre, post) {
  const before = aggregateNftOwners(pre);
  const after = aggregateNftOwners(post);
  const mints = new Set([...before.keys(), ...after.keys()].map(key => key.split('|')[0]));
  const transfers = [];
  for (const mint of mints) {
    const owners = new Set([...before.keys(), ...after.keys()]
      .filter(key => key.startsWith(mint + '|')).map(key => key.slice(mint.length + 1)));
    const decreases = [];
    const increases = [];
    for (const owner of owners) {
      const delta = (after.get(mint + '|' + owner) || 0n) - (before.get(mint + '|' + owner) || 0n);
      if (delta < 0n) decreases.push({ owner, amount: -delta });
      if (delta > 0n) increases.push({ owner, amount: delta });
    }
    for (const from of decreases) {
      for (const to of increases) {
        const amount = from.amount < to.amount ? from.amount : to.amount;
        if (amount > 0n && from.owner !== to.owner) {
          transfers.push({ mint, from: from.owner, to: to.owner, amount: amount.toString() });
        }
      }
    }
  }
  return transfers;
}

function findMatchingMagicEdenSaleActivity(rows, expected) {
  if (!Array.isArray(rows) || !expected?.signature || !expected?.mint ||
      !expected?.to) return null;
  const saleTypes = new Set(['buynow', 'acceptbid', 'buy', 'sale', 'auctionbuy', 'sold', 'purchase', 'purchasesale']);
  return rows.find(row => {
    if (!row || typeof row !== 'object') return false;
    const signature = String(row.signature || row.txSignature || row.tx_signature || row.transaction_id || row.txid || '');
    const mint = String(row.tokenMint || row.token_mint || row.mint || row.mintAddress || '');
    const type = String(row.type || row.activityType || row.activity_type || '').toLowerCase().replace(/[^a-z]/g, '');
    const buyer = String(row.buyer || row.to || row.newOwner || '');
    const seller = String(row.seller || row.from || row.owner || '');
    const price = Number(row.priceSol ?? row.price_sol ?? row.price ?? row.amount ?? NaN);
    const solInfo = row.priceInfo?.solPrice || row.price_info?.solPrice || null;
    const solMint = String(solInfo?.address || solInfo?.mint || '');
    return signature === expected.signature && mint === expected.mint &&
      saleTypes.has(type) && buyer === expected.to && Boolean(seller) &&
      (!expected.from || seller === expected.from) &&
      Number.isFinite(price) && price > 0 &&
      solMint === 'So11111111111111111111111111111111111111112' &&
      (expected.slot === undefined || expected.slot === null || Number(row.slot) === Number(expected.slot));
  }) || null;
}

function findM2SaleParticipants(instructions, keys, nftTransfers) {
  const transferBuyers = new Set((nftTransfers || []).map(item => String(item?.to || '')).filter(Boolean));
  if (!transferBuyers.size) return null;
  for (const ix of instructions) {
    if (resolveProgramId(ix, keys) !== PROGRAMS.M2) continue;
    const accounts = Array.isArray(ix.accounts) ? ix.accounts.map(account => {
      if (typeof account === 'number') return keys[account] || '';
      return keyString(account);
    }) : [];
    if (accounts.length < 3) continue;
    const decoded = decodeInstruction(ix, PROGRAMS.M2, 'M2');
    if (decoded.name === 'buyV2' && transferBuyers.has(accounts[0]) && accounts[2] && accounts[2] !== accounts[0]) {
      // Real M2 buyV2 transactions place the buyer/payer at account 0 and
      // marketplace seller at account 2. The NFT transfer's from-owner can
      // be an escrow/authority wallet, so it is not a reliable seller field.
      return { buyer: accounts[0], seller: accounts[2], source: 'M2 buyV2 account layout' };
    }
    if (decoded.name === 'executeSaleV2' && transferBuyers.has(accounts[0]) && accounts[1]) {
      return { buyer: accounts[0], seller: accounts[1], source: 'M2 executeSaleV2 account layout' };
    }
    if (['mip1ExecuteSaleV2', 'ocpExecuteSaleV2'].includes(decoded.name) &&
        transferBuyers.has(accounts[1]) && accounts[2]) {
      return { buyer: accounts[1], seller: accounts[2], source: 'M2 extended sale account layout' };
    }
    // Some deployed M2 MIP1 sale transactions have an older discriminator not
    // present in the current public IDL. Their account prefix is payer,buyer,
    // seller,notary,programAsSigner. Require buyer to equal the observed NFT
    // recipient; final promotion still requires an exact Magic Eden activity.
    if (!decoded.name && accounts.length >= 5 && transferBuyers.has(accounts[1]) &&
        accounts[2] && accounts[2] !== accounts[1]) {
      return { buyer: accounts[1], seller: accounts[2], source: 'M2 legacy sale account prefix' };
    }
  }
  return null;
}

function inspectProgramTransaction(transaction, programId, signature) {
  if (!transaction) return { signature, programId, classification: 'transaction_unavailable' };
  const meta = transaction.meta || {};
  if (meta.err) return { signature, programId, slot: transaction.slot ?? null, classification: 'failed_transaction' };

  const { message, instructions } = flattenInstructions(transaction);
  const keys = (message.accountKeys || transaction?.transaction?.message?.accountKeys || []).map(keyString);
  const programLabel = Object.keys(PROGRAMS).find(label => PROGRAMS[label] === programId) || null;
  const decodedInstructions = [];
  for (const ix of instructions) {
    const invokedProgram = resolveProgramId(ix, keys);
    if (invokedProgram !== programId) continue;
    decodedInstructions.push(decodeInstruction(ix, invokedProgram, programLabel));
  }
  if (!decodedInstructions.length) return { signature, programId, slot: transaction.slot ?? null, classification: 'program_not_invoked' };

  const pre = Array.isArray(meta.preTokenBalances) ? meta.preTokenBalances : [];
  const post = Array.isArray(meta.postTokenBalances) ? meta.postTokenBalances : [];
  const nftTransfers = [
    ...findNftOwnershipChanges(pre, post),
    ...findMplCoreTransfers(instructions, keys)
  ];

  const fungibleChanges = new Set();
  const fungibleBefore = new Map();
  const fungibleAfter = new Map();
  const addFungible = (target, balance) => {
    if (!(Number(balance.uiTokenAmount?.decimals) > 0) || !balance.mint) return;
    const ownerKey = balance.mint + '|' + String(balance.owner || '');
    target.set(ownerKey, (target.get(ownerKey) || 0n) + BigInt(balance.uiTokenAmount?.amount || 0));
  };
  for (const balance of pre) addFungible(fungibleBefore, balance);
  for (const balance of post) addFungible(fungibleAfter, balance);
  for (const key of new Set([...fungibleBefore.keys(), ...fungibleAfter.keys()])) {
    if ((fungibleBefore.get(key) || 0n) !== (fungibleAfter.get(key) || 0n)) fungibleChanges.add(key.split('|')[0]);
  }

  const preLamports = Array.isArray(meta.preBalances) ? meta.preBalances : [];
  const postLamports = Array.isArray(meta.postBalances) ? meta.postBalances : [];
  const nativeLamportMovement = preLamports.some((amount, index) =>
    Number.isFinite(Number(amount)) && Number.isFinite(Number(postLamports[index])) &&
    Math.abs(Number(postLamports[index]) - Number(amount)) > Number(meta.fee || 0) + 1000);
  const paymentEvidence = fungibleChanges.size > 0 || nativeLamportMovement;
  const marketplaceParticipants = findM2SaleParticipants(instructions, keys, nftTransfers);
  const saleInstructions = decodedInstructions.filter(item => item.sale);
  const nonSaleInstructions = decodedInstructions.filter(item => item.knownNonSale);
  // M2 buyV2 normally creates a buyer trade state, not a sale by itself. When
  // the same successful transaction also transfers an NFT and moves payment,
  // keep it as a candidate and require an exact Magic Eden activity match.
  const m2BuyWithTransfer = decodedInstructions.some(item => item.program === 'M2' && item.name === 'buyV2');

  let classification = 'program_activity_unclassified_instruction';
  if (saleInstructions.length && nftTransfers.length && paymentEvidence) classification = 'sale_candidate_unverified';
  else if (m2BuyWithTransfer && nftTransfers.length && paymentEvidence) classification = 'purchase_transfer_candidate_unverified';
  else if (saleInstructions.length && nftTransfers.length) classification = 'sale_instruction_and_nft_transfer_payment_unverified';
  else if (saleInstructions.length) classification = 'sale_instruction_without_observed_nft_transfer';
  else if (nonSaleInstructions.length === decodedInstructions.length) classification = 'known_non_sale_instruction';

  return {
    signature, programId, slot: transaction.slot ?? null,
    blockTime: transaction.blockTime ?? null,
    classification,
    instructionNames: decodedInstructions.map(item => item.name).filter(Boolean),
    saleInstructionNames: saleInstructions.map(item => item.name),
    marketplaceParticipants,
    nftTransfers,
    paymentEvidence,
    fungiblePaymentMints: [...fungibleChanges],
    nativeLamportMovement,
    feeLamports: meta.fee ?? null
  };
}

module.exports = {
  PROGRAMS, SALE_INSTRUCTIONS, NON_SALE_INSTRUCTIONS,
  MPL_CORE_PROGRAM_ID, anchorDiscriminator, findMatchingMagicEdenSaleActivity, inspectProgramTransaction
};
