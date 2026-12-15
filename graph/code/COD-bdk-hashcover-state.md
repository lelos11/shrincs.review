---
id: "COD-bdk-hashcover-state"
type: "code-location"
title: "bdk-hashcover SHRINCS StateStore, FileStateStore, and ShrincsSigner"
summary: "Stateful/stateless SHRINCS signing wrapper (src/shrincs/{mod,signer,state}.rs): versioned key-bound checksummed state files, lock-free exhaustion markers, store-then-sign reservation, and seed_from_xprv."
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
    path: "src/shrincs/state.rs"
    blob: "783e56d97bda13495722319a70db2b6bd71c3b44"
    lines: "1-831"
    symbol: "KeyState; StateStore; MemoryStateStore; FileStateStore"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/src/shrincs/state.rs"
  - pin: "PIN-EXT-ext-bdk-hashcover"
    path: "src/shrincs/signer.rs"
    blob: "ddd13dd77816c4d6c32c3c3f2e3673d2ff87fc94"
    lines: "1-200"
    symbol: "ShrincsSigner; SignError"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/src/shrincs/signer.rs"
  - pin: "PIN-EXT-ext-bdk-hashcover"
    path: "src/shrincs/mod.rs"
    blob: "e8a2f39d5970e853f9fe0af1c01571abc32d5450"
    lines: "1-140"
    symbol: "seed_from_xprv; counter_of"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/src/shrincs/mod.rs"
links:
  - type: "part-of"
    target: "IMP-bdk-hashcover"
  - type: "implements"
    target: "SPC-on-managing-state"
license: "MIT"
---

# bdk-hashcover SHRINCS StateStore, FileStateStore, and ShrincsSigner

Covers `src/shrincs/state.rs`, `src/shrincs/signer.rs`, and `src/shrincs/mod.rs` introduced by BullishNode (including commits `3406043b`, `928bb6b6`, `c0ab3782`, and `30a15c69`).
