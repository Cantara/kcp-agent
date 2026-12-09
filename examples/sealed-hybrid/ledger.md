# The Hybrid Provenance Ledger

Every entry records what was published, when, and under which key pair.

| entry | recorded   | top-level key              | additional key                      |
|-------|------------|-----------------------------|--------------------------------------|
| 1     | 2026-12-09 | sealed-hybrid-eddsa-2026    | sealed-hybrid-mldsa65-ed25519-2026   |

The manifest describing this ledger is dual-signed: an ordinary Ed25519
signature at the top level, and a genuinely verifying ML-DSA-65-Ed25519
(RFC 10073 composite) signature carried as an `additional_signatures` entry
(RFC-0033 §5.2). Either signature failing independently is fatal to the
whole envelope — see `src/signature-registry.ts`'s `rfc10073-mldsa-ed25519`
construction and its AND-semantics mutation tests.
