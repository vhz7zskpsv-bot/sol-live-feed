'use strict';
const assert = require('node:assert/strict');
const { createTensorSalesObserver, decodeTensorTransaction, PROGRAMS } = require('../tensor-sales-observer');

assert.equal(PROGRAMS.length, 3); // TCOMP, Tensor AMM, and legacy Tensor Swap subscriptions
assert.deepEqual(decodeTensorTransaction(null, 'sig'), []);
assert.deepEqual(decodeTensorTransaction({ meta: { err: { InstructionError: [0, 'failed'] } } }, 'sig'), []);
assert.deepEqual(decodeTensorTransaction({
  transaction: { message: { instructions: [] } },
  meta: { err: null, innerInstructions: [], preTokenBalances: [], postTokenBalances: [] }
}, 'sig'), []);

const observer = createTensorSalesObserver({ providers: [] });
assert.equal(observer.getStatus().enabled, false);
assert.deepEqual(observer.getSales(15), []);
assert.equal(observer.getStatus().salesRetained, 0);
observer.start();
assert.equal(observer.getStatus().running, false);
observer.stop();

console.log('Tensor observer unit checks passed.');
