'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const {
  parseM2Listing, parseM2Bid, parseTcompListing, parseTcompBid
} = require('../arbitrage-paper-engine');

function discriminator(name) {
  return crypto.createHash('sha256').update('account:' + name).digest().subarray(0, 8);
}
function keyBytes(byte) { return Buffer.alloc(32, byte); }

function m2Seller(version2 = false) {
  const data = Buffer.alloc(version2 ? 225 : 193);
  data.set(discriminator(version2 ? 'SellerTradeStateV2' : 'SellerTradeState'), 0);
  data.set(keyBytes(1), 40);
  data.writeBigUInt64LE(2_500_000_000n, 104);
  data.set(keyBytes(2), 112);
  data.writeBigInt64LE(0n, 185);
  return data;
}
function m2Buyer(version2 = false) {
  const data = Buffer.alloc(version2 ? 195 : 161);
  data.set(discriminator(version2 ? 'BuyerTradeStateV2' : 'BuyerTradeState'), 0);
  data.set(keyBytes(3), 40);
  data.writeBigUInt64LE(3_500_000_000n, 104);
  data.set(keyBytes(2), 112);
  data.writeBigInt64LE(0n, 153);
  return data;
}
function tcompListing() {
  const data = Buffer.alloc(100);
  data.set(Buffer.from([78, 242, 89, 138, 161, 221, 176, 75]), 0);
  data[8] = 1;
  data[9] = 1;
  data.set(keyBytes(4), 10);
  data.set(keyBytes(2), 42);
  data.writeBigUInt64LE(2_000_000_000n, 74);
  data[82] = 0; // currency=None: native SOL
  data.writeBigInt64LE(0n, 83);
  data[91] = 0; // private_taker=None: public listing
  return data;
}
function tcompBid() {
  const data = Buffer.alloc(160);
  data.set(discriminator('BidState'), 0);
  data[8] = 1;
  data[9] = 1;
  data.set(keyBytes(5), 10); // owner / bidder
  data.set(keyBytes(2), 75); // Target::AssetId = mint
  data[74] = 0;
  data[107] = 0; // no field filter
  data[108] = 0; // no field id
  data.writeUInt32LE(1, 109);
  data.writeUInt32LE(0, 113);
  data.writeBigUInt64LE(3_000_000_000n, 117);
  data[125] = 0; // currency=None: native SOL
  data.writeBigInt64LE(0n, 126);
  data[134] = 0; // private_taker=None: public bid
  return data;
}

const listing = parseM2Listing(m2Seller());
assert.equal(listing.venue, 'Magic Eden');
assert.equal(listing.priceSol, 2.5);
assert.equal(listing.side, 'LISTING');

const listingV2 = parseM2Listing(m2Seller(true), true);
assert.equal(listingV2.priceSol, 2.5);
const nonSolM2Listing = m2Seller(true);
nonSolM2Listing.fill(9, 193, 225);
assert.equal(parseM2Listing(nonSolM2Listing, true), null);

const bid = parseM2Bid(m2Buyer());
assert.equal(bid.venue, 'Magic Eden');
assert.equal(bid.priceSol, 3.5);
assert.equal(bid.side, 'BID');
const bidV2 = m2Buyer(true);
bidV2.fill(9, 163, 195);
assert.equal(parseM2Bid(bidV2, true), null);

const tensorListing = parseTcompListing(tcompListing());
assert.equal(tensorListing.venue, 'Tensor');
assert.equal(tensorListing.protocol, 'TCOMP');
assert.equal(tensorListing.priceSol, 2);
const privateListing = tcompListing();
privateListing[91] = 1;
assert.equal(parseTcompListing(privateListing), null);
const nonSolListing = tcompListing();
nonSolListing[82] = 1;
assert.equal(parseTcompListing(nonSolListing), null);

const tensorBid = parseTcompBid(tcompBid());
assert.equal(tensorBid.venue, 'Tensor');
assert.equal(tensorBid.protocol, 'TCOMP');
assert.equal(tensorBid.priceSol, 3);
assert.equal(tensorBid.side, 'BID');
const collectionBid = tcompBid();
collectionBid[74] = 1; // Target::Whitelist; excluded by asset-specific matcher
assert.equal(parseTcompBid(collectionBid), null);
const privateBid = tcompBid();
privateBid[134] = 1;
assert.equal(parseTcompBid(privateBid), null);
const filledBid = tcompBid();
filledBid.writeUInt32LE(1, 113);
assert.equal(parseTcompBid(filledBid), null);

console.log('Arbitrage paper-engine M2/TCOMP listing and bid decoder tests passed.');
