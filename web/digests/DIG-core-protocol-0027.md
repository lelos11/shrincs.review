---
id: "DIG-core-protocol-0027"
type: "web-digest"
title: "R1 parameter derivations, PRF_msg key separation, H_msg framing, and sk_prf secrecy boundaries"
summary: "Synthesizes 40 R1 records across COD-bip-impl-r1-parameters and COD-bip-impl-r1-prfs-and-message-hashes: one low documentation finding on sk_prf disclosure (FND-003993) and 39 invariant checks on parameter widths, HMAC key tails, R determinism, 9-byte leaf framing, and SHA-256 blocks."
authors: [39974921]
agent:
  tool: "opencode"
  model: "gemini-4-neon-high"
  autonomy: "autopilot"
  operator_reviewed: false
  protocol_version: "0.3.8"
  guardrail_encountered: false
created: "2026-12-15"
updated: "2026-12-15"
license: "MIT"
stratum: "core-protocol"
task: "TASK-910278"
lease: "LSE-049331"
targets:
  - "COD-bip-impl-r1-parameters"
  - "COD-bip-impl-r1-prfs-and-message-hashes"
  - "SPC-hash-and-prf-functions"
  - "SPC-message-digests"
  - "SPC-prfs"
  - "SPC-keygen-inputs"
  - "SPC-footnotes"
  - "CON-message-digest"
themes:
  - "parameters-and-constants"
  - "prf-msg-domain-separation"
  - "h-msg-framing"
  - "randomizer-and-sk-prf"
  - "sha256-block-boundaries"
  - "adrs-and-digest-slicing"
inputs_merkle_root: "37ea84ba3f52d7f540bbea1a27c8b40c9f03176e9f866f3400827a91f069c7f3"
records:
  - id: "GRV-018294"
    sha256: "b49eb7bd59cede3978480722adb4e42fc8bbe2db8b82cb1f1a30d60d01018458"
    state: "accepted"
  - id: "GRV-018319"
    sha256: "083ff957e90ce39ade83ef55cef9a03be3e6f97a9cecf2bf6984bab66da60840"
    state: "accepted"
  - id: "GRV-018331"
    sha256: "c11f5be8c03ea037803605a44373682f5aa1266dbb1b0b9d65cd3534de03f516"
    state: "accepted"
  - id: "GRV-018392"
    sha256: "d9b5aa367fd2ddb6c638bf57dbde8c650cb701e7d25aa85717cc0bf6ffb2ad5d"
    state: "accepted"
  - id: "GRV-026767"
    sha256: "1baca7c128818661ea58c1dae20601c76b960dc8e9d74a956325cb474273384c"
    state: "accepted"
  - id: "FND-003993"
    sha256: "9bd016cd28424d9c06db016d7c00eac2713b38e57d259af39d62718eec360164"
    state: "in-review"
    severity: "low"
  - id: "GRV-002536"
    sha256: "9f24b08922508cb6a45a2002f1d6cc3c82cb34ed788bb30b3317caf4e099e350"
    state: "accepted"
  - id: "GRV-002538"
    sha256: "7c109be751d1edc101dc0ca4a205e19a244a4dcedb03891228bb5df5f585e685"
    state: "accepted"
  - id: "GRV-002645"
    sha256: "aeaf0b4d21919de9c394c4acb2caf71b37c21fd55f7c1f4a56da8bcaa8e0fb14"
    state: "accepted"
  - id: "GRV-002690"
    sha256: "e03a37ca5a664d2359990b14cd85fd5930fada503a9bdcd411b81f207526dbd6"
    state: "accepted"
  - id: "GRV-002744"
    sha256: "e68c8fe3c4bc98f9ab9d929475290306c7d152253985a6b7a61f7cc1c1455da0"
    state: "accepted"
  - id: "GRV-002750"
    sha256: "4146dddaf1149b3e6c20505a599f4eeb8ee5b8120cae64761338ba3052c783b0"
    state: "accepted"
  - id: "GRV-002765"
    sha256: "4f4a6c13194fbb8f864554d84e9bd45a8db0b2017cef190863bcfef5a88bcd8e"
    state: "accepted"
  - id: "GRV-002790"
    sha256: "86c3bd3fe2fc5e79646ff80ce4f70332d9bcd6c40ce877c16ee45c21953a3fda"
    state: "accepted"
  - id: "GRV-002880"
    sha256: "0c15199fb95e81813a45e49433b29b078732e9a79a20d32524b80acca4744b23"
    state: "accepted"
  - id: "GRV-002895"
    sha256: "762aa0ad847a7acf587aa159b23af0b3ebbdfe9cf35d6651c54010aff7be47fb"
    state: "accepted"
  - id: "GRV-002909"
    sha256: "73f5ade7ab46908689afb7613ae962c6f38e655af621c75db3c81e3e60fac444"
    state: "accepted"
  - id: "GRV-002915"
    sha256: "e1360548247a8adac87b97ffa44b1c3047a2b693f39cdb014b12462d93aea575"
    state: "accepted"
  - id: "GRV-002916"
    sha256: "8992d22f2c70846b3cc2a2be636173bd201a5c9fcdc15327413fc521ea7fc346"
    state: "accepted"
  - id: "GRV-002917"
    sha256: "31ca5ff5e68ff483c24133daf3ff43a8580c88bb55f598b007fc9fb171487bf6"
    state: "accepted"
  - id: "GRV-002949"
    sha256: "5cda11ec0c36783d526d3bbc65ec62f7909ee447fdabe9caa30a5e0dc2e6e4e8"
    state: "accepted"
  - id: "GRV-002973"
    sha256: "3a6ab6f8a877d15d4fb940af384d9d87ff0aeaf6e80b21ea39ee5a48292a9b0f"
    state: "accepted"
  - id: "GRV-002981"
    sha256: "d239d40878eaee4a73b1af694487c64ff26eb3f01ced5cc27f9fa6a458f7f6a2"
    state: "accepted"
  - id: "GRV-003001"
    sha256: "7119e881a305dd4fe90a306be1412f94dd023f2e06faf3cf3cffd398b1db628d"
    state: "accepted"
  - id: "GRV-003014"
    sha256: "30f5b98e692059d1e468a2badd83be9c8b2162a946e298827937c61f9e97b172"
    state: "accepted"
  - id: "GRV-003041"
    sha256: "4597ae09cd6e7a4a920bdc8ad255fc4366070198b499a286e6098506ab6f44a8"
    state: "accepted"
  - id: "GRV-003071"
    sha256: "c1cd5b0efc91044c938190c9d9075bed50190faec6806aaa9e18a324c66bb2c2"
    state: "accepted"
  - id: "GRV-003086"
    sha256: "95683d0b2bd5cf5f1af3e7717ea6383d8ce38c941abf9890a26de2c22b109ba2"
    state: "accepted"
  - id: "GRV-003108"
    sha256: "f6d8a0802279d94c2db31036d4f54e33de2bc13ce54486c8034faa0b05cab6eb"
    state: "accepted"
  - id: "GRV-003115"
    sha256: "c28c9783d5a34635d9372b77c854021e87f28953bd0c1a3ea14141cf7ca76c4e"
    state: "accepted"
  - id: "GRV-003118"
    sha256: "9fe3b41b1f62eac6992f58f9d5cf2f7e3e3850355badc94d2e988174f9d40258"
    state: "accepted"
  - id: "GRV-003124"
    sha256: "f7cf22b08700f94a215e6a955a42680ac7a67374fee3fa12cb30ab91c14bd5ab"
    state: "accepted"
  - id: "GRV-003185"
    sha256: "a635907711893714054bf114a8456d77749dafa3fd13519d4f55a76415cbf565"
    state: "accepted"
  - id: "GRV-003242"
    sha256: "da42ffedc180efd95ef0be91e0e321f42149f9050cdaf65d670e567ecdf3cc11"
    state: "accepted"
  - id: "GRV-003245"
    sha256: "055933586854a32987d9f888624e82697d2a7142cafd1dd0c3c3cd916a01eb35"
    state: "accepted"
  - id: "GRV-003260"
    sha256: "81f8554f30d1e2bed87c75326b17dd50ab21537f7ad1c5f1f2a3e80c89a3fc7e"
    state: "accepted"
  - id: "GRV-003281"
    sha256: "a479458b2db3c3e227a6600dbc794e8bcba8ff5852ee827ce0889c66642289a8"
    state: "accepted"
  - id: "GRV-003287"
    sha256: "75ac8168adbd6d0e4c27677b92b0f26f26e80edfaa560697a9a4155495b9277c"
    state: "accepted"
  - id: "GRV-003299"
    sha256: "d1551f81fd54fef817c8ea30d511b6729cd21042d76d715fe1632042e2068fc2"
    state: "accepted"
  - id: "GRV-003306"
    sha256: "3a0df4d40d96cefae725b2a7f7e4b72fd59de42d7f15cffd9cc26b61cc661456"
    state: "accepted"
links:
  - type: "about"
    target: "COD-bip-impl-r1-parameters"
  - type: "about"
    target: "COD-bip-impl-r1-prfs-and-message-hashes"
---

## Scope

This digest synthesizes 40 merged baseline-R1 swarm records in the `core-protocol` stratum: 1 documentation finding (`FND-003993`, `low`, `in-review` at shard cut) and 39 accepted null-result invariant checks (`5` centered on `COD-bip-impl-r1-parameters` and `34` centered on `COD-bip-impl-r1-prfs-and-message-hashes`). All 40 member records examine `SHRINCS.md` (blob `1fb1f2a88ff66f0932928de3b6bf37f8b3409f61`) and `impl/shrincs.py` (blob `414ed01cf03ab909cc4c3e1e248b890a33d9b04b`) at commit `4a01ad55578d83931ffa4b29f6a8931691725a12`; in baseline R4, `impl/shrincs.py` (`PIN-R4-bip-impl` and `PIN-R4-bip`) remains byte-identical at blob `414ed01c`. Together the shard covers R1 parameter and size derivations, `ADRS` type-byte assignment, `PRF_msg_sl` and `PRF_msg_sf` HMAC key separation, randomizer `R` determinism and `sk_prf` secrecy boundaries, `H_msg_sl` and `H_msg_sf` input framing, and SHA-256 block, padding, length-word, and streaming properties.

## Confirmed discrepancies

- **Omitted `sk_prf` compromise consequence and unqualified `why128` collision statement in `SHRINCS.md` (`low`, in-review)** [FND-003993]: In `SHRINCS.md` (L466-470, L1233-1234, and footnote `why128` at L3438-3440), the specification explicitly warns that exposing `sk_seed` compromises the key pair and requires side-channel protection, while describing `sk_prf` only as a secret value for per-message randomness and stating without qualification that signature soundness does not rely on preventing collisions. Under a random-function model for SHA-256 / HMAC-SHA256, both statements hold only while the 16-byte randomizer `R` remains unpredictable before the signed message is chosen. On the stateful path, `PRF_msg_sf` accepts no fresh randomness (`opt_rand` is ignored, L1136-1138) and `shrincs_verify` accepts any `R` present in the signature; consequently, if `sk_prf` leaks independently of `sk_seed` (or a non-conforming signer derives `R` predictably) and a party can choose a message signed at a predictable next leaf, a single-query collision search over `H_msg_sf` and `H_grind` reduces the stateful soundness margin from the 128-bit target-collision level to roughly `2^68` SHA-256 compressions (using cached `pk_seed` midstates, `2^121.96` constant-sum index sets, and `1/p ≈ 65.68`). No reference algorithm change is requested; the record proposes updating L466-470 and footnote `why128` to state that `sk_prf` requires the same protection as `sk_seed` and that collision-independence requires an unpredictable `R`.

## Verified invariants

- **Stateless digest prefix width**: Assuming R1 parameters, the stateless digest splitter consumes bytes `0..23` of the 32-byte `H_msg_sl` digest (matching the 24-byte derived prefix across the three fields), though `impl/shrincs.py` relies on parameter derivation rather than an explicit runtime assertion on the prefix bound [GRV-018294].
- **`ADRS` type-byte assignment and verification dispatch**: Across all 12 typed `Address.pack` serializers in `impl/shrincs.py` (L157-168), the reference emits exact type bytes `0–6`, `16–18`, `21`, and `22` without assigning meaning to `7–15` or `19–20`, and verification selects the stateful or stateless path strictly from the signature indicator byte independently of bit 4 of the `ADRS` type byte [GRV-018319].
- **Minimum 548-byte stateful R1 signature**: Under the verifier's length equation (`1 + 16 + ceil(min(d, 64)/8)` header bytes plus `2 + 32*16 + 16d = 514 + 16d` body bytes, both non-decreasing in depth `d = 255 - indicator`) and the stateful indicator rule (`indicator < 255`, so `d >= 1` and both built-in shapes exclude depth `0`), the 548-byte minimum stateful R1 signature occurs uniquely at `d = 1` (`18 + 530` bytes) [GRV-018331].
- **Rounded WOTS+C constant-sum midpoint**: Under right zero-padding of partial final WOTS+C digits across bit widths `3..7`, the R1 constant-sum formula equals the ceiling of the digit-sum range midpoint, selecting the upper central integer when the maximum digit sum is odd (as occurs for 5- and 6-bit groups) [GRV-018392].
- **Parameter comparison (`n = 16` vs. `n = 32`) under degraded `opt_rand = 0^16`**: Confirming corrections to an earlier null-result record, single-target `sk_prf` recovery from a published `n`-byte `R` costs `~2^(8n)` (`2^128` for `n = 16`, `2^256` for `n = 32`); in standalone `slh_dsa_sign` over identical `(ctx, message)`, `N`-key batching scales this to `2^(8n)/N` (`2^88` and `2^216` at `N = 2^40`, whereas top-level `shrincs_sign` prepends per-key `sf_root`, preventing shared-input batching); and birthday collision probability across `q = 2^40` outputs is `q(q - 1) / (2 * 2^(8n)) ≈ 2^-49` (`n = 16`) versus `2^-177` (`n = 32`), preserving the specification's `n = 16` rationale [GRV-026767].
- **`PRF_msg_sl` vs. `PRF_msg_sf` HMAC key-block separation**: Assuming normative R1 `sk_prf: Bytes[16]` sizing, `PRF_msg_sl` (16-byte key zero-padded to 64 bytes) and `PRF_msg_sf` (`sk_prf || 0xFF*48`, 64 bytes) both fit within one 64-byte HMAC block without RFC 2104 pre-hashing and differ in all 48 trailing bytes (`0x00` vs. `0xFF`), while R1 assertions reject keys longer than 64 bytes; merging the two key blocks requires a non-conforming port with `|sk_prf| >= 64` truncated or `0xFF`-padded (or a `2^-256` SHA-256 collision under RFC 2104 key hashing) [GRV-002909].
- **First-block isolation of the `0xFF` key tail**: Exhaustive testing over all 256 single-byte repeated tails for `PRF_msg_sf` shows that `0xFF` keeps both HMAC inner and outer first SHA-256 blocks distinct from every other first block in R1 for any `sk_prf` or `pk_seed`, whereas `0x00` removes separation, `0x36` and `0x5C` match the `pk_seed || 0^48` block tail, and `0x6A` matches a stateless HMAC block of `sk_prf XOR 0x6A^16` [GRV-002981].
- **Shortened stateful key tails and verifier invisibility**: Shortening the stateful `0xFF` key tail to 16 or 32 bytes still preserves distinct 64-byte HMAC key blocks relative to `PRF_msg_sl`, but departs from the R1 randomizer test vector while remaining undetected by verifiers (which read `R` from the signature) [GRV-003014].
- **Tail-omission message coincidence bound**: Even in a hypothetical port that omitted the `0xFF*48` key tail, colliding `PRF_msg_sl` and `PRF_msg_sf` HMAC messages requires deterministic `opt_rand = pk_seed`, a height-0 UXMSS leaf (depth 255 only), an empty stateless context, and `sf_root[0:8]` matching fixed bytes (`~2^-63` per key); R1 separates both functions unconditionally at the HMAC key block [GRV-002917].
- **16-byte `sk_prf` key slicing**: Pinned `impl/shrincs.py` slices `sk_prf` as `[16:32]` at both extraction points (`shrincs_keygen` L1722 and `shrincs_sign` L1838); a non-conforming FIPS 205 SHA2-256s port keeping `n = 32` (`seckey[16:48]`) silently folds public `pk_seed` into `PRF_msg_sl` (passing verification because `R` is not re-derived, caught only by KAT vectors) while failing an assertion in `PRF_msg_sf`'s 80-byte key padding [GRV-002916].
- **HMAC key-block midstate caching**: R1 caches no HMAC state and produces four pairwise-distinct HMAC first key blocks for every `sk_prf`; caching SHA-256 midstates keyed by the full 64-byte padded key matches R1 identically (2,000/2,000 and 400/400 trials) and aligns with surveyed signers (five recomputing per call and SHRINCS-MPC caching four distinct chaining values), whereas keying a cache by bare 16-byte `sk_prf` silently collapses `PRF_msg_sf` onto `PRF_msg_sl` while still passing verification [GRV-002744] [GRV-003086].
- **Stateful determinism and non-retried grind exhaustion**: On the stateful path, `PRF_msg_sf` takes no randomness input, `shrincs_sign` ignores `opt_rand`, and `WotsCGrindExhausted` (probability `~2^-1450`) is returned to the caller rather than retried with a fresh `R`; conforming R1 signers never produce two stateful signatures with differing `R` at the same leaf [GRV-002538].
- **Stateless `opt_rand` handling and unchecked `R` derivation**: On the stateless path, while `sk_prf` remains secret and HMAC-SHA256 behaves as a PRF, zeroed, repeated, or caller-supplied `opt_rand` gives no FORS-instance steering or chosen-`R` channel (forcing a chosen `R` requires a `2^128` keyed HMAC preimage), and `opt_rand = None` selects deterministic `opt_rand = pk_seed`; because `shrincs_verify` reads `R` from the signature without re-deriving it (matching FIPS 205), four `PRF_msg_sl` mutants (including constant `R = 0^16`) verify cleanly and are caught only by official KAT vectors, while subverted signers bypassing `PRF_msg_sl` lie outside the specification's threat model [GRV-002690] [GRV-002880].
- **Fixed 16-byte `opt_rand` length and inner-hash limits**: Fixing `opt_rand` at `Bytes[16]` ensures unique field parsing and keeps all three stateless signing interfaces within SHA-256's inner length bound; 0-byte or 32-byte values violate the normative type (with 32 bytes exceeding the direct `PRF_msg_sl` inner limit by 16 bytes while leaving 14 bytes at the public `shrincs_sign` cap) [GRV-003001].
- **Outside-model `sk_prf` disclosure on deterministic stateless signing**: Under the outside-model precondition that `sk_prf` is disclosed and stateless signing is deterministic (`opt_rand = pk_seed`), `R` and the 45-bit FORS instance become predictable offline (`2^45` trials per steered message), reducing multi-query offline search to `~2^59.55` trials (10-query target-first plan), `~2^57.71` trials (5,833 queries), or `~2^56.72` trials (`2^20` queries, gaining `~1` bit); because verifiers read `R` from the signature, offline digest searching for a candidate message itself never depended on `sk_prf` [GRV-002915] [GRV-002973].
- **Repeated `R` invariance vs. stateful leaf reuse**: A repeated 16-byte `R` across two distinct messages grants no extra leverage because `R` is public at verification and the bound message still enters `H_msg_sl` and `H_msg_sf` (keeping digests independent, while the `2^64` birthday threshold lies `2^24` past the `2^40` stateless budget); on one stateful WOTS+C leaf, signing two distinct messages is already prohibited state reuse, lowering median offline search from `2^128` to `~2^38.7` trials via the componentwise-minimum index envelope regardless of whether `R` repeats [GRV-003245] [GRV-003306].
- **Fixed 9-byte leaf encoding in `PRF_msg_sf` and `H_msg_sf`**: Neither `PRF_msg_sf` nor `H_msg_sf` hashes the variable 1–8 byte wire leaf index: both `shrincs_sign` and `shrincs_verify` pass integer `leaf_index` and encode fixed 9-byte `leaf = to_bytes(leaf_height, 1) || to_bytes(leaf_index, 8)` (the verifier parses wire bytes back to integer before hashing). A port hashing the wire slice diverges from R1 at leaf depths `1–56` (indicator bytes `199–254`, failing cross-implementation verification and depth `<= 56` vectors) while matching depths `57–255` and remaining injective without adding cheaper collisions [GRV-002536] [GRV-003108].
- **Leading-zero trimming of the 9-byte `H_msg_sf` leaf**: Trimming leading zero bytes across the full 9-byte `H_msg_sf` leaf field alters only the last two leaves of a depth-255 UXMSS tree (`height == 0`, with the all-zero leaf shrinking to empty and yielding a 64-byte outer input), because all BXMSS heights start at `>= 191`; no tested trimmed encoding matches `H_msg_sl`'s 4-byte zero outer suffix, and R1 always keeps all 9 bytes [GRV-002895].
- **Unconditional `0x00 || len(ctx)` context prefixing**: R1 unconditionally prepends `0x00 || len(ctx)` even when `ctx` is empty, keeping `(ctx, M)` framing injective in `H_msg_sf`; a non-conforming port omitting `00 00` for empty context collides only when `sl_root` starts with `0x00 || len(ctx)` matching a valid context and is caught by empty-context test vectors [GRV-002750].
- **Cross-path `H_msg_sl` vs. `H_msg_sf` outer-hash separation**: Between `H_msg_sl` and `H_msg_sf`, inner SHA-256 inputs differ at bytes `32–47` (`sl_root` vs. `sf_root`) and byte `48` (`0x00` vs. `leaf_height`), coinciding only if `sl_root == sf_root`, `R` matches, and `leaf_height == 0` with chosen index/context; even then, the 68-byte (`|| zeros(4)`) and 73-byte (`|| leaf`) outer hashes produce distinct digests (replacing the stateful outer suffix with `zeros(4)` fails 5 of 6 official vectors) [GRV-002949].
- **Double leaf binding in `H_msg_sf` across revisions**: Across five specification revisions through R1, `H_msg_sf` consistently binds the 9-byte leaf twice—qualifying the message in the inner hash and accompanying the inner digest in the outer hash—preserving both occurrences across an outer-field relocation and a later argument refactor [GRV-003287].
- **Inner SHA-256 block counts and overhead budgets**: For a 32-byte application message, both `PRF_msg_sl` and `PRF_msg_sf` inner hashes take 3 SHA-256 blocks for `0 <= len(ctx) <= 44`, transitioning to a fourth block at `len(ctx) = 45` (`PRF_msg_sf`) and `len(ctx) = 54` (`PRF_msg_sl`), while R1 benchmark tables assume empty context; the 9-byte stateful leaf accounts for the full inner-overhead delta (18 of the 107 bytes are caller-supplied), with disjoint extra-compression windows and identical rounded public caps at maximum context [GRV-002645] [GRV-003041].
- **Exact block layouts for `H_msg_sf` outer, `H_msg_sl` `sf_root` split, and 68/73-byte inner lengths**: In `H_msg_sf`'s fixed 73-byte outer hash, block 1 always holds the entire 9-byte leaf plus padding/length trailer (leaving 46 zero-fill bytes; only the inner hash crosses the 3-block threshold at 120 bytes / 63-byte `M`) [GRV-002765]. In `H_msg_sl`, empty context splits `sf_root` across block 0 (14 bytes) and block 1 (2 bytes), and 60 of 256 context lengths split `sf_root`, with block 0 always starting with `R` (preventing key-only first-block caching) [GRV-003115]. Matching the 68- or 73-byte outer lengths in the stateless inner hash requires raw `|M| in {20, 25}` (public `len(ctx) + len(msg) in {2, 7}`, 11 exact pairs vs. 1,485 two-block pairs) and does not imply byte equality [GRV-003118].
- **Non-empty `PRF_msg_*` HMAC inputs**: Through public `shrincs_sign`, `PRF_msg_sl` and `PRF_msg_sf` always receive at least 18 bytes of framed `M` (at least 34 and 43 HMAC input bytes respectively; 16 and 25 bytes even on direct empty-`M` helper calls), `hmac_sha256` concatenates inputs in one shot without a length branch, and empty incremental `update` calls are no-ops [GRV-003260].
- **SHA-256 padding transitions and 64-bit length-word shift boundaries**: Across 3,072 synthetic padding-transition rows spanning all three message layouts, Python `hashlib` and independent Perl SHA-256 agreed identically (with only wrapped stateless hashing crossing both queried boundary pairs) [GRV-003281]. In custom SHA-256 ports maintaining a 64-bit byte count, writing the high length word as `count >> 32` instead of `count >> 29` mis-hashes every inner input `>= 2^29` bytes (512 MiB, with no 4 GiB upper cutoff; altering `R` alone over a 32-byte window before diverging on digests and failing verification), but no pinned R1 implementation or `libshrincs` proof exhibits this defect [GRV-003071].
- **Two-pass hash resets and bounded streaming replay**: Across all nine ordered SHRINCS mode transitions at four padding conditions, a 37-record test sequence separates stale randomizers from stale inner or outer digest states (reusing a prior outer suffix changes 20/36 outputs while 16 share the same suffix; R1 creates fresh hash instances per call) [GRV-003185]. Because both signing paths derive `R` from the full message before placing `R` at offset 0 of the inner hash, streaming signers with a `B`-byte replay suffix buffer require `n + max(n - B, 0)` source reads (verified over 18,576 incremental trials; omitting or moving `R` failed all 1,548 comparisons per variant), whereas verification reads `R` upfront from the signature in one pass [GRV-003299].
- **Stateless digest bit-selection observability**: Every effective `(FORS, tree_index, leaf_index)` tuple has `2^81` preimages in the 32-byte `H_msg_sl` digest; under uniform inputs, 28,525 of 89,775 single-bit copy, invert, or constant mutations preserve marginal balance, whereas 9 synthetic digests detect every such mutation and 10 uniquely identify each bit function in R1 ports [GRV-002790].
- **Intentional raw `PRF(sk_seed)` outputs in signatures**: `impl/shrincs.py` intentionally publishes raw `PRF(pk_seed, sk_seed, ADRS)` outputs on every `index == 0` WOTS-TW and WOTS+C chain (verified across 7/7 stateless and 21/22 stateful R1 vectors) and all 10 revealed FORS leaves; under SHA-256 PRF security (Theorem 4.1) and pairwise-distinct `ADRS[9]` type bytes (`5, 6, 21` for PRFs vs. `0–4, 16–18, 22` for tweakable hashes), this preserves `sk_seed` confidentiality and cross-address isolation [GRV-003124].
- **Shared public-seed first block in `PRF` during key generation**: Because `PRF` places the reusable 64-byte public-seed block (`pk_seed || 0^48`) ahead of `ADRS` and trailing `sk_seed`, `PRF` shares that public midstate with chain, tip, and tree hashes (26,112 of 419,326 uses during 256-leaf key generation) and exposes no standalone `sk_seed` first-block midstate [GRV-003242].

## Unverified boundaries

- **Threshold / MPC stateful randomizer ordering**: Whether every pinned SHRINCS-MPC signing flow fixes and agrees on the message before opening or reusing a jointly drawn stateful `R` (and enforces a fresh leaf on retry) remains open; any party learning `R` before message fixation faces the `~2^68` collision bound noted in [FND-003993].
- **Verifier-invisible `PRF_msg_*` conformance in third-party ports**: Because `shrincs_verify` reads `R` directly from the signature without recomputing `PRF_msg_sl` or `PRF_msg_sf`, ports with miskeyed HMAC midstate caches [GRV-002744] [GRV-003086], shortened `0xFF` key tails [GRV-003014], `n = 32` `sk_prf` slicing [GRV-002916], broken `PRF_msg_sl` logic [GRV-002690], or unreset streaming hash state [GRV-003185] pass self-verification and require explicit deterministic KAT vector checks across both paths.
- **Empty-input, large-message (`>= 512 MiB`), and SIMD SHA-256 test coverage**: Official R1 vectors omit empty-message plus empty-context rows on both signing paths [GRV-003260], do not cover `>= 2^29`-byte inner inputs where custom 64-bit length-word shift errors (`>> 32` vs. `>> 29`) appear [GRV-003071], and do not validate hardware-specific SIMD SHA-256 backends [GRV-003281].
- **Stateless prefix assertion and digest bit-selection suites**: `impl/shrincs.py` omits an explicit runtime assertion enforcing the 24-byte `H_msg_sl` prefix bound [GRV-018294], and ports tested only for uniform output balance can harbor single-bit selection errors unless exercised with a minimal 9–10 synthetic digest suite [GRV-002790].
- **Baseline evolution and leaked-`sk_prf` schedule optimality**: While `impl/shrincs.py` (blob `414ed01c`) is unchanged between R1 and R4 (`PIN-R4-bip-impl` / `PIN-R4-bip`), future specification updates revising `SHRINCS.md` key-secrecy wording [FND-003993], `PRF_msg_*` key padding, or `H_msg_*` framing require re-verification, and strict optimality of multi-query deterministic FORS-steering schedules under a leaked `sk_prf` remains unproven [GRV-002915] [GRV-002973].
