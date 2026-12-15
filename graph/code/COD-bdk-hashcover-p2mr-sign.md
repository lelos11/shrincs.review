---
id: "COD-bdk-hashcover-p2mr-sign"
type: "code-location"
title: "bdk-hashcover P2MR sighash, PSBT signing, and wallet descriptor helpers"
summary: "P2MR descriptor builders (wallet_descriptor, wallet_descriptors), p2mr_sighash key-version patching, psbt_prevouts resolution, and sign_ecc / sign_ecc_xpriv / sign_shrincs PSBT signing loops in src/p2mr/mod.rs."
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
    lines: "1-430"
    symbol: "wallet_descriptor; wallet_descriptors; p2mr_sighash; sign_ecc; sign_ecc_xpriv; sign_shrincs"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/src/p2mr/mod.rs#L1-L430"
links:
  - type: "part-of"
    target: "IMP-bdk-hashcover"
license: "MIT"
---

# bdk-hashcover P2MR sighash, PSBT signing, and wallet descriptor helpers

Covers descriptor construction, Taproot/P2MR sighash computation, PSBT prevout extraction, and ECC/SHRINCS PSBT signing in `src/p2mr/mod.rs`.
