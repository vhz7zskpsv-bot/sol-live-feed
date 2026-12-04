'use strict';

// Manual-only rare NFT opportunity scan. This module never starts a timer or background worker.
function createRareFloorScanner({ magicEdenGet, getRecentSales, findListingRows, marketPriceSol }) {
  const MAX_COLLECTIONS_PER_SCAN = 15;
  const MIN_OPPORTUNITY_DISCOUNT_PCT = 15;
  const COMPARABLE_SALE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
  const PREMIUM_SALE_MULTIPLE = 1.5;
  const NEAR_COLLECTION_FLOOR_MAX_MULTIPLE = 1.10;
  const ATTRIBUTE_CACHE_MS = 6 * 60 * 60 * 1000;
  const LISTING_CACHE_MS = 30 * 1000;
  const ACTIVITY_CACHE_MS = 60 * 1000;
  const attributeCache = new Map();
  const listingCache = new Map();
  const activityCache = new Map();
  const history = [];
  let inFlight = null;
  let inFlightKey = null;

  function rowsFromAttributes(payload) {
    const root = payload && typeof payload === 'object' ? (payload.results || payload.data || payload) : {};
    const entries = Array.isArray(root) ? root : [root];
    return entries.flatMap(entry => {
      const rows = entry?.availableAttributes || entry?.available_attributes ||
        entry?.attributes || entry?.traits || [];
      if (!Array.isArray(rows)) return [];
      return rows.map(row => {
        const attr = row?.attribute && typeof row.attribute === 'object' ? row.attribute : row;
        return {
          traitType: String(attr?.trait_type ?? attr?.traitType ?? attr?.key ?? '').trim(),
          value: String(attr?.value ?? '').trim(),
          count: Number(row?.count ?? row?.total ?? 0) || 0,
          floor: Number(row?.floor ?? row?.floorPrice ?? row?.floor_price ?? NaN)
        };
      }).filter(row => row.traitType && row.value);
    });
  }

  function isRarityValue(row) {
    const value = row.value.toLowerCase();
    const type = row.traitType.toLowerCase();
    return /^(mythic|legendary)$/.test(value) ||
      ((/rarity|tier|rank|class/.test(type)) && /\b(mythic|legendary)\b/.test(value));
  }

  function rarityLabel(value) {
    const lower = String(value || '').toLowerCase();
    if (lower.includes('mythic')) return 'Mythic';
    if (lower.includes('legendary')) return 'Legendary';
    return null;
  }

  function tokenOf(row) {
    return row?.token || row?.nft || row?.item || row?.asset || row || {};
  }

  function attributesOf(row) {
    const token = tokenOf(row);
    const attrs = token?.attributes || row?.attributes || token?.metadata?.attributes || [];
    return Array.isArray(attrs) ? attrs.map(attr => ({
      traitType: String(attr?.trait_type ?? attr?.traitType ?? attr?.attribute ?? '').trim(),
      value: String(attr?.value ?? '').trim()
    })) : [];
  }

  function mintOf(row) {
    const token = tokenOf(row);
    const mint = row?.tokenMint || row?.token_mint || row?.mint || row?.mintAddress ||
      token?.tokenMint || token?.mint || token?.mintAddress || token?.id;
    return typeof mint === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint) ? mint : null;
  }

  function isSale(row) {
    const type = String(row?.type || row?.activityType || row?.activity_type || row?.txType || '').toLowerCase().replace(/[^a-z]/g, '');
    if (!type) return Boolean(row?.buyer && row?.seller && (row?.price !== undefined || row?.amount !== undefined));
    return ['buynow','acceptbid','buy','sale','auctionbuy','sold','purchase','purchasesale'].includes(type);
  }

  function timeOf(row) {
    const raw = row?.blockTime ?? row?.block_time ?? row?.time ?? row?.createdAt ?? row?.created_at ?? row?.timestamp ?? null;
    if (raw === null || raw === undefined || raw === '') return null;
    const n = Number(raw);
    const date = Number.isFinite(n) ? new Date(n < 1000000000000 ? n * 1000 : n) : new Date(raw);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }

  function numberOrNull(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  async function cachedGet(cache, key, ttl, path, query) {
    const old = cache.get(key);
    if (old && Date.now() - old.at < ttl) return old.data;
    const data = await magicEdenGet(path, query);
    cache.set(key, { at: Date.now(), data });
    return data;
  }

  function buildCandidates(sales) {
    const map = new Map();
    for (const sale of sales || []) {
      const symbol = String(sale?.collectionSymbol || sale?.collectionMeta?.collectionSymbol || '').trim();
      if (!symbol) continue;
      const key = symbol.toLowerCase();
      const current = map.get(key) || {
        symbol,
        name: sale?.collectionMeta?.name || symbol,
        image: sale?.collectionMeta?.image || null,
        floorPrice: numberOrNull(sale?.collectionMeta?.floorPrice),
        salesCount: 0
      };
      current.salesCount++;
      if (!current.floorPrice) current.floorPrice = numberOrNull(sale?.collectionMeta?.floorPrice);
      if (!current.image) current.image = sale?.collectionMeta?.image || null;
      map.set(key, current);
    }
    return [...map.values()].sort((a,b) => b.salesCount - a.salesCount).slice(0, MAX_COLLECTIONS_PER_SCAN);
  }

  async function scanCollection(collection, minPrice, maxPrice) {
    const symbol = collection.symbol;
    const attributesPayload = await cachedGet(attributeCache, symbol.toLowerCase(), ATTRIBUTE_CACHE_MS,
      '/collections/' + encodeURIComponent(symbol) + '/attributes');
    const rarityRows = rowsFromAttributes(attributesPayload).filter(isRarityValue);
    if (!rarityRows.length) return [];

    const groups = new Map();
    for (const row of rarityRows) {
      const key = row.traitType;
      if (!groups.has(key)) groups.set(key, []);
      if (!groups.get(key).some(x => x.value.toLowerCase() === row.value.toLowerCase())) groups.get(key).push(row);
    }

    const listings = [];
    for (const [traitType, values] of groups) {
      const cacheKey = symbol.toLowerCase() + ':' + traitType.toLowerCase() + ':' +
        values.map(x => x.value.toLowerCase()).sort().join(',');
      const query = { offset:0, limit:100, sort:'listPrice', sort_direction:'asc', listingAggMode:true,
        attributes:JSON.stringify([values.map(x => ({ traitType, value:x.value }))]) };
      const payload = await cachedGet(listingCache, cacheKey, LISTING_CACHE_MS,
        '/collections/' + encodeURIComponent(symbol) + '/listings', query);
      for (const row of findListingRows(payload)) {
        const price = marketPriceSol(row, 'listing');
        if (price === null || price < minPrice || price > maxPrice) continue;
        const token = tokenOf(row);
        const attrs = attributesOf(row);
        let matched = attrs.find(attr => attr.traitType.toLowerCase() === traitType.toLowerCase() &&
          values.some(value => value.value.toLowerCase() === attr.value.toLowerCase()));
        if (!matched && values.length === 1) matched = { traitType, value:values[0].value };
        if (!matched) continue;
        const rarity = values.find(value => value.value.toLowerCase() === matched.value.toLowerCase()) || values[0];
        const mint = mintOf(row);
        if (!mint) continue;
        listings.push({
          mint, symbol, collectionName:collection.name, collectionImage:collection.image,
          name:token?.name || token?.title || row?.name || row?.title || 'Solana NFT',
          image:token?.image || token?.imageUrl || token?.imageURI || row?.image || row?.imageUrl || null,
          price, rarity:rarityLabel(rarity.value), traitType, traitValue:rarity.value,
          traitFloor:numberOrNull(rarity.floor), collectionFloor:collection.floorPrice,
          url:'https://magiceden.io/item-details/' + encodeURIComponent(mint)
        });
      }
    }

    if (!listings.length) return [];
    const activitiesKey = symbol.toLowerCase();
    const activityPayload = await cachedGet(activityCache, activitiesKey, ACTIVITY_CACHE_MS,
      '/collections/' + encodeURIComponent(symbol) + '/activities', { offset:0, limit:100 });
    const activityRows = findListingRows(activityPayload).filter(isSale);
    const lastSales = new Map();
    for (const row of activityRows) {
      const attrs = attributesOf(row);
      const price = marketPriceSol(row, 'listing');
      const time = timeOf(row);
      if (price === null || !time) continue;
      for (const rarity of rarityRows) {
        const matches = attrs.some(attr => attr.traitType.toLowerCase() === rarity.traitType.toLowerCase() &&
          attr.value.toLowerCase() === rarity.value.toLowerCase());
        if (!matches) continue;
        const key = rarity.traitType.toLowerCase() + ':' + rarity.value.toLowerCase();
        const old = lastSales.get(key) || { latest:null, premium:null };
        const sale = { price, time };
        if (!old.latest || new Date(time) > new Date(old.latest.time)) old.latest = sale;
        if (Date.now() - new Date(time).getTime() <= COMPARABLE_SALE_MAX_AGE_MS &&
            (!old.premium || price > old.premium.price)) old.premium = sale;
        lastSales.set(key, old);
      }
    }

    return listings.map(item => {
      const key = item.traitType.toLowerCase() + ':' + item.traitValue.toLowerCase();
      const saleStats = lastSales.get(key) || null;
      const lastSale = saleStats?.latest &&
        Date.now() - new Date(saleStats.latest.time).getTime() <= COMPARABLE_SALE_MAX_AGE_MS
        ? saleStats.latest : null;
      const premiumSale = saleStats?.premium || null;
      const collectionFloor = numberOrNull(item.collectionFloor);
      const premiumMultiple = premiumSale && collectionFloor
        ? premiumSale.price / collectionFloor : null;
      // A recent premium sale for a rarity is a signal for every NFT in that
      // rarity group, not only the exact mint that previously sold.
      // Hard safety gate: a rare listing must be at or below 110% of the
      // current collection floor. A high trait floor must never make an
      // expensive listing look like a bargain relative to the collection.
      const withinCollectionFloorBand = Boolean(collectionFloor &&
        item.price <= collectionFloor * NEAR_COLLECTION_FLOOR_MAX_MULTIPLE);
      if (!withinCollectionFloorBand) return null;
      const nearFloorPremium = Boolean(premiumSale && premiumMultiple >= PREMIUM_SALE_MULTIPLE);
      const references = [item.traitFloor, lastSale?.price]
        .filter(value => Number.isFinite(value) && value > 0);
      const referencePrice = references.length ? Math.min(...references) : null;
      const discountPct = referencePrice ? ((referencePrice - item.price) / referencePrice) * 100 : null;
      const discounted = discountPct !== null && discountPct >= MIN_OPPORTUNITY_DISCOUNT_PCT;
      if (!nearFloorPremium && !discounted) return null;
      let score = nearFloorPremium
        ? Math.max(65, Math.min(100, 65 + (premiumMultiple - PREMIUM_SALE_MULTIPLE) * 10))
        : Math.max(0, Math.min(100, 48 + discountPct * 1.35));
      if (lastSale && Date.now() - new Date(lastSale.time).getTime() <= 7 * 24 * 60 * 60 * 1000) score = Math.min(100, score + 6);
      return { ...item, lastSalePrice:lastSale?.price ?? null, lastSaleAt:lastSale?.time ?? null,
        premiumSalePrice:premiumSale?.price ?? null, premiumSaleAt:premiumSale?.time ?? null,
        premiumSaleMultiple:premiumMultiple === null ? null : Number(premiumMultiple.toFixed(2)),
        referencePrice, discountPct:discountPct === null ? null : Number(discountPct.toFixed(1)),
        opportunityScore:Math.round(score),
        opportunityReason:nearFloorPremium ? 'Recent premium sale in this rarity; listing is within 10% of collection floor' : 'Listing is at least 15% below a comparable rarity reference',
        scoreBasis:nearFloorPremium ? 'Recent rarity premium sale vs current collection floor' :
          (lastSale && item.traitFloor ? 'Lower of trait floor and recent matching sale' :
          (lastSale ? 'Recent matching rarity sale' : 'Trait floor')) };
    }).filter(Boolean);
  }

  async function scan({ minPrice, maxPrice }) {
    const requestKey = String(minPrice) + ':' + String(maxPrice);
    if (inFlight) {
      if (inFlightKey === requestKey) return inFlight;
      throw new Error('A rare floor scan is already running. Please wait for it to finish.');
    }
    inFlightKey = requestKey;
    inFlight = (async () => {
      const cutoff = Date.now() - 24 * 60 * 60 * 1000;
      const recentSales = (getRecentSales() || []).filter(sale => sale?.time && new Date(sale.time).getTime() >= cutoff);
      const candidates = buildCandidates(recentSales);
      const items = [];
      const errors = [];
      for (const collection of candidates) {
        try {
          const found = await scanCollection(collection, minPrice, maxPrice);
          items.push(...found);
        } catch (error) {
          errors.push({ symbol:collection.symbol, error:error.message });
        }
      }
      const unique = [...new Map(items.map(item => [item.mint, item])).values()]
        .sort((a,b) => b.opportunityScore - a.opportunityScore || (b.discountPct || -Infinity) - (a.discountPct || -Infinity));
      const result = {
        scannedAt:new Date().toISOString(), minPrice, maxPrice,
        candidateCollections:candidates.length, collectionLimit:MAX_COLLECTIONS_PER_SCAN,
        items:unique.slice(0, 200), count:unique.length, truncated:unique.length > 200, errors,
        source:'Magic Eden public API + existing 24h sales snapshot',
        note:candidates.length
          ? 'Manual scan only. Coverage is limited to the ' + candidates.length + ' most active collections with sales in the existing 24-hour scanner snapshot (maximum ' + MAX_COLLECTIONS_PER_SCAN + ' per scan). Collections without recent sales are not included to conserve API requests.'
          : 'No collection sales with a resolvable Magic Eden symbol were available in the existing 24-hour scanner snapshot. No rarity/listing requests were made.',
        comparisonNote:'Last matching Mythic/Legendary sale is shown only when Magic Eden activity rows include trait metadata. Otherwise the trait floor is used when available; missing comparisons are left blank, never estimated.'
      };
      history.unshift({ scannedAt:result.scannedAt, minPrice, maxPrice, count:result.count, candidateCollections:result.candidateCollections });
      history.splice(10);
      return result;
    })();
    try { return await inFlight; }
    finally { inFlight = null; inFlightKey = null; }
  }

  return { scan, getHistory:() => history.slice() };
}

module.exports = { createRareFloorScanner };
