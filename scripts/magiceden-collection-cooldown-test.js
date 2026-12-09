'use strict';

const assert = require('node:assert/strict');
const { recordCollectionCooldownSkip } = require('../magiceden-collection-cooldown');

function createScanner() {
  return {
    cooldownSkips: 0,
    scanMetrics: [],
    activityOffsets: new Map([['cigr', 200]])
  };
}

function run() {
  const scanner = createScanner();
  const scanTimes = new Map([['cigr', 100000]]);

  assert.equal(recordCollectionCooldownSkip({
    scanner, scanTimes, scanKey: 'cigr', symbol: 'CIGR',
    hotScan: false, now: 144999
  }), true);
  assert.equal(scanner.cooldownSkips, 1);
  assert.deepEqual(scanner.scanMetrics[0], {
    symbol: 'CIGR',
    mode: 'backfill',
    attemptedAt: new Date(144999).toISOString(),
    lastFetchAt: new Date(100000).toISOString(),
    offset: 200,
    skipped: true,
    skipReason: '45s collection cooldown',
    success: null,
    rawRows: 0,
    recognizedSaleRows: 0
  });

  assert.equal(recordCollectionCooldownSkip({
    scanner, scanTimes, scanKey: 'cigr', symbol: 'CIGR',
    hotScan: true, now: 145000
  }), false, 'a scan at exactly 45 seconds must not be marked as skipped');
  assert.equal(scanner.cooldownSkips, 1);
  assert.equal(scanner.scanMetrics.length, 1);

  for (let i = 0; i < 101; i++) {
    recordCollectionCooldownSkip({
      scanner, scanTimes, scanKey: 'cigr', symbol: 'CIGR',
      hotScan: true, now: 100001 + i
    });
  }
  assert.equal(scanner.cooldownSkips, 102);
  assert.equal(scanner.scanMetrics.length, 100, 'diagnostic history must remain bounded');
  assert.equal(scanner.scanMetrics.at(-1).mode, 'hot');

  process.stdout.write('Magic Eden collection cooldown diagnostics tests passed\\n');
}

run();
