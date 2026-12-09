'use strict';

function recordCollectionCooldownSkip({
  scanner, scanTimes, scanKey, symbol, hotScan, now = Date.now()
}) {
  const lastFetchAt = scanTimes.get(scanKey) || 0;
  if (now - lastFetchAt >= 45000) return false;

  scanner.cooldownSkips = Number(scanner.cooldownSkips || 0) + 1;
  scanner.scanMetrics.push({
    symbol,
    mode: hotScan ? 'hot' : 'backfill',
    attemptedAt: new Date(now).toISOString(),
    lastFetchAt: new Date(lastFetchAt).toISOString(),
    offset: scanner.activityOffsets.get(scanKey) || 0,
    skipped: true,
    skipReason: '45s collection cooldown',
    success: null,
    rawRows: 0,
    recognizedSaleRows: 0
  });
  if (scanner.scanMetrics.length > 100) scanner.scanMetrics.shift();
  return true;
}

module.exports = { recordCollectionCooldownSkip };
