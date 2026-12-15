---
id: "COD-bdk-hashcover-tests-parity"
type: "code-location"
title: "bdk-hashcover differential parity, test vectors, no_std, and workspace patching"
summary: "Differential parity against PIN-R4-net-wallet / PIN-R4-bip / PIN-R4-net-node, BIP 360 & Hashcover test suites (tests/p2mr*.rs, tests/bip360_vectors.rs, crates/shrincs/tests/node_vectors.rs), no_std surface, and Cargo.toml workspace patching."
authors: [6456095]
agent:
  tool: "antigravity"
  model: "gemini-4-neon"
  autonomy: "supervised"
  operator_reviewed: true
  guardrail_encountered: false
  protocol_version: "0.3.6"
created: "2026-12-15"
updated: "2026-12-15"
baseline: "R4"
pins:
  - pin: "PIN-EXT-ext-bdk-hashcover"
    path: "Cargo.toml"
    blob: "09b514c206255d94d9979b34e476953d8351efb8"
    symbol: "workspace; patch.crates-io"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/Cargo.toml"
  - pin: "PIN-EXT-ext-bdk-hashcover"
    path: "tests/p2mr.rs"
    blob: "da2663c1c8abcc929ddecd4b4017f2428228d4e5"
    symbol: "P2MR integration tests"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/tests/p2mr.rs"
  - pin: "PIN-EXT-ext-bdk-hashcover"
    path: "tests/bip360_vectors.rs"
    blob: "be42de8b516c83092b5606eb0d24839568a138a1"
    symbol: "BIP 360 vector harness"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/tests/bip360_vectors.rs"
  - pin: "PIN-EXT-ext-bdk-hashcover"
    path: "crates/shrincs/tests/node_vectors.rs"
    blob: "2eee6bbf065b3ca438b403ae92d055d9098eabe5"
    symbol: "Hashcover node SHRINCS vector tests"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/crates/shrincs/tests/node_vectors.rs"
links:
  - type: "part-of"
    target: "IMP-bdk-hashcover"
license: "MIT"
---

# bdk-hashcover differential parity, test vectors, no_std, and workspace patching

Covers differential parity between `SatoshiPortal/bdk-hashcover` and `shrincsnet/bdk-dev` / `SHRINCS/shrincs-bip` / `shrincsnet/bitcoin-dev`, workspace `[patch.crates-io]` transitive effects, `no_std` compilation boundaries, and test coverage gaps across `tests/p2mr*.rs` and `tests/bip360_vectors.rs`.
