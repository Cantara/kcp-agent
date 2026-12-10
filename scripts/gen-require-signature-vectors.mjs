#!/usr/bin/env node
// Generate the vectors/require-signature/ corpus (pqc-design/design-v1.md §4, Port 6):
// freeze `signatureRequirementError(requirement, SignatureResult) -> string | undefined`
// — the `--require-signature[=<level>]` policy — for both levels over a selection of
// real verification outcomes.
//
// Nothing here is a hand-written SignatureResult except the two the pure
// verification core cannot produce (see LITERALS): every other `signature` is
// copied from a named vectors/verify/ vector's frozen `expect` (and, where that
// vector has one, its `expect_if_unsupported`), so a requirement vector is always
// "this real verification outcome, under this requirement". The expected error is
// computed by running the real reference implementation.
// test/require-signature-vectors.test.ts fails if the corpus drifts from either.
//
//   npm run build && node scripts/gen-require-signature-vectors.mjs

import { writeFileSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { signatureRequirementError, SIGNATURE_REQUIREMENTS } = await import(
  pathToFileURL(path.join(ROOT, "dist", "signature-requirement.js")).href
);

// [verify vector, what the pair of generated vectors is about]
const FROM_VERIFY = [
  ["envelope-verified-embedded-key", "a LEGACY-profile EdDSA envelope that verifies (no `algorithm` field in the result at all)"],
  ["raw-signature-file-with-declared-key", "a raw (non-envelope) Ed25519 signature that verifies against the manifest-declared key"],
  ["registry-dual-eddsa-verified", "a REGISTRY-profile envelope carrying two EdDSA signatures (classical only)"],
  ["registry-hybrid-only-verified", "a top-level ML-DSA-65-Ed25519 signature that verifies on its envelope key"],
  ["registry-dual-eddsa-and-hybrid-additional", "a dual-signed manifest read WITHOUT a pinned hybrid key: the classical top-level signature determines the result (RFC-0033 R3), so the verified additional hybrid signature does not make it quantum-safe"],
  ["registry-pinned-hybrid-key-verified", "a dual-signed manifest read WITH the hybrid key pinned: the hybrid signature determines the result"],
  ["registry-pinned-hybrid-key-downgrade-is-invalid", "a pinned hybrid key whose signature was stripped (downgrade attempt)"],
  ["pinned-key-verified", "a pinned Ed25519 key that verifies — pinning alone is not quantum safety"],
  ["tampered-content-is-invalid", "a signature that does not match the manifest bytes"],
  ["no-public-key-available-is-unverifiable", "a signature with no key to check it against"],
  ["registry-unregistered-algorithm-is-unverifiable", "an envelope naming an algorithm this registry does not know"],
];

// Outcomes produced by the resolve layer (`verifyManifestText`), which the pure
// core — and therefore vectors/verify/ — never returns. Copied verbatim from
// src/verify.ts.
const LITERALS = [
  ["unsigned-manifest", "a manifest that declares no signature", { status: "unsigned", detail: "manifest declares no signature" }],
];

function vectorFor(name, description, requirement, from, signature, unsupported) {
  const v = {
    name,
    description,
    requirement,
    ...(from ? { verifyVector: from } : {}),
    signature,
    expect: { error: signatureRequirementError(requirement, signature) ?? null },
  };
  if (unsupported) {
    v.expect_if_unsupported = {};
    for (const [alg, sig] of Object.entries(unsupported)) {
      v.expect_if_unsupported[alg] = { signature: sig, error: signatureRequirementError(requirement, sig) ?? null };
    }
  }
  return v;
}

const out = [];
for (const requirement of SIGNATURE_REQUIREMENTS) {
  for (const [from, about] of FROM_VERIFY) {
    const src = JSON.parse(readFileSync(path.join(ROOT, "vectors", "verify", `${from}.json`), "utf8"));
    out.push(vectorFor(`${requirement}--${from}`, `--require-signature=${requirement} on ${about}`, requirement, from, src.expect, src.expect_if_unsupported));
  }
  for (const [name, about, signature] of LITERALS) {
    out.push(vectorFor(`${requirement}--${name}`, `--require-signature=${requirement} on ${about}`, requirement, undefined, signature));
  }
}

const dir = path.join(ROOT, "vectors", "require-signature");
mkdirSync(dir, { recursive: true });
for (const f of readdirSync(dir)) if (f.endsWith(".json")) rmSync(path.join(dir, f));
for (const v of out) writeFileSync(path.join(dir, `${v.name}.json`), JSON.stringify(v, null, 2) + "\n");
console.log(`wrote ${out.length} vectors to vectors/require-signature/`);
