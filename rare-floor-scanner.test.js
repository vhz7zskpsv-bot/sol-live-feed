'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRareFloorScanner } = require('./rare-floor-scanner');

test('rare scan is manual, price-filtered, and compares matching rarity sales', async () => {
  const mint = '11111111111111111111111111111111';
  const calls = [];
  const recentSales = [{
    time:new Date().toISOString(), collectionSymbol:'test_collection',
    collectionMeta:{ collectionSymbol:'test_collection', name:'Test Collection', floorPrice:0.8 }
  }];
  const magicEdenGet = async (path, query = {}) => {
    calls.push({ path, query });
    if (path.endsWith('/attributes')) return { results:{ availableAttributes:[
      { count:2, floor:1.2, attribute:{ trait_type:'Rarity', value:'Mythic' } },
      { count:5, floor:0.9, attribute:{ trait_type:'Rarity', value:'Legendary' } }
    ] } };
    if (path.endsWith('/listings')) return { results:[
      {
        token:{ id:mint, name:'Mythic Test NFT', attributes:[{ trait_type:'Rarity', value:'Mythic' }] },
        price:0.7, currency:'SOL'
      },
      {
        token:{ id:'22222222222222222222222222222222', name:'Overpriced Legendary', attributes:[{ trait_type:'Rarity', value:'Legendary' }] },
        price:3, currency:'SOL'
      }
    ] };
    if (path.endsWith('/activities')) return { activities:[{
      type:'buyNow', time:new Date(Date.now()-3600000).toISOString(), price:1.4, currency:'SOL',
      token:{ id:mint, attributes:[{ trait_type:'Rarity', value:'Mythic' }] }
    }] };
    throw new Error('Unexpected Magic Eden path: '+path);
  };
  const scanner = createRareFloorScanner({
    magicEdenGet,
    getRecentSales:() => recentSales,
    findListingRows:value => Array.isArray(value) ? value :
      (value?.results && Array.isArray(value.results) ? value.results :
      (value?.activities && Array.isArray(value.activities) ? value.activities : [])),
    marketPriceSol:(row) => {
      if (row.currency && !['SOL','WSOL'].includes(row.currency)) return null;
      const price=Number(row.price ?? row.listPrice ?? row.amount);
      return Number.isFinite(price) && price>0 ? price : null;
    }
  });

  assert.equal(calls.length,0,'creating the scanner must not trigger background API calls');
  const result=await scanner.scan({minPrice:0.5,maxPrice:1});
  assert.equal(result.count,1,'overpriced Legendary listings must be filtered out');
  assert.equal(result.items[0].rarity,'Mythic');
  assert.equal(result.items[0].lastSalePrice,1.4);
  assert.equal(result.items[0].traitFloor,1.2);
  assert.equal(result.items[0].price,0.7);
  assert.ok(result.items[0].opportunityScore>0);
  assert.equal(calls.filter(call=>call.path.endsWith('/attributes')).length,1);
  assert.equal(calls.filter(call=>call.path.endsWith('/listings')).length,1);
  assert.equal(calls.filter(call=>call.path.endsWith('/activities')).length,1);

  const countAfterFirstScan=calls.length;
  await scanner.scan({minPrice:0.5,maxPrice:1});
  assert.equal(calls.length,countAfterFirstScan,'cached source data should avoid repeat upstream requests inside cache TTL');
});
