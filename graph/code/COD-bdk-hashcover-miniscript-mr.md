---
id: "COD-bdk-hashcover-miniscript-mr"
type: "code-location"
title: "bdk-hashcover patched rust-miniscript mr() descriptor, PSBT updater, and finalizer"
summary: "Pinned miniscript branch (6db34cb1) adding Descriptor::Mr, MrLeaf (pk_mr/multi_mr), Satisfier::lookup_mr_sig, PSBT proprietary leaf/sig plumbing, weight math, Liftable, and plan_satisfaction."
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
  - pin: "PIN-EXT-ext-bdk-hashcover-miniscript"
    path: "src/descriptor/mr.rs"
    blob: "26423bdf503998c78cc81c722f538729c380d0ab"
    lines: "1-1864"
    symbol: "Mr; MrTree; MrLeaf; MrKey; ShrincsPk"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/6db34cb14f8b40e9a9603f52b5036f554a472d39/src/descriptor/mr.rs"
  - pin: "PIN-EXT-ext-bdk-hashcover-miniscript"
    path: "src/psbt/mod.rs"
    blob: "f6ef8a3ee0c8d2f4f2f8cff948d0d48e801d9021"
    symbol: "PsbtInputSatisfier::lookup_mr_sig; update_item_with_descriptor_helper"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/6db34cb14f8b40e9a9603f52b5036f554a472d39/src/psbt/mod.rs"
  - pin: "PIN-EXT-ext-bdk-hashcover-miniscript"
    path: "src/psbt/finalizer.rs"
    blob: "03da40bd8f8f53e1800aa24c088d33eddb74cf58"
    symbol: "construct_mr_witness; mr_spend_commitment_check; finalize_input_helper"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/6db34cb14f8b40e9a9603f52b5036f554a472d39/src/psbt/finalizer.rs"
links:
  - type: "part-of"
    target: "IMP-bdk-hashcover"
license: "MIT"
---

# bdk-hashcover patched rust-miniscript mr() descriptor, PSBT updater, and finalizer

Covers BullishNode's 3 commits (`108dca89`, `1e71630d`, `6db34cb1`) on the `miniscript` branch pinned via `[patch.crates-io]` in `Cargo.toml`.
