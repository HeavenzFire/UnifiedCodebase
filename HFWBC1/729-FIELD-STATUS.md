# 729 Compression Field — v0.1 engineering status

## Definition

The field is a six-dimensional ternary state space:

- Dimensions: 6
- States per dimension: 3
- Total states: 3^6 = 729
- Canonical state index: integer 0 through 728
- Fixed-width packed representation: 10 bits per state

The six trits are interpreted as a base-3 numeral, most-significant trit first. The packed stream stores each canonical index in ten bits, least-significant bit first within the byte stream. Decoders require the declared state count, reject indices 729–1023, require exact byte length, and reject non-zero trailing padding.

## What v0.1 implements

- Exhaustive bijection between all 729 six-trit states and indices 0–728.
- Reversible fixed-width 10-bit packing and unpacking for streams of state indices.
- Canonical framing checks for declared count, byte length, out-of-alphabet symbols, and padding.
- Deterministic Node.js tests that exhaustively enumerate the full state space.

## What this does not prove

This is a compact representation of a bounded 729-symbol alphabet. It is not yet a general-purpose entropy codec, predictive state compressor, HFWBC1 v3.1 decoder, or a measured 1:729 compression system.

Ten-bit packing can reduce storage relative to a two-byte-per-symbol representation (before framing overhead), but it does not establish an improvement over byte-oriented, bit-packed, or entropy-coded baselines. It also does not prove that arbitrary input data can be reduced by a factor of 729. Compression depends on the actual source distribution, model cost, framing, and decoder reconstruction.

## Required next evidence gates

1. Recover the normative HFWBC1 v3.0/v3.1 specification: M1/M2 schemas, predictor ordering, frequency model, rANS state semantics, exact wire format, CRC coverage, and amortization rules.
2. Recover the exact source corpus and baseline bytes with SHA-256 provenance.
3. Implement encoder and decoder against the normative schema; do not infer missing fields from synthetic fixtures.
4. Measure total wire bytes including model, framing, checksums, and metadata.
5. Verify exact round-trip reconstruction across fixed fixtures, randomized inputs, malformed frames, and cross-version tests.
6. Compare against established codecs on the same corpus and hardware. Report per-corpus results, median/IQR runtime, peak memory, and model amortization.
7. Treat 1:729 as an unverified research target until measured on a named corpus with a reproducible command and independent reproduction.

## Run tests

```powershell
node --test .\\HFWBC1\\729-field.test.cjs
```

The v0.1 test suite uses only Node.js built-ins. No network access, external service, device capture, or production deployment is required.
