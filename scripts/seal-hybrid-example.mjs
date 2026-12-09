#!/usr/bin/env node
// Seal the Port 3 hybrid example (pqc-design/design-v1.md §1.6 "Port 3",
// item 5 of its PR description; RFC-0033 §4-§5): a REAL dual-signed manifest
// — an ordinary top-level EdDSA signature plus a genuinely verifying
// ML-DSA-65-Ed25519 signature as an `additional_signatures` entry (RFC-0033
// §5.2's "dual" pattern) — produced with fresh, throwaway keys generated
// for this purpose only (never reused from anywhere sensitive, and the
// private keys never leave this process).
//
// Requires Node >= 24.8 (RFC-0033 §12.1) for node:crypto's
// `generateKeyPairSync("ml-dsa-65")` and its ML-DSA `verify`/`sign` context
// support. Mirrors the exact construction `src/signature-registry.ts`
// verifies against (RFC-0033 §4.1/§4.2) byte for byte — re-derived here
// independently rather than imported, so that if the two ever disagreed,
// `kcp-agent validate examples/sealed-hybrid` (run by this script itself,
// at the end) would fail loudly instead of the example silently
// round-tripping through shared code.
//
//   node scripts/seal-hybrid-example.mjs

import { generateKeyPairSync, sign as cryptoSign, createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(ROOT, "examples", "sealed-hybrid");
const MANIFEST = path.join(DIR, "knowledge.yaml");
const SIG = MANIFEST + ".sig";

// -- RFC-0033 §4.1/§4.2 constants (same as src/signature-registry.ts) -------
const RFC10073_PREFIX = Buffer.from("CompositeAlgorithmSignatures2025", "ascii");
const HYBRID_SPKI_PREFIX = Buffer.from("308207d1300a06082b06010505070630038207c100", "hex");
const LABEL = "COMPSIG-MLDSA65-Ed25519-SHA512";
const CONTEXT = "KCP-MANIFEST-SIG-V1";
const MLDSA_PUBLIC_KEY_LEN = 1952;
const MLDSA_SIGNATURE_LEN = 3309;

function rfc10073MPrime(message) {
  const contextBytes = Buffer.from(CONTEXT, "ascii");
  const digest = createHash("sha512").update(message).digest();
  return Buffer.concat([RFC10073_PREFIX, Buffer.from(LABEL, "ascii"), Buffer.from([contextBytes.length]), contextBytes, digest]);
}

let mldsaGen;
try {
  mldsaGen = generateKeyPairSync("ml-dsa-65");
} catch (e) {
  console.error(
    `scripts/seal-hybrid-example.mjs requires Node >= 24.8 for ML-DSA-65 key generation (got ${process.version}): ${e.message}`
  );
  process.exit(1);
}

const text = readFileSync(MANIFEST, "utf8");
const message = Buffer.from(text, "utf8");

// -- Top-level EdDSA signature, exactly as scripts/seal-example.mjs does ----
const edTop = generateKeyPairSync("ed25519");
const topSignature = cryptoSign(null, message, edTop.privateKey).toString("base64");
const topPublicKey = edTop.publicKey.export({ type: "spki", format: "der" }).toString("base64");

// -- Additional ML-DSA-65-Ed25519 hybrid signature over the SAME message ---
const edHybrid = generateKeyPairSync("ed25519");
const mPrime = rfc10073MPrime(message);
const mldsaSig = cryptoSign(null, mPrime, { key: mldsaGen.privateKey, context: Buffer.from(LABEL, "ascii") });
const edSig = cryptoSign(null, mPrime, edHybrid.privateKey);
if (mldsaSig.length !== MLDSA_SIGNATURE_LEN) throw new Error(`unexpected ML-DSA signature length ${mldsaSig.length}`);
if (edSig.length !== 64) throw new Error(`unexpected Ed25519 signature length ${edSig.length}`);
const hybridSignature = Buffer.concat([mldsaSig, edSig]);

const mldsaPubDer = mldsaGen.publicKey.export({ type: "spki", format: "der" });
const mldsaPubRaw = mldsaPubDer.subarray(mldsaPubDer.length - MLDSA_PUBLIC_KEY_LEN);
const edHybridPubDer = edHybrid.publicKey.export({ type: "spki", format: "der" });
const edHybridPubRaw = edHybridPubDer.subarray(edHybridPubDer.length - 32);
const hybridPublicKey = Buffer.concat([HYBRID_SPKI_PREFIX, mldsaPubRaw, edHybridPubRaw]);
if (hybridPublicKey.length !== 2005) throw new Error(`unexpected composite public key length ${hybridPublicKey.length}`);
if (hybridSignature.length !== 3373) throw new Error(`unexpected composite signature length ${hybridSignature.length}`);

const envelope = {
  key_id: "sealed-hybrid-eddsa-2026",
  algorithm: "EdDSA",
  public_key: topPublicKey,
  signature: topSignature,
  additional_signatures: [
    {
      key_id: "sealed-hybrid-mldsa65-ed25519-2026",
      algorithm: "ML-DSA-65-Ed25519",
      public_key: hybridPublicKey.toString("base64"),
      signature: hybridSignature.toString("base64"),
    },
  ],
};
writeFileSync(SIG, JSON.stringify(envelope, null, 2) + "\n");
console.log(
  `sealed: ${path.relative(ROOT, SIG)} (dual: top-level EdDSA key sealed-hybrid-eddsa-2026, additional ML-DSA-65-Ed25519 key sealed-hybrid-mldsa65-ed25519-2026, over ${Buffer.byteLength(text)} bytes)`
);

// Self-check: verify this exact envelope through the real CLI's `plan`
// command (the one that actually calls verifyManifestText — `validate`
// does not check signatures at all) before declaring success. A sealing
// script that produces a file the verifier itself rejects is worse than no
// example at all.
try {
  const out = execFileSync(
    "node",
    [path.join(ROOT, "dist", "cli.js"), "plan", "hybrid provenance", "--manifest", DIR, "--json"],
    { encoding: "utf8" }
  );
  const report = JSON.parse(out);
  if (report.signature?.status !== "verified") {
    throw new Error(`expected status 'verified', got: ${JSON.stringify(report.signature)}`);
  }
  console.log(`self-check via 'kcp-agent plan --json' PASSED — signature: ${JSON.stringify(report.signature)}`);
} catch (e) {
  console.error("self-check via the real CLI FAILED:", e.message);
  process.exit(1);
}
