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

import { writeFileSync, mkdirSync } from "node:fs";
import { createPrivateKey, sign as edSign } from "node:crypto";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { verifyResolved } = await import(pathToFileURL(path.join(ROOT, "dist", "verify.js")).href);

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
      "REGISTRY profile: a genuine top-level EdDSA signature verifies; an additional entry names an algorithm this runtime's registry doesn't implement (ML-DSA-65-Ed25519 is vendored data but not yet claimed by src/signature-registry.ts's REGISTRY — that is Port 3) — it is reported as unsupported in `additional`, never silently dropped (RFC-0032 §6.3), and does not change the overall verified status",
    text: TEXT,
    material: {
      rawSignature: envelope({
        key_id: "top-key",
        algorithm: "EdDSA",
        public_key: KEYS.A.pub,
        signature: signWith("A", TEXT),
        additional_signatures: [
          {
            key_id: "future-hybrid-key",
            algorithm: "ML-DSA-65-Ed25519",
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
  writeFileSync(path.join(dir, `${v.name}.json`), JSON.stringify(v, null, 2) + "\n");
}
console.log(`wrote ${inputs.length} vectors to vectors/verify/`);
