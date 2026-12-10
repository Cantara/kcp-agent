# `--require-signature` requirement vectors

The shared corpus for the signature **requirement** policy: given a verification result and a
level (`verified` or `quantum-safe`), is the requirement met, and if not, with which message.
Every implementation runs these and must produce identical outcomes, message for message:

| Port | Policy | Runner |
|---|---|---|
| TypeScript (reference) | `src/signature-requirement.ts` | `test/require-signature-vectors.test.ts` |
| Java | `verify/SignatureRequirement.java` | `conformance/SignatureRequirementVectorsConformanceTest.java` |
| Rust | `src/signature_requirement.rs` | `tests/require_signature_vectors_conformance.rs` |

The policy is a pure function of a `SignatureResult`; it is not a verification path. `verified`
accepts any verified result. `quantum-safe` accepts a result that is `verified` **and** carries
`quantumSafe: true` — the signature that *determined* the result is a quantum-safe algorithm. A
dual-signed manifest read without a pinned hybrid key is determined by its classical signature and
therefore does not satisfy `quantum-safe`.

## Schema

```jsonc
{
  "name": "quantum-safe--registry-hybrid-only-verified", // must match the filename stem
  "description": "…",
  "requirement": "quantum-safe",                // or "verified"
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
