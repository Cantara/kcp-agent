// Manifest signature verification — ed25519 over the exact published bytes.
//
// The spec's own manifest publishes a `signing` block pointing at a public key
// and a detached signature. The signature file may be a JSON envelope
// ({algorithm, public_key, signature} — the Cantara convention) or raw
// base64/hex signature bytes; keys may be PEM SPKI, base64 DER SPKI, or raw
// 32-byte base64/hex. Verification is fail-closed: a signature that is present
// but wrong is always fatal to the caller; a signature we cannot fetch is
// reported as unverifiable and left to policy (--require-signature).
//
// Split in two (pqc-design/design-v1.md §1.1 — the enabling refactor for the
// algorithm-agnostic signature registry port; this PR changes no behaviour):
//
//   resolve layer   `verifyManifestText`, below — all I/O (fetch/read, inline
//                   detection). Builds a `ResolvedMaterial` and never throws
//                   past itself: a load failure becomes a `LoadError` value.
//   pure core       `verifyResolved` — parsing, key selection, and the
//                   cryptographic check. No file I/O, no network calls, no
//                   clock; deterministic given `text` and `material`.
//
// The resolve layer preserves the original code's mutual exclusivity of key
// lookups (pinned key, else declared key, else envelope-embedded key) so the
// I/O footprint — not just the final status — is unchanged: a declared key is
// never fetched when a key is pinned, exactly as before.
//
// Port 1 (pqc-design/design-v1.md §1.6) introduces the registry/dispatch
// CONCEPT: the one cryptographic call below is rerouted through
// `./signature-registry.js`'s `EdDSA` row and `ed25519-pure` construction
// instead of calling `webcrypto.subtle.verify("Ed25519", ...)` inline. This is
// a pure refactor — every case in vectors/verify/ still produces the exact
// same `SignatureResult`, proved by `git diff vectors/verify` being empty.
// LEGACY's lenient key decoding (raw 32-byte keys, PEM, hex...) is untouched:
// the registry's strict `public_key_len`/`signature_len` gate belongs to
// `verifyCandidate`'s candidate-level dispatch (Port 2+'s REGISTRY profile),
// not to this already-imported-key call site.
//
// Port 2 (design-v1.md §1.2-§1.4, §1.6 "Two profiles") adds the REGISTRY
// profile alongside LEGACY: strict RFC-0032 envelope parsing
// (./signature-envelope.js), `additional_signatures`, and the key-selection
// rules of Decision D3. `classifyProfile` (./signature-envelope.js) decides,
// per envelope, which profile applies; LEGACY's own code
// (`verifyLegacyProfile`, below) is the pre-Port-2 body, moved verbatim —
// not one line of its behaviour changes in this PR. REGISTRY's own
// cryptography goes exclusively through `verifyCandidate`
// (./signature-registry.js), the strict candidate-level function Port 1
// vendored but left unused.
//
// REGISTRY still has only the `EdDSA` row to dispatch to (Port 1's
// `REGISTRY` constant is untouched by this PR): the hybrid
// ML-DSA-65+Ed25519 row is Port 3's addition, reachable only through this
// same strict path once it exists.
//
// Port 2b (design-v1.md "grace period" decision, 2026-12-09) adds a grace
// period on top of Port 2's classification: an ordinary, single-signature
// EdDSA envelope (no `additional_signatures`) still goes through
// `verifyLegacyProfile` below exactly as Port 2 left it — classification and
// LEGACY's own status/detail logic are unchanged — but that envelope is now
// ALSO evaluated against RFC-0032 §3.3's strict rules
// (`gracePeriodWarningsFor`, ./signature-envelope.js). A violation never
// changes `status`/`detail` (so none of `vectors/verify/*.json`'s frozen
// values move); it is surfaced as the new, optional `SignatureResult.warnings`
// instead. See `./signature-envelope.js`'s `classifyProfile` doc for the
// full rationale and `GRACE_PERIOD_ENDS_IN_VERSION` for when this is meant to
// end.

import { readFileSync } from "node:fs";
import { dirname, join, isAbsolute } from "node:path";
import { webcrypto } from "node:crypto";
import { guardedFetchText, type FetchGuard } from "./fetch.js";
import type { Signing } from "./model.js";
import {
  REGISTRY,
  CONSTRUCTIONS,
  isRowImplemented,
  isAlgorithmImplemented,
  findRow,
  verifyCandidate,
  type AlgorithmImplemented,
  type SignatureAlgorithmRow,
} from "./signature-registry.js";
import {
  classifyProfile,
  parseEnvelopeStrict,
  gracePeriodWarningsFor,
  type ParsedEnvelope,
  type AdditionalSignatureEntry,
} from "./signature-envelope.js";

export type SignatureStatus = "verified" | "invalid" | "unverifiable" | "unsigned";

/** One other candidate in a REGISTRY-profile envelope's `additional_signatures`
 *  (design-v1.md §1.5) — never present for a LEGACY-profile result. */
export interface AdditionalSignatureStatus {
  keyId: string;
  algorithm: string;
  status: "verified" | "unsupported";
}

export interface SignatureResult {
  status: SignatureStatus;
  detail: string;
  keyId?: string;
  /** REGISTRY profile only, when status is `verified` or `invalid`: the
   *  registry name of the candidate that determined the result (`EdDSA` for
   *  every LEGACY-profile result that reaches this far, since LEGACY never
   *  sets this field at all — design-v1.md §1.5). */
  algorithm?: string;
  /** Present alongside `algorithm`: that row's `quantum_safe`. */
  quantumSafe?: boolean;
  /** REGISTRY profile only, when the envelope has other candidates. Every
   *  entry the envelope declares, in envelope order — never silently
   *  dropped (RFC-0032 §6.3). */
  additional?: AdditionalSignatureStatus[];
  /** RFC-0032 §3.3 grace period (design-v1.md "grace period" decision,
   *  2026-12-09; ./signature-envelope.js's `gracePeriodWarningsFor`), LEGACY
   *  profile only: present (and non-empty) exactly when an ordinary
   *  single-signature EdDSA envelope that verified cryptographically also
   *  violates one of RFC-0032 §3.3's strict-parsing rules. Never changes
   *  `status`/`detail` — see `signature-envelope.ts`'s `classifyProfile` doc
   *  for why. Additive and optional so every pre-existing exact-match test
   *  assertion that doesn't check for this field keeps passing unmodified. */
  warnings?: string[];
}

export interface VerifyOptions {
  /** Pinned key material (path, URL, or inline) — overrides any key the manifest or signature file supplies. */
  trustedKey?: string;
  /** Guard applied to any signature/key URL the manifest points at. */
  fetchGuard?: FetchGuard;
  /** Injectable fetcher for tests. */
  fetchText?: (location: string) => Promise<string>;
}

/** An I/O failure, carried as data instead of thrown, so the pure core can
 *  decide fallback/fail-closed behaviour without catching exceptions itself. */
export interface LoadError {
  error: string;
}

function isLoadError(v: string | LoadError | undefined): v is LoadError {
  return typeof v === "object" && v !== null && "error" in v;
}

/**
 * Everything `verifyResolved` needs, already resolved (or already failed to
 * resolve) by the I/O layer. Shape per pqc-design/design-v1.md §1.1.
 */
export interface ResolvedMaterial {
  /** The signature file's raw text (JSON envelope or raw base64/hex), or why it couldn't be loaded. */
  rawSignature: string | LoadError;
  /** signing.public_key, resolved — absent when no declared key was consulted (incl. when a key is pinned; see module doc). */
  declaredKey?: string | LoadError;
  /** options.trustedKey (`--trust-key`), resolved — absent when none was given. */
  pinnedKey?: string | LoadError;
  /** signing.key_id, before any override from the signature envelope's own key_id. */
  manifestKeyId?: string;
  /** signing.scheme, as a hint only — never used for dispatch (today: EdDSA is the only algorithm). */
  schemeHint?: string;
}

/**
 * Whether an algorithm name is implemented (self-test passed) in this
 * runtime. Re-exported from ./signature-registry.js, which now owns the
 * registry and dispatch concept (Port 1, pqc-design/design-v1.md §1.6).
 * EdDSA needs no self-test, so production code need not pass this; it is
 * threaded through so a later port's row (the hybrid) can supply a real
 * predicate without changing this function's shape again (§1.1: "There is
 * no way to pass a table with an extra row into production code paths").
 */
export type { AlgorithmImplemented };

/** Resolve a possibly-relative location against the manifest's source. */
export function resolveLocation(base: string | undefined, loc: string): string {
  if (/^https?:\/\//.test(loc)) return loc;
  if (base && /^https?:\/\//.test(base)) return new URL(loc, base).toString();
  if (base && !isAbsolute(loc)) return join(dirname(base), loc);
  return loc;
}

function makeDefaultFetchText(guard: FetchGuard): (location: string) => Promise<string> {
  return async (location: string) => {
    if (/^https?:\/\//.test(location)) return await guardedFetchText(location, guard);
    return readFileSync(location, "utf8");
  };
}

const B64 = /^[A-Za-z0-9+/=\s]+$/;
const HEX = /^[0-9a-fA-F\s]+$/;

function decodeBytes(material: string): Uint8Array | undefined {
  const s = material.trim();
  const pem = s.match(/-----BEGIN [^-]+-----([\s\S]*?)-----END [^-]+-----/);
  if (pem) return Uint8Array.from(Buffer.from(pem[1].replace(/\s+/g, ""), "base64"));
  if (HEX.test(s) && s.replace(/\s+/g, "").length % 2 === 0 && s.replace(/\s+/g, "").length >= 64) {
    return Uint8Array.from(Buffer.from(s.replace(/\s+/g, ""), "hex"));
  }
  if (B64.test(s)) return Uint8Array.from(Buffer.from(s.replace(/\s+/g, ""), "base64"));
  return undefined;
}

async function importPublicKey(material: string): Promise<webcrypto.CryptoKey> {
  const bytes = decodeBytes(material);
  if (!bytes) throw new Error("unrecognized public key encoding");
  // 44-byte DER = SPKI wrapper around a 32-byte ed25519 key; 32 bytes = raw key.
  const format = bytes.length === 32 ? "raw" : "spki";
  return await webcrypto.subtle.importKey(format, bytes, { name: "Ed25519" }, false, ["verify"]);
}

/** The telltale sizes (bytes) of inline key/signature material: the legacy
 *  32-byte raw (non-SPKI) ed25519 key carve-out, plus every registered row's
 *  `public_key_len`/`signature_len` (design-v1.md §1.4: "`looksInline` ...
 *  gains the registered sizes from the table"). Derived from `REGISTRY`
 *  itself rather than hardcoded, so a later port's row (e.g. the hybrid's
 *  2005/3373-byte material) is picked up automatically instead of needing a
 *  hand-edit here. */
const INLINE_MATERIAL_SIZES: ReadonlySet<number> = new Set<number>([
  32, // legacy carve-out: a bare ed25519 key with no SPKI wrapper
  ...REGISTRY.flatMap((row) => [row.public_key_len, row.signature_len]),
]);

/** Is this value inline key/signature material rather than a URL/path? */
function looksInline(value: string): boolean {
  if (/^https?:\/\//.test(value)) return false;
  if (value.includes("-----BEGIN")) return true;
  const bytes = decodeBytes(value);
  return !!bytes && INLINE_MATERIAL_SIZES.has(bytes.length);
}

/** Load a key/signature location's text: inline material as-is, otherwise
 *  fetched/read — captured as a `LoadError` value, never thrown. */
async function resolveText(
  value: string,
  base: string | undefined,
  fetchText: (location: string) => Promise<string>
): Promise<string | LoadError> {
  try {
    return looksInline(value) ? value : await fetchText(resolveLocation(base, value));
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * The pure verification core: parsing, key selection, and the cryptographic
 * check, given already-resolved material. No file I/O, no network calls, no
 * clock — deterministic in `text` and `material` (webcrypto's Ed25519 verify
 * is itself deterministic). This is what the `vectors/verify/` corpus pins.
 *
 * Dispatches between the two profiles of design-v1.md §1.2 by the raw
 * signature text alone (`classifyProfile`, ./signature-envelope.js), before
 * either profile's own parser ever runs.
 */
export async function verifyResolved(
  text: string,
  material: ResolvedMaterial,
  implemented: AlgorithmImplemented = () => true
): Promise<SignatureResult> {
  if (isLoadError(material.rawSignature)) {
    return { status: "unverifiable", detail: `cannot load signature: ${material.rawSignature.error}` };
  }
  const rawSig = material.rawSignature;
  if (classifyProfile(rawSig) === "REGISTRY") {
    return verifyRegistryProfile(text, rawSig, material, implemented);
  }
  return verifyLegacyProfile(text, rawSig, material, implemented);
}

/**
 * LEGACY profile (design-v1.md §1.2): exactly today's behaviour, frozen.
 * This function's body is the pre-Port-2 `verifyResolved` unchanged —
 * every case in vectors/verify/ that predates this PR still reaches this
 * function and produces the identical `SignatureResult` it always has.
 */
async function verifyLegacyProfile(
  text: string,
  rawSig: string,
  material: ResolvedMaterial,
  implemented: AlgorithmImplemented
): Promise<SignatureResult> {
  // Locate the signature (and possibly an embedded key + key id).
  let signatureMaterial: string;
  let embeddedKey: string | undefined;
  let keyId: string | undefined = material.manifestKeyId;
  try {
    const envelope = JSON.parse(rawSig) as Record<string, unknown>;
    signatureMaterial = String(envelope["signature"] ?? "");
    embeddedKey = envelope["public_key"] === undefined ? undefined : String(envelope["public_key"]);
    keyId = envelope["key_id"] === undefined ? keyId : String(envelope["key_id"]);
    const alg = envelope["algorithm"] === undefined ? undefined : String(envelope["algorithm"]);
    if (alg && !/^(ed25519|eddsa)$/i.test(alg)) {
      return { status: "unverifiable", detail: `unsupported signature algorithm '${alg}'`, keyId };
    }
  } catch {
    signatureMaterial = rawSig; // raw base64/hex signature file
  }
  const sigBytes = decodeBytes(signatureMaterial);
  if (!sigBytes || sigBytes.length !== 64) {
    return { status: "invalid", detail: "signature is not 64 ed25519 signature bytes", keyId };
  }

  // Locate the public key. A pinned key always wins; otherwise the manifest's
  // declared key; the key embedded in the signature envelope is the last
  // resort (self-attesting — fine for integrity, weak for identity).
  let keyMaterial: string;
  let via: "pinned key" | "declared key" | "envelope key";
  if (material.pinnedKey !== undefined) {
    if (isLoadError(material.pinnedKey)) {
      return { status: "unverifiable", detail: `cannot load public key: ${material.pinnedKey.error}`, keyId };
    }
    keyMaterial = material.pinnedKey;
    via = "pinned key";
  } else if (material.declaredKey !== undefined) {
    if (isLoadError(material.declaredKey)) {
      if (embeddedKey) {
        keyMaterial = embeddedKey; // declared key unreachable; fall back to envelope key
      } else {
        return { status: "unverifiable", detail: `cannot load public key: ${material.declaredKey.error}`, keyId };
      }
    } else {
      keyMaterial = material.declaredKey;
    }
    via = "declared key";
  } else if (embeddedKey) {
    keyMaterial = embeddedKey;
    via = "envelope key";
  } else {
    return { status: "unverifiable", detail: "no public key available", keyId };
  }

  let key: webcrypto.CryptoKey;
  try {
    key = await importPublicKey(keyMaterial);
  } catch (e) {
    return { status: "unverifiable", detail: `cannot import public key: ${e instanceof Error ? e.message : String(e)}`, keyId };
  }

  // The registry's EdDSA row and `ed25519-pure` construction (Port 1): the
  // single Ed25519 call site. `isRowImplemented` never actually consults
  // `implemented` for EdDSA (it needs no self-test), so this is unconditional
  // in practice — kept this way so a later port's row can be gated for real
  // without this call site changing shape again.
  const eddsaRow = REGISTRY.find((r) => r.name === "EdDSA")!;
  const construction = CONSTRUCTIONS[eddsaRow.construction];
  const enc = new TextEncoder();
  // Verify the exact bytes; retry with a single trailing newline normalized,
  // which survives editor/git end-of-file differences without weakening the check.
  // NB: the Java port's TypeScriptDifferentialTest pins the exact text of the
  // expression below, here and at the REGISTRY call site further down — see
  // java/kcp-planner/README.md ("The differential test") before changing it.
  const candidates = [text, text.replace(/\n*$/, "\n")];
  if (isRowImplemented(eddsaRow, implemented)) {
    for (const candidate of candidates) {
      if (await construction(key, sigBytes, enc.encode(candidate))) {
        // Grace period (design-v1.md "grace period" decision): the
        // cryptographic signature verifies, so status/detail are exactly
        // today's — but the same envelope is also checked against RFC-0032
        // §3.3's strict rules, and a violation is surfaced as a warning
        // rather than silently left unreported.
        const warnings = gracePeriodWarningsFor(rawSig);
        return {
          status: "verified",
          detail: `ed25519 signature verified (${via})`,
          keyId,
          ...(warnings ? { warnings } : {}),
        };
      }
    }
  }
  return { status: "invalid", detail: "ed25519 signature does not match manifest bytes", keyId };
}

// ── REGISTRY profile (design-v1.md §1.2-§1.4, §1.6) ─────────────────────────

function hasSpkiPrefix(bytes: Uint8Array, prefixHex: string): boolean {
  const prefix = Buffer.from(prefixHex, "hex");
  if (bytes.length < prefix.length) return false;
  return Buffer.from(bytes.subarray(0, prefix.length)).equals(prefix);
}

/** Classify key bytes against the registry by exact encoding (design-v1.md
 *  §1.4 Decision D3, rule 1): a raw 32-byte key is an `EdDSA` key, as today's
 *  lenient decoder already treats it; any other length must match some
 *  row's exact `spki_prefix_hex` + `public_key_len`. Used only for the
 *  pinned key (`--trust-key`) — it is consumer configuration, not attacker
 *  input, so it alone gets this carve-out; a *declared* key (`signing.
 *  public_key`) must match a row's encoding exactly, with no raw-key
 *  carve-out (rule 4 below). */
function classifyKeyRow(bytes: Uint8Array): SignatureAlgorithmRow | undefined {
  if (bytes.length === 32) return findRow(REGISTRY, "EdDSA");
  return REGISTRY.find((row) => bytes.length === row.public_key_len && hasSpkiPrefix(bytes, row.spki_prefix_hex));
}

function registryEnc(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

/**
 * REGISTRY profile (design-v1.md §1.2): RFC-0032 §3-§6 as written. Strict
 * envelope parsing (./signature-envelope.js), every candidate
 * (`additional_signatures` included) verified through `verifyCandidate`
 * (./signature-registry.js — Port 1's own build report flagged this
 * function as "not yet used by anything"; this is where it gets used), and
 * the key-selection rules of Decision D3. Outcomes are mapped onto
 * kcp-agent's four-status vocabulary per Decision D2 (design-v1.md §1.3).
 */
async function verifyRegistryProfile(
  text: string,
  rawSig: string,
  material: ResolvedMaterial,
  implemented: AlgorithmImplemented
): Promise<SignatureResult> {
  // KNOWN, SCOPED LIMITATION (not fixed here, parallel to the BOM gap this
  // module's doc already discloses): `rawSig` is already a decoded JS
  // string by the time it reaches here (the resolve layer/`fetchText` always
  // hands back `string | LoadError`, never raw bytes), so `registryEnc`
  // re-encoding it with `TextEncoder` always produces guaranteed-valid UTF-8.
  // `parseEnvelopeStrict`'s "not valid UTF-8" rule (RFC-0032 §3.3 rule 2) is
  // therefore unreachable through this integration path — a truly
  // invalid-UTF-8 signature file was already lossily decoded upstream and
  // typically fails some other rule here instead, so the net result still
  // rejects, just attributed to the wrong rule. Fails safe in practice; only
  // `test/signature-envelope.test.ts` (which feeds raw bytes straight to
  // `parseEnvelopeStrict`, bypassing this function) actually exercises rule 2.
  const parsed = parseEnvelopeStrict(registryEnc(rawSig));
  if (!parsed.ok) {
    return { status: "invalid", detail: `malformed signature envelope: ${parsed.reason}`, keyId: material.manifestKeyId };
  }
  const envelope: ParsedEnvelope = parsed.envelope;
  const keyId = envelope.key_id;

  // D2: the top-level candidate is never skipped (RFC-0032 §5.1) — an
  // unregistered or unimplemented top-level algorithm is fatal immediately,
  // unlike the same situation for an *additional* candidate (below).
  const topRow = findRow(REGISTRY, envelope.algorithm);
  if (!topRow) {
    return { status: "unverifiable", detail: `unsupported signature algorithm '${envelope.algorithm}'`, keyId };
  }
  if (!isRowImplemented(topRow, implemented)) {
    return {
      status: "unverifiable",
      detail: `signature algorithm '${envelope.algorithm}' is not implemented in this runtime`,
      keyId,
    };
  }

  // A pinned key that cannot be loaded is fail-closed with no fallback,
  // exactly as LEGACY (pinned-key-load-error-never-falls-back.json).
  if (material.pinnedKey !== undefined && isLoadError(material.pinnedKey)) {
    return { status: "unverifiable", detail: `cannot load public key: ${material.pinnedKey.error}`, keyId };
  }

  // D3 rule 4: without a pinned key, a *declared* key (signing.public_key)
  // applies to the top-level candidate only, and only when it decodes to
  // the top-level algorithm's exact registered encoding; otherwise (absent,
  // a load error, or an encoding the row doesn't recognise) the envelope's
  // own embedded key is used, same as today's "envelope key" fallback. Never
  // consulted when a key is pinned — material.declaredKey is already
  // guaranteed undefined in that case (the resolve layer's existing mutual
  // exclusivity; see src/verify.ts's module doc).
  let topPublicKey = Buffer.from(envelope.public_key, "base64");
  let topVia: "declared key" | "envelope key" = "envelope key";
  if (material.pinnedKey === undefined && material.declaredKey !== undefined && !isLoadError(material.declaredKey)) {
    const declaredBytes = decodeBytes(material.declaredKey);
    if (declaredBytes && declaredBytes.length === topRow.public_key_len && hasSpkiPrefix(declaredBytes, topRow.spki_prefix_hex)) {
      topPublicKey = Buffer.from(declaredBytes);
      topVia = "declared key";
    }
  }

  // RFC-0032 §3.4 / Q4: the whole envelope is evaluated against one message
  // at a time — the trailing-newline tolerance is a property of how
  // kcp-agent obtains the signed bytes, not of an algorithm, so it is kept
  // for REGISTRY exactly as LEGACY already has it.
  // NB: pinned textually by the Java port's TypeScriptDifferentialTest, like
  // the LEGACY call site above — see java/kcp-planner/README.md.
  const messages = [registryEnc(text), registryEnc(text.replace(/\n*$/, "\n"))];

  async function verifies(row: SignatureAlgorithmRow, publicKey: Uint8Array, signature: Uint8Array): Promise<boolean> {
    const candidate = { algorithm: row.name, publicKey, signature };
    for (const m of messages) {
      if (await verifyCandidate(REGISTRY, candidate, m, implemented)) return true;
    }
    return false;
  }

  // The top-level candidate: never skipped, already confirmed registered
  // and implemented above.
  {
    const sig = Buffer.from(envelope.signature, "base64");
    if (topPublicKey.length !== topRow.public_key_len || sig.length !== topRow.signature_len) {
      return { status: "invalid", detail: `${topRow.name} key or signature does not have the registered encoding`, keyId };
    }
    if (!(await verifies(topRow, topPublicKey, sig))) {
      return { status: "invalid", detail: `${topRow.name} signature does not match manifest bytes`, keyId };
    }
  }

  // Additional candidates (RFC-0032 §6): each independently verified. One
  // whose algorithm this runtime doesn't implement is recorded as
  // unsupported and surfaced below — never dropped (§6.3) — but any
  // implemented candidate that fails, on encoding or cryptographically, is
  // fatal for the whole envelope, exactly like the top level.
  const verifiedAdditional = new Set<AdditionalSignatureEntry>();
  for (const a of envelope.additional_signatures) {
    const row = findRow(REGISTRY, a.algorithm);
    if (!row || !isRowImplemented(row, implemented)) continue; // unsupported; recorded via `additional` below
    const pk = Buffer.from(a.public_key, "base64");
    const sig = Buffer.from(a.signature, "base64");
    if (pk.length !== row.public_key_len || sig.length !== row.signature_len) {
      return { status: "invalid", detail: `${row.name} key or signature does not have the registered encoding`, keyId };
    }
    if (!(await verifies(row, pk, sig))) {
      return { status: "invalid", detail: `${row.name} signature does not match manifest bytes`, keyId };
    }
    verifiedAdditional.add(a);
  }

  const additionalField: AdditionalSignatureStatus[] | undefined = envelope.additional_signatures.length
    ? envelope.additional_signatures.map((a) => ({
        keyId: a.key_id,
        algorithm: a.algorithm,
        status: verifiedAdditional.has(a) ? ("verified" as const) : ("unsupported" as const),
      }))
    : undefined;

  // D3 rules 1-3: a pinned key never changes which key verifies a
  // candidate's own signature (every check above already used each
  // candidate's own envelope key) — it only decides *standing*, i.e.
  // whether the result is reported as verified "(pinned key)" at all.
  if (material.pinnedKey !== undefined) {
    const pinnedKeyStr = material.pinnedKey as string; // LoadError already handled above
    const pinnedBytes = decodeBytes(pinnedKeyStr);
    const pinnedRow = pinnedBytes ? classifyKeyRow(pinnedBytes) : undefined;
    if (!pinnedBytes || !pinnedRow) {
      return { status: "unverifiable", detail: "cannot import public key: unrecognized public key encoding", keyId };
    }
    const sameAlgorithm: Array<{ key_id: string; algorithm: string; public_key: string }> = [
      envelope,
      ...envelope.additional_signatures,
    ].filter((c) => c.algorithm === pinnedRow.name);
    const withStanding = sameAlgorithm.filter((c) => {
      const pk = Buffer.from(c.public_key, "base64");
      return pk.length === pinnedBytes.length && Buffer.from(pinnedBytes).equals(pk);
    });
    if (withStanding.length === 0) {
      return {
        status: "invalid",
        detail: `pinned ${pinnedRow.name} key does not match any signature in the envelope`,
        keyId,
      };
    }
    if (!isRowImplemented(pinnedRow, implemented)) {
      return {
        status: "unverifiable",
        detail: `pinned key requires '${pinnedRow.name}', which is not implemented in this runtime`,
        keyId,
      };
    }
    // design-v1.md §1.4 rule 5: the determining candidate — the first
    // verified candidate with standing (`withStanding` preserves envelope
    // order: top level, then additional_signatures in order) — decides both
    // `algorithm` and `keyId`, not necessarily the top-level envelope's own
    // key_id. Every implemented candidate already verified above (any
    // failure returned already), so the standing candidate is verified by
    // construction.
    const determining = withStanding[0];
    return {
      status: "verified",
      detail: `${pinnedRow.name} signature verified (pinned key)`,
      keyId: determining.key_id,
      algorithm: pinnedRow.name,
      quantumSafe: pinnedRow.quantum_safe,
      ...(additionalField ? { additional: additionalField } : {}),
    };
  }

  // D3 rule 5 (no pinned key): there is no "standing" concept without a
  // pin, so the determining candidate is always the top level.
  return {
    status: "verified",
    detail: `${topRow.name} signature verified (${topVia})`,
    keyId,
    algorithm: topRow.name,
    quantumSafe: topRow.quantum_safe,
    ...(additionalField ? { additional: additionalField } : {}),
  };
}

/**
 * Verify manifest text against its signing block. `source` (path or URL the
 * manifest was loaded from) anchors relative locations. Resolve layer only —
 * does I/O, then delegates every decision to `verifyResolved`.
 */
export async function verifyManifestText(
  text: string,
  signing: Signing | undefined,
  source: string | undefined,
  options: VerifyOptions = {}
): Promise<SignatureResult> {
  if (!signing) return { status: "unsigned", detail: "manifest declares no signature" };
  // A signing block without a locatable signature is a *declaration we cannot
  // act on*, not an unsigned manifest — report it loudly so --require-signature
  // and strict callers refuse instead of quietly downgrading trust (fail-closed).
  if (!signing.signature) {
    return {
      status: "unverifiable",
      detail: "manifest declares a signing block but no signature location — treating as unverified",
      keyId: signing.key_id,
    };
  }
  // design-v1.md §1.4: "The gate accepts the legacy regex or an exact
  // registered name" — today REGISTRY has only `EdDSA`, which already
  // matches the legacy regex, so the `findRow` half is currently inert; it
  // starts mattering the moment a later port registers a name that doesn't
  // match the ed25519/eddsa spelling (e.g. a hybrid row), so a manifest
  // naming that row as `signing.scheme` isn't rejected here before REGISTRY
  // ever sees it.
  if (signing.scheme && !/^(ed25519|eddsa)$/i.test(signing.scheme) && !findRow(REGISTRY, signing.scheme)) {
    return { status: "unverifiable", detail: `unsupported signing scheme '${signing.scheme}'`, keyId: signing.key_id };
  }
  const fetchText = options.fetchText ?? makeDefaultFetchText(options.fetchGuard ?? {});

  const rawSignature = await resolveText(signing.signature, source, fetchText);
  const material: ResolvedMaterial = {
    rawSignature,
    manifestKeyId: signing.key_id,
    schemeHint: signing.scheme,
  };
  // Mutually exclusive, exactly as the un-split code attempted them: a pinned
  // key means the declared key is never even fetched. Also skip both when the
  // signature itself failed to load — `verifyResolved` returns `unverifiable`
  // immediately in that case, so fetching a key that can never be used would
  // be a new, unnecessary I/O call against manifest/operator-controlled
  // content that the pre-refactor code never made.
  if (!isLoadError(rawSignature)) {
    if (options.trustedKey) {
      material.pinnedKey = await resolveText(options.trustedKey, undefined, fetchText);
    } else if (signing.public_key) {
      material.declaredKey = await resolveText(signing.public_key, source, fetchText);
    }
  }

  // Port 3 (design-v1.md §1.1): production code always passes the REAL
  // self-test result, never the `() => true` default `verifyResolved` uses
  // when a caller omits this argument (only test/*-vectors.test.ts and the
  // generators pass a stand-in predicate deliberately). EdDSA ignores this
  // entirely (`isRowImplemented` hardcodes it); this is what lets the hybrid
  // row's capability be decided for real.
  return verifyResolved(text, material, isAlgorithmImplemented);
}
