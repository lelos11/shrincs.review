---
id: "COD-bdk-hashcover-wallet-integration"
type: "code-location"
title: "bdk-hashcover Wallet, TxBuilder, DescriptorMeta, and bdk_tx blast radius"
summary: "How BullishNode's P2MR/SHRINCS changes impact existing BDK wallet paths: DescriptorMeta::is_taproot, Wallet::satisfaction_weight, TxBuilder weight overrides, build_fee_bump, Utxo::Foreign, bdk_tx, export, and persistence."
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
    path: "src/wallet/mod.rs"
    blob: "4f5bac55ad034d712456f06d1a67939639d6fc8d"
    symbol: "Wallet::satisfaction_weight; try_finalize_psbt_with; build_fee_bump; complete_transaction"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/src/wallet/mod.rs"
  - pin: "PIN-EXT-ext-bdk-hashcover"
    path: "src/wallet/tx_builder.rs"
    blob: "0441f3529ca2f8b6c01bc56676cd74a7c09ab854"
    symbol: "TxBuilder::shrincs_signature_size; TxBuilder::p2mr_ecc_spend"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/src/wallet/tx_builder.rs"
  - pin: "PIN-EXT-ext-bdk-hashcover"
    path: "src/descriptor/mod.rs"
    blob: "c06a0a7c97daeae2a0b82cdb6bd23ea4d35bacd9"
    symbol: "DescriptorMeta::is_taproot; DescriptorMeta::derive_from_psbt_input"
    permalink: "https://github.com/SatoshiPortal/bdk-hashcover/blob/30a15c6995f0318682f0fbda78baf60ad2d5305c/src/descriptor/mod.rs"
links:
  - type: "part-of"
    target: "IMP-bdk-hashcover"
license: "MIT"
---

# bdk-hashcover Wallet, TxBuilder, DescriptorMeta, and bdk_tx blast radius

Covers the integration boundary between BullishNode's P2MR/SHRINCS additions and the rest of `bdk_wallet`, `bdk_chain`, `bdk_tx`, `Wallet::export`, fee bumping, foreign UTXOs, and dust calculation.
