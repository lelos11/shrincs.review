---
id: "COD-bdk-hashcover-counters"
type: "code-location"
title: "bdk-hashcover SHRINCS counter recovery scan and shared-key privacy"
summary: "highest_used_counter and input_counter in src/p2mr/counters.rs scanning Wallet::tx_graph() for spends of wallet outputs (commits 50057187, b90fc8a7), multi_mr blind spots, and shared-SHRINCS linkability."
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
    path: "src/p2mr/counters.rs"
    blob: "47da9d21fd834a4624e2ce192a37ab0a998ae2b3"
    lines: "1-69"
    symbol: "highest_used_counter; input_counter"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/src/p2mr/counters.rs"
links:
  - type: "part-of"
    target: "IMP-bdk-hashcover"
  - type: "depends-on"
    target: "COD-bdk-hashcover-state"
license: "MIT"
---

# bdk-hashcover SHRINCS counter recovery scan and shared-key privacy

Covers `src/p2mr/counters.rs` (including BullishNode's PR #1 fixes `50057187` and `b90fc8a7`), wallet-wide shared SHRINCS key privacy implications, and recovery invariants against unconfirmed/conflicting `tx_graph` data.
