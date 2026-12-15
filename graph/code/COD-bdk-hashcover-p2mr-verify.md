---
id: "COD-bdk-hashcover-p2mr-verify"
type: "code-location"
title: "bdk-hashcover P2MR spend verification, sigops budget, and consensus checks"
summary: "Local P2MR transaction and finalized PSBT verification (verify_p2mr_input, verify_finalized_psbt_input, check_signature, split_sig_and_sighash) in src/p2mr/mod.rs, including stack limits, annex checks, and validation-weight accounting."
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
    lines: "431-798"
    symbol: "split_sig_and_sighash; check_signature; verify_p2mr_input; verify_finalized_psbt_input"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/src/p2mr/mod.rs#L431-L798"
links:
  - type: "part-of"
    target: "IMP-bdk-hashcover"
license: "MIT"
---

# bdk-hashcover P2MR spend verification, sigops budget, and consensus checks

Covers `verify_p2mr_input`, `verify_finalized_psbt_input`, signature encoding/sighash parsing, 520-byte stack limits, validation-weight budgets, and BIP 360 / Hashcover node verification parity in `src/p2mr/mod.rs`.
