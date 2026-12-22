'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const field = require('./729-field.cjs');

test('the field contains exactly 3^6 = 729 states', () => {
  assert.equal(field.STATE_COUNT, 729);
  assert.equal(field.DIMENSIONS, 6);
  assert.equal(field.RADIX, 3);
});

test('all 729 six-trit states map bijectively to indices 0..728', () => {
  const seen = new Set();
  for (let index = 0; index < field.STATE_COUNT; index += 1) {
    const trits = field.indexToTrits(index);
    assert.equal(trits.length, 6);
    assert.ok(trits.every((trit) => trit >= 0 && trit <= 2));
    assert.equal(field.tritsToIndex(trits), index);
    seen.add(field.tritsToIndex(trits));
  }
  assert.equal(seen.size, 729);
});

test('10-bit packed indices round-trip every lattice state', () => {
  const indices = Array.from({ length: 729 }, (_, index) => index);
  const packed = field.packIndices(indices);
  assert.equal(packed.length, Math.ceil((729 * 10) / 8));
  assert.deepEqual(field.unpackIndices(packed, indices.length), indices);
});

test('six-trit state streams round-trip exactly', () => {
  const states = Array.from({ length: 729 }, (_, index) => field.indexToTrits(index));
  const packed = field.encodeTritStates(states);
  assert.deepEqual(field.decodeTritStates(packed, states.length), states);
});

test('rejects malformed trits and out-of-range state indices', () => {
  assert.throws(() => field.tritsToIndex([0, 0, 0, 0, 0]), /exactly 6/);
  assert.throws(() => field.tritsToIndex([0, 0, 0, 0, 0, 3]), /trit/);
  assert.throws(() => field.indexToTrits(729), /state index/);
  assert.throws(() => field.packIndices([0, 729]), /state index/);
});

test('rejects invalid lengths, impossible symbols, and non-canonical padding', () => {
  assert.throws(() => field.unpackIndices(Buffer.alloc(1), 1), /byte length/);
  assert.throws(() => field.unpackIndices(Buffer.alloc(0), -1), /count/);
  assert.throws(() => field.unpackIndices(Buffer.alloc(0), Number.MAX_SAFE_INTEGER), /too large/);

  // 1023 is representable in ten bits but is not in the 729-state alphabet.
  assert.throws(() => field.unpackIndices(Buffer.from([0xff, 0x03]), 1), /729-state alphabet/);

  // One symbol occupies ten bits; the six high padding bits must be zero.
  assert.throws(() => field.unpackIndices(Buffer.from([0x00, 0xfc]), 1), /padding/);
});

test('empty stream has a canonical zero-byte representation', () => {
  assert.deepEqual(field.packIndices([]), Buffer.alloc(0));
  assert.deepEqual(field.unpackIndices(Buffer.alloc(0), 0), []);
});
