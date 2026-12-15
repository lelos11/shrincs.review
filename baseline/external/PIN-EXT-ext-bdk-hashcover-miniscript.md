---
id: "PIN-EXT-ext-bdk-hashcover-miniscript"
type: "baseline-pin"
title: "External campaign (bdk-hashcover): SatoshiPortal/bdk-hashcover (miniscript)"
summary: "External target SatoshiPortal/bdk-hashcover branch miniscript at commit 6db34cb14f8b for campaign bdk-hashcover (diff from 2a4cdc92)."
key: "ext-bdk-hashcover-miniscript"
baseline: "EXT"
role: "External campaign (bdk-hashcover): SatoshiPortal/bdk-hashcover (miniscript) [BullishNode diffs]"
lane: "as-deployed"
repo: "SatoshiPortal/bdk-hashcover"
branch: "miniscript"
commit: "6db34cb14f8b40e9a9603f52b5036f554a472d39"
object_format: "sha1"
paths:
  "Cargo.toml": "3af27c259b38cd6654ae97da24c0a15cb1d6b881"
  "README.md": "1b08c4460031ce00ee6d1c6868598e0e571455d2"
  "src/blanket_traits.rs": "6e7496d0b204b4a7ba1fc11f9fa067846d749f49"
  "src/descriptor/bare.rs": "66be5d6d40364ca4a509ec108fe25691232a556a"
  "src/descriptor/checksum.rs": "ec286f7e5553f2db1eea00e955f1d197d8165b19"
  "src/descriptor/key_map.rs": "8172f71e8127292b3b8747ecb8cbb58faa44e742"
  "src/descriptor/key.rs": "af31d50570b59a49d834fae9dc73305481a85fc9"
  "src/descriptor/mod.rs": "c1f344b69d164eaeb1b79b362cd12fe56a352305"
  "src/descriptor/mr.rs": "26423bdf503998c78cc81c722f538729c380d0ab"
  "src/descriptor/segwitv0.rs": "b04c1ad3a080d6202745572290c6087dede64bbf"
  "src/descriptor/sh.rs": "c575c3476519aa7ddd9b16aefbbf468993c7f62e"
  "src/descriptor/sortedmulti.rs": "5b7079292636f79a553612fdee4a0c055b7e9e4b"
  "src/descriptor/tr.rs": "faf943931852b30d043459c8e520fb2b297cfa64"
  "src/expression/error.rs": "f82358647596b0b4f7460731d927a1de046456f7"
  "src/expression/mod.rs": "06c4fa6bb303d94aeaae8e9ed559ea224f61d0da"
  "src/interpreter/error.rs": "4e47932a6dfbc4639ea8c18270703ab8650c01d6"
  "src/interpreter/inner.rs": "e607266e73b980f4c5bdf5f958e618fcbe7da2d4"
  "src/interpreter/mod.rs": "a7b316f23aded61f775949a479a6fb67cf344980"
  "src/interpreter/stack.rs": "4cf5450afb44e542a66165cca62acfb78ca193c1"
  "src/iter/mod.rs": "ce69277a0c1a6a17b9685e3c0d57bf5a9ec32596"
  "src/iter/tree.rs": "cc58a6cf7ffe32b4bbf2a792dceb2223d7f33009"
  "src/lib.rs": "6f6218606b9c54b115c3d964f371de85ca2756bd"
  "src/macros.rs": "6e4631f622d3b4d8ffc4218280f23eea53504ecd"
  "src/miniscript/analyzable.rs": "e8fa65cb7da052e90dcebc6765440c8df98fa6da"
  "src/miniscript/astelem.rs": "7b738b9c97b73204af88302a3cf6707f3d407fd5"
  "src/miniscript/context.rs": "584ff4adfe2e25245416282e11ba9ea7e16b74df"
  "src/miniscript/decode.rs": "3af3afe2a9240b7220c619241a2c00a78c2c5926"
  "src/miniscript/iter.rs": "8758ef2b0415483a657cd25b808c5d64905d1a38"
  "src/miniscript/lex.rs": "101be27f275df28e72157fd992df683f0822fc9e"
  "src/miniscript/limits.rs": "abd111f96d78b5d613b70ddda4c95f1f8c3c95e3"
  "src/miniscript/mod.rs": "aa92b72bdf38b63058ebc0a5cdcb6de7bb0bbed2"
  "src/miniscript/ms_tests.rs": "c357a6a64b2d1d4dc4e55d7a83ab5d85c305a4ae"
  "src/miniscript/satisfy.rs": "19324ea8038d3e51e21ed294cc177fd55ad0540d"
  "src/miniscript/types/correctness.rs": "2fc490d420507eee16aa4ffbce0e84a17998d30a"
  "src/miniscript/types/extra_props.rs": "4f4a92840556d6799e5d037bc9fde0fb3171f0c6"
  "src/miniscript/types/malleability.rs": "2658e4699b8ea62a7a24ce72fbf968d0619ed3d2"
  "src/miniscript/types/mod.rs": "84fb85e4fb3b32cff9378e4291ddf129a8d74b67"
  "src/plan.rs": "ce731cc6722bca63dd177c05cc49c5b3b0b9564f"
  "src/policy/compiler.rs": "9242bc34708d42e50f95618c49d465dc93fea830"
  "src/policy/concrete.rs": "54892af351a5d5f3fd4771a745307c5c18053929"
  "src/policy/mod.rs": "15b77d73b930791900837d5a08073c1b9feddca9"
  "src/policy/semantic.rs": "eb157fd7b7078eff99549ed697c4f6b0fd4cf386"
  "src/primitives/absolute_locktime.rs": "e2373d781c31d5cf79fb55c130b843eed5853905"
  "src/primitives/mod.rs": "919e6c8bacdcba48d51411a549d7e7d59b5790ff"
  "src/primitives/relative_locktime.rs": "787158dfe7f585f86f30257bd523c6b3a320eae4"
  "src/primitives/threshold.rs": "222c709669ecf2486610a5713f97e9faeab2a037"
  "src/psbt/finalizer.rs": "03da40bd8f8f53e1800aa24c088d33eddb74cf58"
  "src/psbt/mod.rs": "f6ef8a3ee0c8d2f4f2f8cff948d0d48e801d9021"
  "src/pub_macros.rs": "bdb0d59b42a4a853409dc31fcf90b03053c7b168"
  "src/test_utils.rs": "170e3c7f6f9921a05cd1ae479d5360d5eb2c1578"
  "src/util.rs": "d73446db6145935a5c7a24d62a581136cecaf27c"
  "tests/bip-174.rs": "a8b7e22f4691854352c6898feef83eb8332386e0"
  "tests/bip360_vectors.rs": "c8946618fb8884e35213ea9a238b45e52953eac2"
  "tests/data/bip360/p2mr_construction.json": "f6da2c5480d89a756e1a36249998e7344ba110bd"
  "tests/data/bip360/p2mr_pqc_construction.json": "06f626f6c15fe071830d74df609248efe8288850"
  "tests/data/bip360/README.md": "4cd44ef0e10942608b4556707acfbd066443e037"
  "tests/data/hashcover/pq_script_assets_subset.json": "53acf1e164aededc0cacc967fe53e21d94e3ae44"
  "tests/data/hashcover/README.md": "0a4a003b28d01445663938fb6f004ec8a0dec6d3"
  "tests/hashcover_vectors.rs": "34765f05e943a9d3c3f3fbed17952e2b0ce5eb2c"
license: "CC0-1.0"
family: "A"
tier: "external-campaign"
bip_window: "external-campaign"
constant_time_claim: false
date_pinned: "2026-12-15"
changed_since_previous: "Initial external pin for campaign bdk-hashcover."
---

# PIN-EXT-ext-bdk-hashcover-miniscript: External campaign (bdk-hashcover): SatoshiPortal/bdk-hashcover (miniscript)

Pinned external repository target for campaign `bdk-hashcover` (`campaigns/bdk-hashcover/campaign.yaml`). Read-only per protocol F4: zero writes, issues, comments, or pull requests outside `shrincsnet`.

## Pin

- Repository: `SatoshiPortal/bdk-hashcover` (branch `miniscript`)
- Commit: `6db34cb14f8b40e9a9603f52b5036f554a472d39` (SHA-1)
- Evaluation diff base: `2a4cdc92`
- Author focus: `BullishNode`
- Verified file blobs: 59
- Constant-time claim: no (timing side-channel claims are out of scope while false)

## Permalinks

- Repository at the pinned commit: https://github.com/SatoshiPortal/bdk-hashcover/tree/6db34cb14f8b40e9a9603f52b5036f554a472d39
