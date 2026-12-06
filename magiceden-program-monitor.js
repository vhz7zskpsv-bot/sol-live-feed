const PROGRAMS = Object.freeze({
  M2: 'M2mx93ekt1fmXSVkTrUL9xVFHkmME8HTUi5Cyc5aF7K',
  MMM: 'mmm3XBJg5gk8XJxEKBvdgptZz6SgK4tXvn36sodowMc'
});

function keyString(key) {
  if (typeof key === 'string') return key;
  return key && typeof key === 'object' ? String(key.pubkey || key.toBase58?.() || '') : '';
}

function flattenInstructions(transaction) {
  const message = transaction?.transaction?.message || transaction?.message || {};
  const outer = Array.isArray(message.instructions) ? message.instructions : [];
  const inner = (transaction?.meta?.innerInstructions || []).flatMap(group =>
    Array.isArray(group.instructions) ? group.instructions : []);
  return { message, instructions: [...outer, ...inner] };
}

function inspectProgramTransaction(transaction, programId, signature) {
  if (!transaction) return { signature, programId, classification: 'transaction_unavailable' };
  const meta = transaction.meta || {};
  if (meta.err) return { signature, programId, slot: transaction.slot ?? null, classification: 'failed_transaction' };

  const { message, instructions } = flattenInstructions(transaction);
  const keys = (message.accountKeys || transaction?.transaction?.message?.accountKeys || []).map(keyString);
  const invoked = instructions.some(ix => {
    const id = ix.programId ? keyString(ix.programId) :
      Number.isInteger(ix.programIdIndex) ? keys[ix.programIdIndex] : '';
    return id === programId;
  });
  if (!invoked) return { signature, programId, slot: transaction.slot ?? null, classification: 'program_not_invoked' };

  const pre = Array.isArray(meta.preTokenBalances) ? meta.preTokenBalances : [];
  const post = Array.isArray(meta.postTokenBalances) ? meta.postTokenBalances : [];
  const tokenOwners = new Map();
  for (const balance of pre) {
    if (Number(balance.uiTokenAmount?.decimals) !== 0) continue;
    const mint = balance.mint;
    if (!mint) continue;
    const current = tokenOwners.get(mint) || { preOwners: new Set(), postOwners: new Set(), preAmount: 0, postAmount: 0 };
    current.preOwners.add(balance.owner || '');
    current.preAmount += Number(balance.uiTokenAmount?.amount || 0);
    tokenOwners.set(mint, current);
  }
  for (const balance of post) {
    if (Number(balance.uiTokenAmount?.decimals) !== 0) continue;
    const mint = balance.mint;
    if (!mint) continue;
    const current = tokenOwners.get(mint) || { preOwners: new Set(), postOwners: new Set(), preAmount: 0, postAmount: 0 };
    current.postOwners.add(balance.owner || '');
    current.postAmount += Number(balance.uiTokenAmount?.amount || 0);
    tokenOwners.set(mint, current);
  }
  const nftTransfers = [];
  for (const [mint, state] of tokenOwners) {
    const from = [...state.preOwners].filter(Boolean);
    const to = [...state.postOwners].filter(Boolean);
    if (from.length && to.length && from.some(owner => !to.includes(owner)) &&
        state.preAmount > 0 && state.postAmount > 0) {
      nftTransfers.push({ mint, from, to });
    }
  }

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
    if ((fungibleBefore.get(key) || 0n) !== (fungibleAfter.get(key) || 0n)) {
      fungibleChanges.add(key.split('|')[0]);
    }
  }
  const preLamports = Array.isArray(meta.preBalances) ? meta.preBalances : [];
  const postLamports = Array.isArray(meta.postBalances) ? meta.postBalances : [];
  const nativeLamportMovement = preLamports.some((amount, index) =>
    Number.isFinite(Number(amount)) && Number.isFinite(Number(postLamports[index])) &&
    Math.abs(Number(postLamports[index]) - Number(amount)) > Number(meta.fee || 0) + 1000);
  const paymentEvidence = fungibleChanges.size > 0 || nativeLamportMovement;
  const instructionTypes = instructions
    .map(ix => ix?.parsed?.type || ix?.data?.name || ix?.name || null)
    .filter(Boolean).slice(0, 20);

  let classification = 'program_activity_no_nft_owner_change';
  if (nftTransfers.length && paymentEvidence) classification = 'sale_candidate_unverified';
  else if (nftTransfers.length) classification = 'nft_transfer_without_payment_evidence';

  return {
    signature, programId, slot: transaction.slot ?? null,
    blockTime: transaction.blockTime ?? null,
    classification, nftTransfers, paymentEvidence,
    fungiblePaymentMints: [...fungibleChanges],
    nativeLamportMovement,
    feeLamports: meta.fee ?? null,
    instructionTypes
  };
}

module.exports = { PROGRAMS, inspectProgramTransaction };
