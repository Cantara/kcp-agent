# `--require-signature` requirement vectors

The shared corpus for the signature **requirement** policy: given a verification result and a
level (`any` or `quantum-safe`, the names RFC-0033 §7.2 reserves), is the requirement met, and if not, with which message.
Every implementation runs these and must produce identical outcomes, message for message:

| Port | Policy | Runner |
|---|---|---|
| TypeScript (reference) | `src/signature-requirement.ts` | `test/require-signature-vectors.test.ts` |
| Java | `verify/SignatureRequirement.java` | `conformance/SignatureRequirementVectorsConformanceTest.java` |
| Rust | `src/signature_requirement.rs` | `tests/require_signature_vectors_conformance.rs` |

The policy is a pure function of a `SignatureResult`; it is not a verification path. `any`
(the bare `--require-signature`) accepts any verified result. `quantum-safe` accepts a result that is `verified` **and** carries
`quantumSafe: true` — the signature that *determined* the result is a quantum-safe algorithm. A
dual-signed manifest read without a pinned hybrid key is determined by its classical signature and
therefore does not satisfy `quantum-safe`; when that manifest's quantum-safe additional signature
did verify, the refusal message ends with a hint to pin its key.

Limit: the policy judges the result it is given. Without a pinned key (`--trust-key`) a result is
`verified` against the key the envelope itself supplies, so either level is then an integrity
check, not authenticity — `quantum-safe` is meaningful as an authenticity requirement only
together with a pinned key.

## Schema

```jsonc
{
  "name": "quantum-safe--registry-hybrid-only-verified", // must match the filename stem
  "description": "…",
  "requirement": "quantum-safe",                // or "any"
  "verifyVector": "registry-hybrid-only-verified", // the vectors/verify/ vector `signature` is copied from (absent for resolve-layer outcomes such as `unsigned`)
  "signature": { "status": "verified", "…": "…" }, // that vector's `expect`
  "expect": { "error": null },                  // null = requirement met, else the exact message
  "expect_if_unsupported": {                    // only where the verify vector has one
    "ML-DSA-65-Ed25519": { "signature": { "…": "…" }, "error": "quantum-safe signature required but unverifiable: …" }
  }
}
```

Runners check the frozen outcome(s), and for vectors with a `verifyVector` also re-run that
verification in their own runtime and apply the requirement to the live result.

Generated, never hand-written: `npm run build && npm run gen:require-signature-vectors`.
