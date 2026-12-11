'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { parseM2Listing, parseTSwapListing, parseTcompListing } = require('../arbitrage-paper-engine');

function discriminator(name) {
  return crypto.createHash('sha256').update('account:' + name).digest().subarray(0, 8);
}

function testM2(version2) {
  const data = Buffer.alloc(version2 ? 225 : 193);
  data.set(discriminator(version2 ? 'SellerTradeStateV2' : 'SellerTradeState'), 0);
  data.fill(1, 40, 72);
  data.writeBigUInt64LE(2_500_000_000n, 104);
  data.fill(2, 112, 144);
  data.writeBigInt64LE(0n, 185);
  return data;
}

function testTSwap() {
  const data = Buffer.alloc(145);
  data.set(discriminator('SingleListing'), 0);
  data.fill(3, 8, 40);
  data.fill(4, 40, 72);
  data.writeBigUInt64LE(1_750_000_000n, 72);
  return data;
}

function testTcomp() {
  const data = Buffer.alloc(100);
  data.set(Buffer.from([78, 242, 89, 138, 161, 221, 176, 75]), 0);
  data[8] = 1;
  data[9] = 1;
  data.fill(5, 10, 42);
  data.fill(6, 42, 74);
  data.writeBigUInt64LE(3_000_000_000n, 74);
  data[82] = 0; // currency=None means native SOL
  data.writeBigInt64LE(0n, 83);
  return data;
}

const m2 = parseM2Listing(testM2(false), false);
assert.equal(m2.venue, 'Magic Eden');
assert.equal(m2.priceSol, 2.5);
assert.ok(m2.mint && m2.seller);

const m2v2 = parseM2Listing(testM2(true), true);
assert.equal(m2v2.priceSol, 2.5);
const nonSolM2 = testM2(true);
nonSolM2.fill(9, 193, 225);
assert.equal(parseM2Listing(nonSolM2, true), null);

const tswap = parseTSwapListing(testTSwap());
assert.equal(tswap.venue, 'Tensor');
assert.equal(tswap.priceSol, 1.75);

const tcomp = parseTcompListing(testTcomp());
assert.equal(tcomp.venue, 'Tensor');
assert.equal(tcomp.protocol, 'TCOMP');
assert.equal(tcomp.priceSol, 3);
const nonSolTcomp = testTcomp();
nonSolTcomp[82] = 1;
assert.equal(parseTcompListing(nonSolTcomp), null);

console.log('Arbitrage paper-engine account decoder tests passed.');
