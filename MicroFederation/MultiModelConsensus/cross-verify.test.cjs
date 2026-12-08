'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { computeConsensus, extractCanonical } = require('./cross-verify.cjs');

test('requires agreement from two independent model families', () => {
  const result = computeConsensus([
    { status: 'ok', family: 'qwen2', model: 'qwen', canonical: '703' },
    { status: 'ok', family: 'llama', model: 'llama', canonical: '703' }
  ]);
  assert.equal(result.status, 'consensus');
  assert.equal(result.answer, '703');
  assert.equal(result.winningFamilies, 2);
});

test('duplicate family cannot create a second independent vote', () => {
  const result = computeConsensus([
    { status: 'ok', family: 'llama', model: 'llama-base', canonical: '703' },
    { status: 'ok', family: 'llama', model: 'heavenzfire-alias', canonical: '703' }
  ]);
  assert.equal(result.status, 'insufficient_independent_agreement');
  assert.equal(result.answer, null);
});

test('disagreement does not manufacture a majority', () => {
  const result = computeConsensus([
    { status: 'ok', family: 'qwen2', canonical: '703' },
    { status: 'ok', family: 'llama', canonical: '704' },
    { status: 'error', family: 'gemma3', canonical: null }
  ]);
  assert.equal(result.status, 'insufficient_independent_agreement');
  assert.equal(result.answer, null);
});

test('expected-value extraction only accepts a matching answer', () => {
  assert.equal(extractCanonical('19 multiplied by 37 is 703.', { expected: '703' }), '703');
  assert.equal(extractCanonical('The answer is 704.', { expected: '703' }), null);
});

test('pattern extraction returns a captured canonical value', () => {
  assert.equal(extractCanonical('Result: 703 units', { pattern: 'Result:\\s*(\\d+)' }), '703');
});
test('successful but incorrect model output is counted as a response, not a vote', () => {
  const result = computeConsensus([
    { status: 'ok', family: 'qwen2', canonical: null },
    { status: 'error', family: 'llama', canonical: null }
  ]);
  assert.equal(result.independentFamiliesResponded, 1);
  assert.equal(result.unmatchedResponses, 1);
  assert.equal(result.status, 'insufficient_independent_agreement');
});