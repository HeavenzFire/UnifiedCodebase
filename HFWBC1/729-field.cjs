'use strict';

const DIMENSIONS = 6;
const RADIX = 3;
const STATE_COUNT = RADIX ** DIMENSIONS;
const BITS_PER_STATE = 10;
const MAX_STATE = STATE_COUNT - 1;

function assertStateIndex(value) {
  if (!Number.isInteger(value) || value < 0 || value > MAX_STATE) {
    throw new RangeError(`state index must be an integer in [0, ${MAX_STATE}]`);
  }
}

function tritsToIndex(trits) {
  if (!Array.isArray(trits) || trits.length !== DIMENSIONS) {
    throw new TypeError(`state must contain exactly ${DIMENSIONS} trits`);
  }
  let index = 0;
  for (const trit of trits) {
    if (!Number.isInteger(trit) || trit < 0 || trit >= RADIX) {
      throw new RangeError('each trit must be an integer in [0, 2]');
    }
    index = index * RADIX + trit;
  }
  return index;
}

function indexToTrits(index) {
  assertStateIndex(index);
  const trits = new Array(DIMENSIONS);
  let remainder = index;
  for (let i = DIMENSIONS - 1; i >= 0; i -= 1) {
    trits[i] = remainder % RADIX;
    remainder = Math.floor(remainder / RADIX);
  }
  return trits;
}

function packIndices(indices) {
  if (!Array.isArray(indices)) {
    throw new TypeError('indices must be an array');
  }
  const bitLength = indices.length * BITS_PER_STATE;
  if (!Number.isSafeInteger(bitLength)) {
    throw new RangeError('state stream is too large to frame safely');
  }
  const output = Buffer.alloc(Math.ceil(bitLength / 8));
  for (let i = 0; i < indices.length; i += 1) {
    const value = indices[i];
    assertStateIndex(value);
    const start = i * BITS_PER_STATE;
    for (let bit = 0; bit < BITS_PER_STATE; bit += 1) {
      if ((value & (1 << bit)) !== 0) {
        const position = start + bit;
        output[position >>> 3] |= 1 << (position & 7);
      }
    }
  }
  return output;
}

function unpackIndices(input, count) {
  if (!(Buffer.isBuffer(input) || input instanceof Uint8Array)) {
    throw new TypeError('input must be a Buffer or Uint8Array');
  }
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new RangeError('count must be a non-negative safe integer');
  }
  const bitLength = count * BITS_PER_STATE;
  if (!Number.isSafeInteger(bitLength)) {
    throw new RangeError('declared state count is too large to frame safely');
  }
  const expectedBytes = Math.ceil(bitLength / 8);
  if (input.byteLength !== expectedBytes) {
    throw new RangeError('packed byte length does not match declared state count');
  }

  const remainder = bitLength & 7;
  if (remainder !== 0 && input.length > 0) {
    const paddingMask = (0xff << remainder) & 0xff;
    if ((input[input.length - 1] & paddingMask) !== 0) {
      throw new RangeError('non-zero padding bits are not canonical');
    }
  }

  const result = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const start = i * BITS_PER_STATE;
    let value = 0;
    for (let bit = 0; bit < BITS_PER_STATE; bit += 1) {
      const position = start + bit;
      const set = (input[position >>> 3] >>> (position & 7)) & 1;
      value |= set << bit;
    }
    if (value > MAX_STATE) {
      throw new RangeError('packed symbol is outside the 729-state alphabet');
    }
    result[i] = value;
  }
  return result;
}

function encodeTritStates(states) {
  if (!Array.isArray(states)) {
    throw new TypeError('states must be an array');
  }
  return packIndices(states.map(tritsToIndex));
}

function decodeTritStates(packed, count) {
  return unpackIndices(packed, count).map(indexToTrits);
}

module.exports = Object.freeze({
  DIMENSIONS,
  RADIX,
  STATE_COUNT,
  BITS_PER_STATE,
  tritsToIndex,
  indexToTrits,
  packIndices,
  unpackIndices,
  encodeTritStates,
  decodeTritStates
});
