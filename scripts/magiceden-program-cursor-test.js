'use strict';
const assert = require('node:assert/strict');
const {
  createProgramCursorState, bootstrapProgramCursor, buildProgramSignatureRequest,
  appendProgramSignaturePage, commitProgramCursor
} = require('../magiceden-program-cursor');

const state = createProgramCursorState();
bootstrapProgramCursor(state, [{ signature: 'tip-signature-00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000' }]);
assert.equal(state.bootstrapped, true);
assert.equal(buildProgramSignatureRequest(state, 2).until, state.cursor);

const cursor = state.cursor;
const page1 = [
  { signature: 'new-3', slot: 3 },
  { signature: 'new-2', slot: 2 }
];
let result = appendProgramSignaturePage(state, page1, 'program', 't1', 2);
assert.equal(result.added, 2);
assert.equal(state.scanComplete, false);
assert.deepEqual(state.queue.map(x => x.signature), ['new-2', 'new-3']);
assert.equal(buildProgramSignatureRequest(state, 2).before, 'new-2');

const page2 = [{ signature: 'old-1', slot: 1 }];
result = appendProgramSignaturePage(state, page2, 'program', 't2', 2);
assert.equal(result.scanComplete, true);
assert.deepEqual(state.queue.map(x => x.signature), ['old-1', 'new-2', 'new-3']);
assert.equal(commitProgramCursor(state), false, 'cursor must not advance while transactions remain queued');

state.queue.shift();
assert.equal(commitProgramCursor(state), false);
state.queue.length = 0;
assert.equal(commitProgramCursor(state), true);
assert.equal(state.cursor, 'new-3');
assert.equal(state.pageBefore, null);
assert.equal(state.scanComplete, false);
assert.equal(cursor !== state.cursor, true);

const emptyState = createProgramCursorState();
bootstrapProgramCursor(emptyState, []);
assert.equal(emptyState.bootstrapped, false, 'empty program must retry bootstrap, not crawl all historical signatures');
bootstrapProgramCursor(emptyState, [{ signature: 'start' }]);
assert.equal(appendProgramSignaturePage(emptyState, [], 'program').scanComplete, false);
assert.equal(commitProgramCursor(emptyState), false);
console.log('Magic Eden program cursor tests passed');
