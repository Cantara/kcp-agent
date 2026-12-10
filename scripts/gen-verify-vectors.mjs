#!/usr/bin/env node
// Generate the vectors/verify/ corpus (pqc-design/design-v1.md §1.1, §1.8, Port 0-T):
// freeze `verifyResolved(text, material, implemented?) -> SignatureResult` — the
// pure verification core split out of src/verify.ts — against a corpus of
// (text, material) inputs, authored here, with the expected outcome computed by
// running the real reference implementation. test/verify-vectors.test.ts fails
// if the corpus drifts from the implementation.
//
// This corpus pins today's EdDSA-only ("LEGACY" profile, in the design doc's
// terms) behaviour byte for byte, so that a later port adding the
// algorithm-agnostic signature registry (Ports 1-3) cannot silently change an
// existing case's outcome.
//
// Ed25519 keys below are FIXED constants (not freshly generated each run), so
// regenerating this corpus is byte-stable — the generator discipline the design
// doc's §1.8 asks for ("made ... from a fixed test seed"). They are test-only
// keypairs; the corresponding private keys never leave this script.
//
//   npm run build && node scripts/gen-verify-vectors.mjs

import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { createPrivateKey, sign as edSign } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { verifyResolved } = await import(pathToFileURL(path.join(ROOT, "dist", "verify.js")).href);
const { isAlgorithmImplemented } = await import(pathToFileURL(path.join(ROOT, "dist", "signature-registry.js")).href);

// Port 3 (design-v1.md §1.8): "The generator ... refuses to run (non-zero
// exit, clear message) on a runtime where the self-test fails, so a corpus
// can never be frozen from Node 22." The hybrid vectors below need a real
// self-test pass to generate correct `expect` outcomes.
if (!isAlgorithmImplemented("ML-DSA-65-Ed25519")) {
  console.error(
    "gen-verify-vectors.mjs: ML-DSA-65-Ed25519 is not implemented in this runtime (Node >= 24.8 required) " +
      "— refusing to (re)generate the hybrid vectors/verify corpus from a runtime that would freeze wrong answers."
  );
  process.exit(1);
}

// One real hybrid vector, taken from the vendored, externally-produced
// corpus — kcp-agent has no ML-DSA signer (design-v1.md §1.8: "Hybrid ones
// are NOT made by kcp-agent: ML-DSA signing is randomized and kcp-agent has
// no signer"). Reusing the SAME named vector the self-test itself uses
// (src/signature-selftest.ts) keeps this generator's own dependency on the
// vendored corpus to exactly one vector.
const HYBRID_FIXTURE = JSON.parse(readFileSync(path.join(ROOT, "vectors", "signature", "ml-dsa-65-ed25519.json"), "utf8"));
const HYBRID_VALID = HYBRID_FIXTURE.vectors.find((v) => v.name === "kcp-valid");
if (!HYBRID_VALID) throw new Error("vectors/signature/ml-dsa-65-ed25519.json has no 'kcp-valid' vector");
const HYBRID_TEXT = Buffer.from(HYBRID_VALID.message_b64, "base64").toString("utf8");
const HYBRID_PUBLIC_KEY = HYBRID_VALID.public_key; // base64, full composite SPKI DER, 2005 bytes
const HYBRID_SIGNATURE = HYBRID_VALID.signature; // base64, full composite signature, 3373 bytes

// ── fixed test keypairs (ed25519, SPKI/PKCS8 DER, base64) ──────────────────────
const KEYS = {
  A: {
    pub: "MCowBQYDK2VwAyEAaZcm6vo91wF7U4+sAdS+1uQu0Vxz/ZV2RuJOFOa/6e0=",
    priv: "MC4CAQAwBQYDK2VwBCIEIGsqPdmhHOHW/9V0YZIcObg7YuMT8j55vW+SyuUlxJQE",
  },
  B: {
    pub: "MCowBQYDK2VwAyEA2SmKW6Ap4apDiV/Mob8QJPzkN1zL8eJuOL+7ZREzIXQ=",
    priv: "MC4CAQAwBQYDK2VwBCIEIDDvuMUzT2Ek5DYyQL/jcmoRk96FLpKzU/6WLsZ1jNXf",
  },
  C: {
    pub: "MCowBQYDK2VwAyEAQuxa6wqPvKZKofmy//xOQojQwH0hrt4IwdWiefARhWo=",
    priv: "MC4CAQAwBQYDK2VwBCIEIOZBx29R023KxUDq/aKBiOJHVr16aVzqcLJigiuT4sLj",
  },
};

function signWith(keyLabel, text) {
  const key = createPrivateKey({ key: Buffer.from(KEYS[keyLabel].priv, "base64"), format: "der", type: "pkcs8" });
  return edSign(null, Buffer.from(text, "utf8"), key).toString("base64");
}

/** The raw 32-byte public key (no SPKI wrapper), base64 — the SPKI DER's last 32 bytes. */
function rawPub32(keyLabel) {
  return Buffer.from(KEYS[keyLabel].pub, "base64").subarray(-32).toString("base64");
}

/** The raw 32-byte public key, hex. */
function rawPub32Hex(keyLabel) {
  return Buffer.from(KEYS[keyLabel].pub, "base64").subarray(-32).toString("hex");
}

function envelope(fields) {
  return JSON.stringify(fields);
}

const TEXT = "project: signed\nversion: 1.0.0\nunits: []\n";

// ── the corpus ───────────────────────────────────────────────────────────────
// Each entry: { name, description, text, material } — `material` uses `null`
// for an absent field (JSON has no `undefined`; test/verify-vectors.test.ts
// maps null -> undefined before calling verifyResolved, exactly as this
// generator does below).
const inputs = [
  {
    name: "envelope-verified-embedded-key",
    description: "JSON envelope with its own public_key (no declared/pinned key) verifies via the envelope key",
    text: TEXT,
    material: {
      rawSignature: envelope({ key_id: "env-key", algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "envelope-algorithm-case-insensitive-eddsa",
    description: "a lower-case 'eddsa' algorithm name in the envelope is accepted, same as 'EdDSA'",
    text: TEXT,
    material: {
      rawSignature: envelope({ algorithm: "eddsa", public_key: KEYS.A.pub, signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "declared-key-takes-precedence-over-embedded",
    description: "a declared key is used even when the envelope embeds a different (wrong) key — declared key is never shadowed by the envelope's own key",
    text: TEXT,
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.B.pub /* wrong */, signature: signWith("A", TEXT) }),
      declaredKey: KEYS.A.pub, // the real signer
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "raw-signature-file-with-declared-key",
    description: "a raw base64 signature file (not a JSON envelope) verifies against a separately declared key",
    text: TEXT,
    material: {
      rawSignature: signWith("B", TEXT),
      declaredKey: KEYS.B.pub,
      pinnedKey: null,
      manifestKeyId: "raw-sig-key",
      schemeHint: "ed25519",
    },
  },
  {
    name: "raw-signature-file-hex",
    description: "a raw signature file in hex (not base64) is decoded and verifies",
    text: TEXT,
    material: {
      rawSignature: Buffer.from(signWith("B", TEXT), "base64").toString("hex"),
      declaredKey: KEYS.B.pub,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "pinned-key-verified",
    description: "a pinned key with no declared key, and no embedded key in the envelope, verifies via the pinned key",
    text: TEXT,
    material: {
      rawSignature: signWith("C", TEXT),
      declaredKey: null,
      pinnedKey: KEYS.C.pub,
      manifestKeyId: null,
      schemeHint: null,
    },
  },
  {
    name: "pinned-key-overrides-matching-declared-key",
    description: "a pinned key is used even when a declared key is also present (pinned always wins; declared is never even consulted)",
    text: TEXT,
    material: {
      rawSignature: signWith("A", TEXT),
      declaredKey: KEYS.B.pub, // irrelevant: pinned key wins outright
      pinnedKey: KEYS.A.pub,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "pinned-key-mismatch-is-invalid",
    description: "a pinned key that did not produce the signature is invalid, even though the envelope's own key verifies it (fail-closed: a pin is an identity check, not a fallback)",
    text: TEXT,
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: KEYS.B.pub, // a different, valid key — just not the signer
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "tampered-content-is-invalid",
    description: "a correct key and well-formed signature over different bytes than the ones presented is invalid",
    text: TEXT + "tampered: true\n",
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "trailing-newline-tolerated",
    description: "text missing its trailing newline still verifies when the signature was made over the newline-normalized text (end-of-file normalization retry)",
    text: TEXT.replace(/\n+$/, ""), // no trailing newline
    material: {
      // signed WITH the trailing newline that verifyResolved's second candidate restores
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  // The end-of-file retry is "strip every trailing U+000A, append exactly one" —
  // nothing more. The three vectors below pin the parts of that rule the vector
  // above cannot see (it only covers text with no trailing newline at all). A
  // port that reaches for its regex engine's `$` gets these wrong: the Java
  // port's `replaceAll("\\n*$", "\n")` both rejected the first and verified the
  // second, and mangled the third.
  {
    name: "trailing-newlines-surplus-collapsed-to-one",
    description: "text that gained extra trailing newlines still verifies when the signature was made over the text ending in exactly one: the end-of-file retry strips EVERY trailing newline and appends one (not one more, not one fewer)",
    text: TEXT.replace(/\n+$/, "") + "\n\n\n",
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT.replace(/\n+$/, "") + "\n") }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "trailing-newlines-signed-with-two-received-with-one-is-invalid",
    description: "the end-of-file retry only ever produces text ending in exactly ONE newline: a signature made over text ending in two does not verify against the text ending in one (neither the exact bytes nor the normalized candidate is what was signed)",
    text: TEXT.replace(/\n+$/, "") + "\n",
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT.replace(/\n+$/, "") + "\n\n") }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "trailing-carriage-return-is-not-a-newline",
    description: "only U+000A is stripped by the end-of-file retry: text ending in a lone carriage return gets one newline appended after it, so it verifies against a signature made over the CRLF-terminated text (and a port whose regex treats \\r as a line terminator would not)",
    text: TEXT.replace(/\n+$/, "") + "\r",
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT.replace(/\n+$/, "") + "\r\n") }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "signature-wrong-byte-length-is-invalid",
    description: "a signature that decodes to something other than 64 bytes is invalid before any cryptography runs",
    text: TEXT,
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: Buffer.from("too short").toString("base64") }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "signature-undecodable-is-invalid",
    description: "signature material that doesn't decode as base64, hex, or PEM at all is invalid, same detail as a wrong byte length",
    text: TEXT,
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: "!!!not-decodable!!!" }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "unsupported-envelope-algorithm-is-unverifiable",
    description: "an envelope naming an algorithm other than ed25519/EdDSA is unverifiable, not invalid — unknown, not wrong",
    text: TEXT,
    material: {
      rawSignature: envelope({ key_id: "rsa-key", algorithm: "rsa-4096", public_key: "irrelevant", signature: "irrelevant" }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: "manifest-key",
      schemeHint: "ed25519",
    },
  },
  {
    name: "signature-load-error-is-unverifiable",
    description: "a signature that could not be fetched/read is unverifiable, and carries no keyId (today's exact shape)",
    text: TEXT,
    material: {
      rawSignature: { error: "404 Not Found" },
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: "would-be-ignored",
      schemeHint: "ed25519",
    },
  },
  {
    name: "declared-key-load-error-falls-back-to-embedded-key",
    description: "when the declared key can't be loaded but the envelope embeds its own key, verification falls back to the embedded key and still succeeds — though the detail still says 'declared key' (today's exact, slightly misleading, text — pinned so a future port doesn't accidentally fix and thereby change it)",
    text: TEXT,
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT) }),
      declaredKey: { error: "ENOENT: no such file or directory" },
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "declared-key-load-error-no-embedded-key-is-unverifiable",
    description: "when the declared key can't be loaded and there is no embedded key to fall back to (raw signature file), verification is unverifiable",
    text: TEXT,
    material: {
      rawSignature: signWith("A", TEXT),
      declaredKey: { error: "ENOENT: no such file or directory" },
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "pinned-key-load-error-never-falls-back",
    description: "when the pinned key can't be loaded, there is no fallback to a declared or embedded key even if one would verify — the pin is a hard requirement",
    text: TEXT,
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: { error: "ENOENT: no such file or directory" },
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "no-public-key-available-is-unverifiable",
    description: "no pinned key, no declared key, and a raw (non-envelope) signature with nothing embedded — there is simply no key to check against",
    text: TEXT,
    material: {
      rawSignature: signWith("A", TEXT),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: null,
    },
  },
  {
    name: "cannot-import-public-key-is-unverifiable",
    description: "key material that decodes to bytes but isn't a valid key (wrong length) fails at import, not at the cryptographic check",
    text: TEXT,
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: Buffer.alloc(10, 7).toString("base64"), signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "key-id-from-manifest-when-envelope-has-none",
    description: "the manifest's own key_id is reported when the signature envelope (here: none — a raw file) doesn't supply one",
    text: TEXT,
    material: {
      rawSignature: signWith("A", TEXT),
      declaredKey: KEYS.A.pub,
      pinnedKey: null,
      manifestKeyId: "manifest-key-2026",
      schemeHint: "ed25519",
    },
  },
  {
    name: "key-id-overridden-by-envelope",
    description: "the signature envelope's own key_id overrides the manifest's key_id",
    text: TEXT,
    material: {
      rawSignature: envelope({ key_id: "envelope-key-2026", algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: "manifest-key-2026",
      schemeHint: "ed25519",
    },
  },
  {
    name: "raw-32-byte-key-base64",
    description: "a raw (non-SPKI) 32-byte ed25519 public key, base64, is recognized and imported",
    text: TEXT,
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: rawPub32("A"), signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "raw-32-byte-key-hex",
    description: "a raw 32-byte ed25519 public key in hex is recognized and imported",
    text: TEXT,
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: rawPub32Hex("A"), signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "pem-wrapped-key",
    description: "a PEM-wrapped SPKI public key is decoded the same as its base64 DER form",
    text: TEXT,
    material: {
      rawSignature: envelope({
        algorithm: "EdDSA",
        public_key: `-----BEGIN PUBLIC KEY-----\n${KEYS.A.pub}\n-----END PUBLIC KEY-----`,
        signature: signWith("A", TEXT),
      }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "whitespace-in-base64-signature-tolerated",
    description: "whitespace embedded in a base64 signature (e.g. from a wrapped file) is stripped before decoding",
    text: TEXT,
    material: {
      rawSignature: envelope({
        algorithm: "EdDSA",
        public_key: KEYS.A.pub,
        signature: signWith("A", TEXT).replace(/(.{8})/g, "$1\n"),
      }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "implemented-predicate-not-consulted-for-eddsa",
    description: "EdDSA needs no self-test (pqc-design/design-v1.md §3): a verification that would otherwise succeed is unaffected even if `implemented` returns false for every algorithm name — proves the predicate is wired through but not yet load-bearing, ahead of the signature registry (Port 1+)",
    text: TEXT,
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
    implementedReturnsFalse: true,
  },
  // ── Port 2: REGISTRY profile (pqc-design/design-v1.md §1.2-§1.4) ──────────
  // Every case below carries an `additional_signatures` member (even an
  // empty array, for the "unregistered algorithm" and strict-parsing-edge
  // cases) so classifyProfile() routes it to REGISTRY rather than LEGACY —
  // see src/signature-envelope.ts's classifyProfile doc comment for exactly
  // why a bare unregistered-algorithm envelope with NO additional_signatures
  // stays on LEGACY instead (the pre-existing
  // unsupported-envelope-algorithm-is-unverifiable.json vector above).
  {
    name: "registry-dual-eddsa-verified",
    description:
      "REGISTRY profile: a top-level EdDSA signature plus a genuinely different, independently-verified additional EdDSA signature — both verify, overall status is verified, and the additional candidate is reported",
    text: TEXT,
    material: {
      rawSignature: envelope({
        key_id: "top-key",
        algorithm: "EdDSA",
        public_key: KEYS.A.pub,
        signature: signWith("A", TEXT),
        additional_signatures: [
          { key_id: "additional-key", algorithm: "EdDSA", public_key: KEYS.B.pub, signature: signWith("B", TEXT) },
        ],
      }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: null,
    },
  },
  {
    name: "registry-malformed-additional-entry-is-invalid-despite-genuine-top",
    description:
      "REGISTRY profile: the top-level signature is genuine and would verify on its own, but one additional_signatures element is missing a required member (RFC-0032 §6.2 rule 4) — the whole envelope is invalid, not silently reduced to the top-level result (RFC-0032 §6.3: never silently dropped)",
    text: TEXT,
    material: {
      rawSignature: envelope({
        key_id: "top-key",
        algorithm: "EdDSA",
        public_key: KEYS.A.pub,
        signature: signWith("A", TEXT),
        additional_signatures: [
          { key_id: "broken-additional", algorithm: "EdDSA", public_key: KEYS.B.pub /* signature omitted */ },
        ],
      }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: null,
    },
  },
  {
    name: "registry-oversize-envelope-is-invalid",
    description:
      "REGISTRY profile strict parsing: an envelope over RFC-0032 §3.3 rule 1's 65536-byte cap is malformed regardless of how well-formed its real members are",
    text: TEXT,
    material: {
      rawSignature: envelope({
        key_id: "top-key",
        algorithm: "EdDSA",
        public_key: KEYS.A.pub,
        signature: signWith("A", TEXT),
        additional_signatures: [],
        // An unknown top-level member, ignored by §3.2 but still counted
        // toward the §3.3 rule 1 size cap.
        padding: "x".repeat(70000),
      }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: null,
    },
  },
  {
    name: "registry-duplicate-member-is-invalid",
    description:
      "REGISTRY profile strict parsing: a repeated top-level member name (here: algorithm, twice) is malformed per RFC-0032 §3.3 rule 5, even though every JSON.parse in this codebase would silently take the last occurrence",
    text: TEXT,
    material: {
      // Hand-written, not JSON.stringify(...) — a JS object literal cannot
      // express a duplicate key.
      rawSignature: `{"key_id":"top-key","algorithm":"EdDSA","algorithm":"EdDSA","public_key":${JSON.stringify(KEYS.A.pub)},"signature":${JSON.stringify(signWith("A", TEXT))},"additional_signatures":[]}`,
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: null,
    },
  },
  {
    name: "registry-unregistered-algorithm-is-unverifiable",
    description:
      "REGISTRY profile: a well-formed envelope (routed to REGISTRY by its empty additional_signatures member) naming a top-level algorithm this runtime's registry has no row for is unverifiable, not invalid — unknown, not wrong, mirroring LEGACY's own 'unsupported signature algorithm' text (design-v1.md §1.3 Decision D2)",
    text: TEXT,
    material: {
      rawSignature: envelope({
        key_id: "top-key",
        algorithm: "rsa-9999",
        public_key: KEYS.A.pub,
        signature: signWith("A", TEXT),
        additional_signatures: [],
      }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: null,
    },
  },
  {
    name: "registry-additional-unsupported-algorithm-not-dropped",
    description:
      "REGISTRY profile: a genuine top-level EdDSA signature verifies; an additional entry names an algorithm no row in this runtime's registry has ever heard of (not ML-DSA-65-Ed25519 — Port 3 claims that row for real now; see the Port-3 hybrid vectors below for its own unsupported-on-this-runtime case, registry-dual-eddsa-and-hybrid-additional's expect_if_unsupported) — it is reported as unsupported in `additional`, never silently dropped (RFC-0032 §6.3), and does not change the overall verified status",
    text: TEXT,
    material: {
      rawSignature: envelope({
        key_id: "top-key",
        algorithm: "EdDSA",
        public_key: KEYS.A.pub,
        signature: signWith("A", TEXT),
        additional_signatures: [
          {
            key_id: "future-algorithm-key",
            algorithm: "rsa-9999", // genuinely unregistered by any row, now and always
            public_key: KEYS.B.pub, // placeholder; never decoded — the row isn't found before that
            signature: signWith("B", TEXT), // placeholder, same reason
          },
        ],
      }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: null,
    },
  },
  {
    name: "registry-pinned-key-verified",
    description:
      "REGISTRY profile, Decision D3: a pinned key matching the top-level candidate's own algorithm and key bytes grants standing — verified '(pinned key)', same shape as LEGACY's own pinned-key case",
    text: TEXT,
    material: {
      rawSignature: envelope({
        key_id: "top-key",
        algorithm: "EdDSA",
        public_key: KEYS.A.pub,
        signature: signWith("A", TEXT),
        additional_signatures: [],
      }),
      declaredKey: null,
      pinnedKey: KEYS.A.pub,
      manifestKeyId: null,
      schemeHint: null,
    },
  },
  {
    name: "registry-pinned-key-mismatch-is-invalid",
    description:
      "REGISTRY profile, Decision D3 rule 3: a pinned EdDSA key that matches no candidate's key bytes is invalid, even though the envelope's own top-level signature verifies under its own (different) embedded key — a pin is an identity check, not a fallback",
    text: TEXT,
    material: {
      rawSignature: envelope({
        key_id: "top-key",
        algorithm: "EdDSA",
        public_key: KEYS.A.pub,
        signature: signWith("A", TEXT),
        additional_signatures: [],
      }),
      declaredKey: null,
      pinnedKey: KEYS.B.pub, // a different, valid key — just not the signer
      manifestKeyId: null,
      schemeHint: null,
    },
  },
  // ── Port 2b: RFC-0032 §3.3 grace period (pqc-design/design-v1.md "grace
  // period" decision, 2026-12-09) — src/signature-envelope.ts's
  // `gracePeriodWarningsFor`, called from src/verify.ts's
  // `verifyLegacyProfile`. These are LEGACY-profile envelopes (no
  // `additional_signatures` member, so classifyProfile() still routes them
  // here, exactly as Port 2 left it) that ALSO violate an RFC-0032 §3.3
  // strict-parsing rule. The grace period's whole point: `status`/`detail`
  // must be byte-identical to what LEGACY has always produced for this
  // shape — only the additive `warnings` field is new.
  {
    name: "grace-period-missing-key-id-is-verified-with-warning",
    description:
      "grace period: an ordinary, single-signature EdDSA envelope with no key_id (today's common real-world shape — exactly what the pre-existing envelope-algorithm-case-insensitive-eddsa.json etc. already pin) still reports 'verified', unchanged — but now carries a warnings entry naming RFC-0032 §3.3 rule 6 (missing key_id), which strict REGISTRY parsing would reject",
    text: TEXT,
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "grace-period-duplicate-member-is-verified-with-warning",
    description:
      "grace period: an ordinary, single-signature EdDSA envelope that repeats a top-level member name (here: algorithm, twice — RFC-0032 §3.3 rule 5) still reports 'verified', unchanged, with a warnings entry naming the duplicate-member rule — proving the grace period evaluates every §3.3 rule on this path, not only the missing-key_id case",
    text: TEXT,
    material: {
      // Hand-written, not JSON.stringify(...): a JS object literal cannot
      // express a duplicate key. No additional_signatures member at all, so
      // classifyProfile() routes this to LEGACY, not REGISTRY.
      rawSignature: `{"algorithm":"EdDSA","algorithm":"EdDSA","public_key":${JSON.stringify(KEYS.A.pub)},"signature":${JSON.stringify(signWith("A", TEXT))}}`,
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  {
    name: "grace-period-does-not-weaken-genuine-tamper-detection",
    description:
      "grace period does NOT soften real crypto-failure detection: this envelope has the exact same RFC-0032 §3.3 rule 6 violation (no key_id) as the two vectors above, but its signature is over different bytes than the ones presented (genuinely tampered) — still 'invalid', with no warnings field at all, exactly as LEGACY reported this case before the grace period existed",
    text: TEXT + "tampered: true\n",
    material: {
      rawSignature: envelope({ algorithm: "EdDSA", public_key: KEYS.A.pub, signature: signWith("A", TEXT) }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: "ed25519",
    },
  },
  // ── Port 3: the ML-DSA-65-Ed25519 hybrid row (pqc-design/design-v1.md
  // §1.6 "Port 3"; RFC-0033 §4-§6) ───────────────────────────────────────
  // These four cases all sign HYBRID_TEXT (the exact message the vendored
  // vectors/signature/ml-dsa-65-ed25519.json 'kcp-valid' vector's ML-DSA/
  // Ed25519 signature was produced over), because kcp-agent has no ML-DSA
  // signer of its own (design-v1.md §1.8) — HYBRID_PUBLIC_KEY/HYBRID_SIGNATURE
  // are that vector's real, externally-produced bytes, reused verbatim.
  // Each carries `expect_if_unsupported` (design-v1.md §1.8): the outcome
  // this same core produces when the hybrid row's self-test fails (e.g.
  // Node < 24.8) — test/verify-vectors.test.ts picks between `expect` and
  // `expect_if_unsupported` based on the ACTUAL runtime it is running on.
  {
    name: "registry-hybrid-only-verified",
    description:
      "REGISTRY profile, Port 3: a top-level ML-DSA-65-Ed25519 (hybrid-only) signature verifies on its own — algorithm/quantumSafe populated for the hybrid row",
    text: HYBRID_TEXT,
    material: {
      rawSignature: envelope({
        key_id: "hybrid-key",
        algorithm: "ML-DSA-65-Ed25519",
        public_key: HYBRID_PUBLIC_KEY,
        signature: HYBRID_SIGNATURE,
        additional_signatures: [],
      }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: null,
    },
    expectIfUnsupportedAlgorithm: "ML-DSA-65-Ed25519",
  },
  {
    name: "registry-dual-eddsa-and-hybrid-additional",
    description:
      "REGISTRY profile, Port 3 (RFC-0033 §5.2 'dual'): a top-level EdDSA signature plus a genuinely verifying ML-DSA-65-Ed25519 additional signature — RFC-0033 R3's point made concrete: without a pinned hybrid key, the result is driven by the EdDSA top level (algorithm 'EdDSA', quantumSafe false) exactly as if the hybrid weren't there, while `additional` still reports the hybrid candidate's own outcome",
    text: HYBRID_TEXT,
    material: {
      rawSignature: envelope({
        key_id: "top-key",
        algorithm: "EdDSA",
        public_key: KEYS.A.pub,
        signature: signWith("A", HYBRID_TEXT),
        additional_signatures: [
          { key_id: "hybrid-key", algorithm: "ML-DSA-65-Ed25519", public_key: HYBRID_PUBLIC_KEY, signature: HYBRID_SIGNATURE },
        ],
      }),
      declaredKey: null,
      pinnedKey: null,
      manifestKeyId: null,
      schemeHint: null,
    },
    expectIfUnsupportedAlgorithm: "ML-DSA-65-Ed25519",
  },
  {
    name: "registry-pinned-hybrid-key-verified",
    description:
      "REGISTRY profile, Port 3, Decision D3: a pinned hybrid key matching the top-level candidate's own algorithm and key bytes grants standing — verified '(pinned key)', algorithm/quantumSafe report the hybrid row (RFC-0033 §6.1's quantum-safe-pin equivalent, design-v1.md §4 point 1)",
    text: HYBRID_TEXT,
    material: {
      rawSignature: envelope({
        key_id: "hybrid-key",
        algorithm: "ML-DSA-65-Ed25519",
        public_key: HYBRID_PUBLIC_KEY,
        signature: HYBRID_SIGNATURE,
        additional_signatures: [],
      }),
      declaredKey: null,
      pinnedKey: HYBRID_PUBLIC_KEY,
      manifestKeyId: null,
      schemeHint: null,
    },
    expectIfUnsupportedAlgorithm: "ML-DSA-65-Ed25519",
  },
  {
    name: "registry-pinned-hybrid-key-downgrade-is-invalid",
    description:
      "REGISTRY profile, Port 3 (RFC-0033 T13, design-v1.md §1.4 rule 3): a pinned hybrid key, but the envelope offers only an EdDSA signature (the attacker-controlled downgrade case) — invalid, never silently accepted on the weaker algorithm just because a genuine EdDSA signature is present; same outcome whether or not this runtime implements the hybrid row (the pinned algorithm never has a candidate to check at all), so this is the one Port-3 case with no expect_if_unsupported variant",
    text: HYBRID_TEXT,
    material: {
      rawSignature: envelope({
        key_id: "top-key",
        algorithm: "EdDSA",
        public_key: KEYS.A.pub,
        signature: signWith("A", HYBRID_TEXT),
        additional_signatures: [],
      }),
      declaredKey: null,
      pinnedKey: HYBRID_PUBLIC_KEY,
      manifestKeyId: null,
      schemeHint: null,
    },
  },
];

function toMaterialArg(v) {
  const m = { ...v.material };
  for (const k of Object.keys(m)) if (m[k] === null) delete m[k];
  return m;
}

const dir = path.join(ROOT, "vectors", "verify");
mkdirSync(dir, { recursive: true });
for (const v of inputs) {
  const implemented = v.implementedReturnsFalse ? () => false : undefined;
  v.expect = await verifyResolved(v.text, toMaterialArg(v), implemented);
  // Port 3 (design-v1.md §1.8): "Every vector that touches the hybrid row
  // carries both outcomes from the first PR that adds it." Computed by
  // running the SAME core with a predicate that turns just that one
  // algorithm off — never by hand-writing a second expectation.
  if (v.expectIfUnsupportedAlgorithm) {
    const alg = v.expectIfUnsupportedAlgorithm;
    delete v.expectIfUnsupportedAlgorithm;
    const forcedOff = (name) => name !== alg;
    v.expect_if_unsupported = { [alg]: await verifyResolved(v.text, toMaterialArg(v), forcedOff) };
  }
  writeFileSync(path.join(dir, `${v.name}.json`), JSON.stringify(v, null, 2) + "\n");
}
console.log(`wrote ${inputs.length} vectors to vectors/verify/`);
