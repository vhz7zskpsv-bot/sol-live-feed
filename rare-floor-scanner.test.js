'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRareFloorScanner } = require('./rare-floor-scanner');

test('rare scan is manual, price-filtered, and compares matching rarity sales', async () => {
  const mint = '11111111111111111111111111111111';
  const calls = [];
  const recentSales = [{
    time:new Date().toISOString(), collectionSymbol:'test_collection',
    collectionMeta:{ collectionSymbol:'test_collection', name:'Test Collection', floorPrice:1 }
  }];
  const magicEdenGet = async (path, query = {}) => {
    calls.push({ path, query });
    if (path.endsWith('/attributes')) return { results:{ availableAttributes:[
      { count:2, floor:1.2, attribute:{ trait_type:'Rarity', value:'Mythic' } },
      { count:5, floor:5, attribute:{ trait_type:'Rarity', value:'Legendary' } }
    ] } };
    if (path.endsWith('/listings')) return { results:[
      {
        token:{ id:mint, name:'Mythic Test NFT', attributes:[{ trait_type:'Rarity', value:'Mythic' }] },
        price:0.7, currency:'SOL'
      },
      {
        token:{ id:'22222222222222222222222222222222', name:'Legendary Near Floor', attributes:[{ trait_type:'Rarity', value:'Legendary' }] },
        price:1.05, currency:'SOL'
      },
      {
        token:{ id:'33333333333333333333333333333333', name:'Overpriced Legendary', attributes:[{ trait_type:'Rarity', value:'Legendary' }] },
        price:3, currency:'SOL'
      },
      {
        token:{ id:'55555555555555555555555555555555', name:'False Bargain Legendary', attributes:[{ trait_type:'Rarity', value:'Legendary' }] },
        price:2.4, currency:'SOL'
      }
    ] };
    if (path.endsWith('/activities')) return { activities:[
      {
        type:'buyNow', time:new Date(Date.now()-3600000).toISOString(), price:1.4, currency:'SOL',
        token:{ id:mint, attributes:[{ trait_type:'Rarity', value:'Mythic' }] }
      },
      {
        type:'buyNow', time:new Date(Date.now()-2*24*3600000).toISOString(), price:3, currency:'SOL',
        token:{ id:'44444444444444444444444444444444', attributes:[{ trait_type:'Rarity', value:'Legendary' }] }
      }
    ] };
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
  const result=await scanner.scan({minPrice:0.5,maxPrice:4});
  assert.equal(result.count,2,'near-floor Legendary and discounted Mythic should qualify; listings above 110% of collection floor must not');
  const mythic=result.items.find(item=>item.rarity==='Mythic');
  const nearFloorLegendary=result.items.find(item=>item.name==='Legendary Near Floor');
  assert.ok(mythic);
  assert.ok(nearFloorLegendary);
  assert.equal(nearFloorLegendary.price,1.05);
  assert.equal(result.items.some(item=>item.name==='False Bargain Legendary'),false,
    'a listing discounted against a high trait floor must still be excluded when it exceeds 110% of collection floor');
  assert.equal(nearFloorLegendary.premiumSalePrice,3);
  assert.equal(nearFloorLegendary.premiumSaleMultiple,3);
  assert.equal(nearFloorLegendary.opportunityReason,'Recent premium sale in this rarity; listing is within 10% of collection floor');
  assert.equal(mythic.lastSalePrice,1.4);
  assert.equal(mythic.traitFloor,1.2);
  assert.equal(mythic.price,0.7);
  assert.ok(mythic.opportunityScore>0);
  assert.equal(calls.filter(call=>call.path.endsWith('/attributes')).length,1);
  assert.equal(calls.filter(call=>call.path.endsWith('/listings')).length,1);
  assert.equal(calls.filter(call=>call.path.endsWith('/activities')).length,1);

  const countAfterFirstScan=calls.length;
  await scanner.scan({minPrice:0.5,maxPrice:1});
  assert.equal(calls.length,countAfterFirstScan,'cached source data should avoid repeat upstream requests inside cache TTL');
});
