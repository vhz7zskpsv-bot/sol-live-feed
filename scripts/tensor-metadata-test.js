const assert = require('node:assert/strict');
const { normalizeMetadata } = require('../tensor-heating-dumping-radar');

const mint = 'So11111111111111111111111111111111111111112';

const topLevel = normalizeMetadata({
  name: 'LimiPet #405',
  symbol: 'LIMIPETS',
  image: 'https://example.com/405.png',
  collection: { name: 'LimiPets', symbol: 'limipets' }
}, mint);
assert.equal(topLevel.name, 'LimiPet #405');
assert.equal(topLevel.symbol, 'LIMIPETS');
assert.equal(topLevel.collectionName, 'LimiPets');

const nested = normalizeMetadata({
  token: {
    title: 'Nested NFT #509',
    metadata: { symbol: 'NEST' },
    onChainCollection: { name: 'Nested Collection' }
  }
}, mint);
assert.equal(nested.name, 'Nested NFT #509');
assert.equal(nested.symbol, 'NEST');
assert.equal(nested.collectionName, 'Nested Collection');

const dasShape = normalizeMetadata({
  asset: {
    content: {
      metadata: { name: 'DAS Asset #7', symbol: 'DAS' },
      links: { image: 'https://example.com/das.png' }
    },
    grouping: [{ group_key: 'collection', group_value: 'collection-address' }]
  }
}, mint);
assert.equal(dasShape.name, 'DAS Asset #7');
assert.equal(dasShape.image, 'https://example.com/das.png');

const mintAsName = normalizeMetadata({ name: mint, title: mint }, mint);
assert.equal(mintAsName.name, null, 'mint address must not be displayed as NFT name');

console.log('Tensor metadata normalization tests passed (top-level, nested, DAS shape, mint-address rejection).');
