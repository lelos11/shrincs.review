---
id: "IMP-bdk-hashcover"
type: "implementation"
title: "SatoshiPortal bdk-hashcover: P2MR & SHRINCS wallet fork"
summary: "External BDK 4.0-alpha fork (SatoshiPortal/bdk-hashcover) introducing Pay-to-Merkle-Root (BIP 360) descriptors, SHRINCS stateful/stateless signing, FileStateStore persistence, and a patched rust-miniscript mr() branch."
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
    path: "src/p2mr/mod.rs"
    blob: "c96086275f1d1e0e6af53d17aea50c12005951c6"
    symbol: "p2mr module"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/src/p2mr/mod.rs"
  - pin: "PIN-EXT-ext-bdk-hashcover"
    path: "src/shrincs/state.rs"
    blob: "783e56d97bda13495722319a70db2b6bd71c3b44"
    symbol: "StateStore; FileStateStore"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/src/shrincs/state.rs"
  - pin: "PIN-EXT-ext-bdk-hashcover-miniscript"
    path: "src/descriptor/mr.rs"
    blob: "26423bdf503998c78cc81c722f538729c380d0ab"
    symbol: "Mr; MrLeaf; MrKey"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/6db34cb14f8b40e9a9603f52b5036f554a472d39/src/descriptor/mr.rs"
links:
  - type: "cites"
    target: "PIN-EXT-ext-bdk-hashcover"
    note: "master branch commit 30a15c6995f0318682f0fbda78baf60ad2d5305c"
  - type: "cites"
    target: "PIN-EXT-ext-bdk-hashcover-miniscript"
    note: "miniscript branch commit 6db34cb14f8b40e9a9603f52b5036f554a472d39 pinned by Cargo.toml"
  - type: "implements"
    target: "SPC-shrincs-md"
    note: "SHRINCS signing and P2MR wallet integration on top of bdk_shrincs"
  - type: "implements"
    target: "SPC-on-managing-state"
    note: "FileStateStore and MemoryStateStore counter reservation before signing"
license: "MIT"
---

# SatoshiPortal bdk-hashcover: P2MR & SHRINCS wallet fork

External campaign target (`campaigns/bdk-hashcover/campaign.yaml`) auditing BullishNode's 11 commits on `master` (`87b2510e..30a15c69`) and 3 commits on the pinned `miniscript` branch (`2a4cdc92..6db34cb1`), along with their impact across `bdk_wallet`, `bdk_chain`, `bdk_tx`, and PSBT/descriptor flows.
