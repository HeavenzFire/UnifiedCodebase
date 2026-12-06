# 963 → 369 → 729 Pipeline v0.1

A reproducible reversible pipeline using the proposed numbers as protocol parameters.

1. **369 mirror/input:** DEFLATE-raw compresses input, then bytes are reversed within fixed 369-byte blocks. Reversible permutation, not encryption.
2. **729 field/core:** each compressed byte maps to state index 0–255 in the 729-state alphabet and is packed at 10 bits per symbol.
3. **963 carrier/output:** packed bytes are framed in payload chunks of at most 963 bytes. Header carries version, parameters, original/compressed lengths, frame count, and SHA-256 of the source.

Decoder reverses all stages and verifies source length and SHA-256. Output size is measured including header and frame overhead.

## Security boundary
SHA-256 detects corruption only when the expected digest is trusted. It does not authenticate the sender; an attacker can replace both payload and digest. Use a keyed MAC or digital signature for authenticity. The mirror stage is not encryption.

## Compression boundary
DEFLATE is the actual compressor. The 369 permutation is size-neutral. The 729 stage packs byte symbols into 10 bits and therefore expands the compressed stream by about 25% before carrier overhead. The pipeline may be larger than DEFLATE alone or other codecs. No 2.6:1 or 1:729 claim is made. Metrics report source, DEFLATE, field, and total wire bytes.

The synthetic ratios previously supplied are not independently verified without the original generator, corpus, and baseline.
