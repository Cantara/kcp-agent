// Algorithm-agnostic signature registry — Port 1 of the design in
// .claude/pqc-design/design-v1.md (§1.6, §2 Decision D4, §3). This introduces
// the registry/dispatch CONCEPT with ONE row, EdDSA, so src/verify.ts's
// LEGACY profile has a single Ed25519 call site instead of an inline
// `webcrypto.subtle.verify("Ed25519", ...)`. No new cryptography and no new
// algorithm are reachable through this file — that is Port 2 (strict
// REGISTRY profile) and Port 3 (the ML-DSA-65+Ed25519 hybrid row).
//
// Row data is copied field for field from the vendored, pinned copy at
// vectors/signature/registry/signature-algorithms.json (see
// vectors/signature/PROVENANCE.json) — RFC-0032 §4.5 requires each
// implementation to keep the registry as a constant table in its own code,
// never loaded at run time, with a test (test/signature-registry.test.ts)
// comparing every row this code claims against that vendored file.
//
// `verifyCandidate` is the pure dispatch function RFC-0032 §10 calls the
// "dispatch test" (test/signature-dispatch.test.ts, against
// vectors/signature/dispatch-synthetic-row.json): given a table, a fully
// decoded candidate (raw public key + signature bytes), and a message, it
// finds the row by name, enforces the row's declared byte lengths before any
// cryptography, and runs the row's construction. It is never given the
// production table with an extra row spliced in — there is no code path that
// does that (design-v1.md §1.1).
//
// src/verify.ts's LEGACY profile does NOT call `verifyCandidate`: that
// function's exact-length gate (`public_key_len`/`signature_len`) only
// matches the REGISTRY profile's strict, already-SPKI-decoded candidates.
// LEGACY's lenient decoder also accepts a raw 32-byte key with no SPKI
// wrapper (today's documented behaviour, pinned by vectors/verify/
// raw-32-byte-key-*.json) — enforcing `public_key_len === 44` there would be
// a behaviour change Port 1 must not make. Instead, LEGACY imports the key
// itself exactly as before and calls `CONSTRUCTIONS["ed25519-pure"]` — the
// same construction function `verifyCandidate` uses — directly with the
// already-imported key. That is the "single Ed25519 call site per language"
// design-v1.md §1.6 asks for: one function doing the actual
// `webcrypto.subtle.verify` call, reachable either by the lenient resolve
// layer (today) or by strict candidate dispatch (Port 2+).
//
// Port 3 (design-v1.md §1.6, "Port 3" in the PR breakdown; RFC-0033 §4) adds
// the second row, `ML-DSA-65-Ed25519`, and its construction
// `rfc10073-mldsa-ed25519`. This is reachable ONLY through the REGISTRY
// profile's strict candidate dispatch (`verifyCandidate` below) — LEGACY is
// untouched by this port, does not import this row, and cannot reach it
// (design-v1.md §1.2: "the hybrid algorithm is reachable only through the
// strict path"). Unlike `ed25519-pure`, this construction needs TWO
// independently-imported keys (an ML-DSA-65 key and an Ed25519 key, both
// node:crypto `KeyObject`s, not `webcrypto.CryptoKey`s — node:crypto's
// ML-DSA support has no WebCrypto surface), so it cannot be expressed as the
// single-pre-imported-`webcrypto.CryptoKey` `Construction` shape Port 1
// defined for `ed25519-pure`. Rather than widening that shape (and touching
// `importRowKey`/`CONSTRUCTIONS`, which LEGACY's own call site in
// src/verify.ts also uses with an already-imported key — see that file's
// module doc), this row dispatches through a second, parallel map,
// `RAW_CONSTRUCTIONS`, whose functions take the row and the RAW (not yet
// imported) candidate bytes and do their own key import(s). `verifyCandidate`
// checks `RAW_CONSTRUCTIONS` first (see below); `ed25519-pure` and LEGACY are
// therefore completely unaffected by this addition.

import { webcrypto, createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import {
  MLDSA65_ED25519_SELFTEST_MESSAGE_B64,
  MLDSA65_ED25519_SELFTEST_PUBLIC_KEY_B64,
  MLDSA65_ED25519_SELFTEST_VALID_SIGNATURE_B64,
  MLDSA65_ED25519_SELFTEST_EMPTY_MLDSA_CONTEXT_SIGNATURE_B64,
  MLDSA65_ED25519_SELFTEST_TAMPERED_ED25519_SIGNATURE_B64,
} from "./signature-selftest.js";

/** A row of the signature algorithm registry, field for field as the
 *  vendored vectors/signature/registry/signature-algorithms.json has it. */
export interface SignatureAlgorithmRow {
  name: string;
  quantum_safe: boolean;
  spki_prefix_hex: string;
  public_key_len: number;
  signature_len: number;
  construction: string;
  params: Record<string, unknown>;
}

/**
 * The production registry table. Port 1 claimed only the EdDSA row; Port 3
 * (design-v1.md §1.6) adds `ML-DSA-65-Ed25519`, field for field identical to
 * the vendored vectors/signature/registry/signature-algorithms.json row
 * (test/signature-registry.test.ts compares every claimed row against that
 * file). It is reachable only through the REGISTRY profile's strict
 * candidate dispatch (`verifyCandidate`) — never through LEGACY.
 */
export const REGISTRY: readonly SignatureAlgorithmRow[] = [
  {
    name: "EdDSA",
    quantum_safe: false,
    spki_prefix_hex: "302a300506032b6570032100",
    public_key_len: 44,
    signature_len: 64,
    construction: "ed25519-pure",
    params: {},
  },
  {
    name: "ML-DSA-65-Ed25519",
    quantum_safe: true,
    spki_prefix_hex: "308207d1300a06082b06010505070630038207c100",
    public_key_len: 2005,
    signature_len: 3373,
    construction: "rfc10073-mldsa-ed25519",
    params: {
      mldsa_parameter_set: "ML-DSA-65",
      mldsa_public_key_len: 1952,
      mldsa_signature_len: 3309,
      label: "COMPSIG-MLDSA65-Ed25519-SHA512",
      context: "KCP-MANIFEST-SIG-V1",
    },
  },
];

/** Look up a row by its registered name, or `undefined` if unregistered. */
export function findRow(table: readonly SignatureAlgorithmRow[], name: string): SignatureAlgorithmRow | undefined {
  return table.find((r) => r.name === name);
}

/**
 * A construction is the raw cryptographic primitive only: given an
 * ALREADY-IMPORTED key, exact signature bytes, and exact message bytes,
 * return whether they verify. No decoding, no length checks, no key import —
 * those are the candidate dispatch's job (`verifyCandidate`, below) or the
 * resolve layer's (src/verify.ts's lenient LEGACY decoder). Keeping those out
 * of the construction is what lets both profiles share one function per
 * algorithm.
 */
export type Construction = (
  key: webcrypto.CryptoKey,
  signature: Uint8Array,
  message: Uint8Array
) => Promise<boolean>;

export const CONSTRUCTIONS: Record<string, Construction> = {
  "ed25519-pure": (key, signature, message) => webcrypto.subtle.verify("Ed25519", key, signature, message),
};

/** Import a row's public key bytes as the key type its construction expects. */
async function importRowKey(row: SignatureAlgorithmRow, publicKey: Uint8Array): Promise<webcrypto.CryptoKey> {
  if (row.construction === "ed25519-pure") {
    return webcrypto.subtle.importKey("spki", publicKey, { name: "Ed25519" }, false, ["verify"]);
  }
  throw new Error(`no key importer for construction '${row.construction}'`);
}

// ── Port 3: construction `rfc10073-mldsa-ed25519` (RFC-0033 §4) ────────────
//
// Hand-ported from knowledge-context-protocol's shared/src/signature.ts
// (commit b5d39abdcf7719c9145634c085b9ed5f3dfba514, tag v0.34.0 — the same
// commit vectors/signature/PROVENANCE.json pins), per design-v1.md §1.6:
// "The code is hand-ported with the main repo file as the reference ... an
// independent port that passes the same external vectors is worth more as
// evidence than a copy." Verified against all 26 vectors of
// vectors/signature/ml-dsa-65-ed25519.json (test/signature-mldsa-vectors.test.ts).

/** RFC 10073 §2.2's fixed 32-byte ASCII prefix of every composite M'. */
const RFC10073_PREFIX = Buffer.from("CompositeAlgorithmSignatures2025", "ascii");

/**
 * SubjectPublicKeyInfo prefix for a STANDALONE (non-composite) ML-DSA-65
 * public key: NIST OID 2.16.840.1.101.3.4.3.18 (`id-ml-dsa-65`), no
 * parameters. This is a *different* AlgorithmIdentifier from the composite
 * key's own prefix in REGISTRY (OID 1.3.6.1.5.5.7.6.48,
 * `id-MLDSA65-Ed25519-SHA512`): the composite SPKI's 1952-byte ML-DSA-65
 * component is raw key material (RFC-0033 §3.3) that must be re-wrapped in
 * its own SPKI before `createPublicKey` can import it — node:crypto only
 * imports a full SubjectPublicKeyInfo, never raw key bytes (RFC-0033 §12.1).
 */
const MLDSA65_SPKI_PREFIX = Buffer.from("308207b2300b0609608648016503040312038207a100", "hex");

/** SubjectPublicKeyInfo prefix for a standalone Ed25519 public key
 *  (RFC 8410) — the same bytes as the `EdDSA` row's `spki_prefix_hex` above,
 *  repeated here as its own literal so this construction's correctness does
 *  not depend on REGISTRY's row order or on that row never changing. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/** The `params` fields `rfc10073-mldsa-ed25519` reads off a row (RFC-0033 §4.1). */
interface Rfc10073MldsaEd25519Params {
  mldsa_public_key_len: number;
  mldsa_signature_len: number;
  label: string;
  context: string;
}

/**
 * RFC 10073 §3.3's message representative M' (RFC-0033 §4.1): the
 * application context is bound into M' itself — it is never passed as
 * either primitive's own context argument (RFC-0033 §4.3).
 */
function rfc10073MPrime(label: string, context: string, message: Uint8Array): Buffer {
  const labelBytes = Buffer.from(label, "ascii");
  const contextBytes = Buffer.from(context, "ascii");
  if (contextBytes.length > 255) {
    // RFC-0033 §4.1: the context length is encoded as one unsigned byte. No
    // registered row's context comes close to this; refuse rather than
    // silently truncate the length prefix if one ever did.
    throw new RangeError("RFC 10073 application context must be at most 255 bytes");
  }
  const digest = createHash("sha512").update(message).digest();
  return Buffer.concat([RFC10073_PREFIX, labelBytes, Buffer.from([contextBytes.length]), contextBytes, digest]);
}

/**
 * Construction `rfc10073-mldsa-ed25519` (RFC-0033 §4.2): Composite ML-DSA per
 * RFC 10073 §3.3, for ML-DSA-65 + Ed25519 + SHA-512. Written as two explicit,
 * named calls, never one opaque "verify the composite" library call on the
 * verification path (RFC-0033 §4.2, §12.1).
 *
 * `contextOverride` exists ONLY for the function-level vector test
 * (test/signature-mldsa-vectors.test.ts) and the self-test below: the 26
 * vectors in vectors/signature/ml-dsa-65-ed25519.json each carry their own
 * `context_b64` to test the construction's context handling directly, while
 * the production row fixes its application context to `KCP-MANIFEST-SIG-V1`
 * (design-v1.md §1.8: "the construction function under test takes the
 * application context as a parameter while the production row fixes it").
 * Production dispatch (`verifyCandidate` below) never passes it.
 */
export function verifyRfc10073MldsaEd25519(
  row: SignatureAlgorithmRow,
  publicKeyDer: Uint8Array,
  signature: Uint8Array,
  message: Uint8Array,
  contextOverride?: string
): boolean {
  const p = row.params as unknown as Rfc10073MldsaEd25519Params;
  const prefix = Buffer.from(row.spki_prefix_hex, "hex");

  if (
    publicKeyDer.length !== row.public_key_len ||
    !Buffer.from(publicKeyDer).subarray(0, prefix.length).equals(prefix) ||
    signature.length !== row.signature_len
  ) {
    return false;
  }

  const raw = Buffer.from(publicKeyDer).subarray(prefix.length);
  const mldsaPublicKeyRaw = raw.subarray(0, p.mldsa_public_key_len);
  const ed25519PublicKeyRaw = raw.subarray(p.mldsa_public_key_len);
  const sigBuf = Buffer.from(signature);
  const mldsaSignature = sigBuf.subarray(0, p.mldsa_signature_len);
  const ed25519Signature = sigBuf.subarray(p.mldsa_signature_len);

  const context = contextOverride !== undefined ? contextOverride : p.context;
  const mPrime = rfc10073MPrime(p.label, context, message);

  // Call 1: FIPS 204 ML-DSA.Verify, pure mode. Its own context argument is
  // the Label — NEVER the application context (RFC-0033 §4.3: "there are two
  // different context strings ctx at play").
  let mldsaOk: boolean;
  try {
    const mldsaPublicKey = createPublicKey({
      key: Buffer.concat([MLDSA65_SPKI_PREFIX, mldsaPublicKeyRaw]),
      format: "der",
      type: "spki",
    });
    mldsaOk =
      mldsaPublicKey.asymmetricKeyType === "ml-dsa-65" &&
      cryptoVerify(null, mPrime, { key: mldsaPublicKey, context: Buffer.from(p.label, "ascii") }, mldsaSignature);
  } catch {
    // RFC-0033 §4.2: "An error raised by either primitive ... makes that
    // component's result false. It is never an unhandled error."
    mldsaOk = false;
  }

  // Call 2: RFC 8032 Ed25519 verification, pure mode — no context argument.
  let ed25519Ok: boolean;
  try {
    const ed25519PublicKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, ed25519PublicKeyRaw]),
      format: "der",
      type: "spki",
    });
    ed25519Ok = ed25519PublicKey.asymmetricKeyType === "ed25519" && cryptoVerify(null, mPrime, ed25519PublicKey, ed25519Signature);
  } catch {
    ed25519Ok = false;
  }

  // RFC-0033 §4.2: "The result is the conjunction of two separate
  // verifications. A verifier MUST NOT accept when only one of them
  // succeeds, and there is no input, option or policy under which one
  // component is enough."
  return mldsaOk && ed25519Ok;
}

/**
 * Constructions that need more than one imported key (today: just the
 * hybrid) and so cannot fit the single-`webcrypto.CryptoKey` `Construction`
 * shape above. `verifyCandidate` consults this map FIRST (see below);
 * `ed25519-pure`/`CONSTRUCTIONS`/`importRowKey` are untouched by its
 * existence.
 */
const RAW_CONSTRUCTIONS: Record<
  string,
  (row: SignatureAlgorithmRow, publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array) => boolean
> = {
  "rfc10073-mldsa-ed25519": (row, publicKey, signature, message) => verifyRfc10073MldsaEd25519(row, publicKey, signature, message),
};

// ── Port 3: capability detection (RFC-0033 §4.5) ────────────────────────────
//
// "Implemented in the current runtime" is decided ONLY by a three-step
// known-answer self-test, never by a version check or by whether a key
// merely imports (RFC-0033 §4.5 gives two Node builds that import an ML-DSA
// key fine and still get verification wrong in opposite ways). EdDSA needs
// no self-test (`isRowImplemented` below hardcodes it to implemented); this
// is the first row that does.

/**
 * Self-tests, keyed by construction name (not by row/algorithm name): the
 * self-test result is a property of the construction's code running against
 * *this* process's crypto backend, so a later row reusing
 * `rfc10073-mldsa-ed25519` would share this entry's outcome with no new one
 * needed. A construction with no entry here (today: `ed25519-pure`) needs
 * none — it is implemented wherever `CONSTRUCTIONS` has it.
 */
const CONSTRUCTION_SELF_TESTS: Record<string, () => boolean> = {
  "rfc10073-mldsa-ed25519": () => {
    const row = findRow(REGISTRY, "ML-DSA-65-Ed25519");
    if (!row) return false; // defensive; REGISTRY always has this row from here on
    try {
      const message = Buffer.from(MLDSA65_ED25519_SELFTEST_MESSAGE_B64, "base64");
      const publicKey = Buffer.from(MLDSA65_ED25519_SELFTEST_PUBLIC_KEY_B64, "base64");

      // RFC-0033 §4.5 point 1: a positive vector, held as a constant, verifies.
      const positive = verifyRfc10073MldsaEd25519(
        row,
        publicKey,
        Buffer.from(MLDSA65_ED25519_SELFTEST_VALID_SIGNATURE_B64, "base64"),
        message
      );
      if (!positive) return false;

      // RFC-0033 §4.5 point 2: the same key/message with the ML-DSA
      // component signed under an EMPTY primitive context must NOT verify —
      // the exact defect of a runtime that imports the key fine and silently
      // ignores the primitive `context` option.
      const emptyMldsaContextRejected = !verifyRfc10073MldsaEd25519(
        row,
        publicKey,
        Buffer.from(MLDSA65_ED25519_SELFTEST_EMPTY_MLDSA_CONTEXT_SIGNATURE_B64, "base64"),
        message
      );
      if (!emptyMldsaContextRejected) return false;

      // RFC-0033 §4.5 point 3: the positive vector with one bit of the
      // Ed25519 component changed must NOT verify — the AND-semantics of
      // §4.2 actually hold, not just the ML-DSA half.
      return !verifyRfc10073MldsaEd25519(
        row,
        publicKey,
        Buffer.from(MLDSA65_ED25519_SELFTEST_TAMPERED_ED25519_SIGNATURE_B64, "base64"),
        message
      );
    } catch {
      // RFC-0033 §4.5: "Any other outcome, including ... an exception,
      // means it is not [implemented]." Never a crash, never a false accept.
      return false;
    }
  },
};

const capabilityCache = new Map<string, boolean>();

/** True if `construction` is one this runtime can actually run, per the
 *  self-test of RFC-0033 §4.5. Memoized once per process — the self-test
 *  runs lazily, on first use, not at module load (design-v1.md §3:
 *  "'Load-time' is implemented as lazy-once ... so `plan` on an unsigned or
 *  EdDSA-only manifest pays nothing"). */
function isConstructionImplemented(construction: string): boolean {
  const cached = capabilityCache.get(construction);
  if (cached !== undefined) return cached;
  const selfTest = CONSTRUCTION_SELF_TESTS[construction];
  const result = selfTest ? selfTest() : true;
  capabilityCache.set(construction, result);
  return result;
}

/**
 * True if `algorithm` is a registered name whose construction this runtime
 * can actually run. This is the REAL self-test predicate production code
 * passes as `AlgorithmImplemented` (src/verify.ts's `verifyManifestText`) —
 * never the `() => true`/`() => false` stand-ins only tests use
 * (design-v1.md §1.1: "Production code always passes the real self-test
 * result").
 */
export function isAlgorithmImplemented(algorithm: string): boolean {
  const row = findRow(REGISTRY, algorithm);
  if (!row) return false;
  const hasConstruction = Boolean(CONSTRUCTIONS[row.construction]) || Boolean(RAW_CONSTRUCTIONS[row.construction]);
  if (!hasConstruction) return false;
  return isConstructionImplemented(row.construction);
}

/**
 * Whether an algorithm name is implemented (a known-answer self-test passed)
 * in this runtime. Threaded through since Port 0-T; no row in Port 1 has a
 * self-test (that starts in Port 3 with the hybrid row). Production code
 * need not pass this; it exists so a later port can supply a real predicate
 * without changing any function's shape again.
 */
export type AlgorithmImplemented = (algorithm: string) => boolean;

/**
 * Whether `row` is usable in this runtime. EdDSA needs no self-test
 * (RFC-0032 §4.5 / design-v1.md §3: "EdDSA needs no self-test") — there is no
 * capability question for it, so `implemented` is never consulted for this
 * row, regardless of what it returns. Port 3's hybrid row (`ML-DSA-65-Ed25519`)
 * is the first row that genuinely consults `implemented` — production code
 * passes `isAlgorithmImplemented` (the real self-test, above); only tests
 * pass a stand-in predicate.
 */
export function isRowImplemented(row: SignatureAlgorithmRow, implemented: AlgorithmImplemented): boolean {
  if (row.name === "EdDSA") return true;
  return implemented(row.name);
}

/** A signature candidate, already decoded to raw bytes (not yet imported as a key). */
export interface Candidate {
  algorithm: string;
  publicKey: Uint8Array;
  signature: Uint8Array;
}

/**
 * The pure, algorithm-agnostic dispatch function (RFC-0032 §10 "dispatch
 * test" / §4.4-§4.6): given a table (the production `REGISTRY`, or in tests
 * only, a table with an extra or mutated row — see
 * vectors/signature/dispatch-synthetic-row.json), a candidate, and the
 * exact message bytes, find the row by name, enforce its declared byte
 * lengths before any cryptography, check the row is implemented in this
 * runtime, and run its construction. An unregistered name, a length
 * mismatch, an unimplemented row, or a thrown error all verify to `false` —
 * never `true`, never thrown past this function.
 */
export async function verifyCandidate(
  table: readonly SignatureAlgorithmRow[],
  candidate: Candidate,
  message: Uint8Array,
  implemented: AlgorithmImplemented = () => true
): Promise<boolean> {
  const row = findRow(table, candidate.algorithm);
  if (!row) return false;
  if (candidate.publicKey.length !== row.public_key_len) return false;
  if (candidate.signature.length !== row.signature_len) return false;
  if (!isRowImplemented(row, implemented)) return false;

  // Port 3: a construction needing more than one imported key (the hybrid)
  // is checked first, against its own map — see RAW_CONSTRUCTIONS' doc
  // comment. `ed25519-pure` has no entry here, so this is a no-op for it.
  const rawConstruction = RAW_CONSTRUCTIONS[row.construction];
  if (rawConstruction) {
    try {
      return rawConstruction(row, candidate.publicKey, candidate.signature, message);
    } catch {
      return false;
    }
  }

  const construction = CONSTRUCTIONS[row.construction];
  if (!construction) return false;
  try {
    const key = await importRowKey(row, candidate.publicKey);
    return await construction(key, candidate.signature, message);
  } catch {
    return false;
  }
}
