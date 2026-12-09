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

import { readFileSync } from "node:fs";
import { dirname, join, isAbsolute } from "node:path";
import { webcrypto } from "node:crypto";
import { guardedFetchText, type FetchGuard } from "./fetch.js";
import type { Signing } from "./model.js";
import { REGISTRY, CONSTRUCTIONS, isRowImplemented, type AlgorithmImplemented } from "./signature-registry.js";

export type SignatureStatus = "verified" | "invalid" | "unverifiable" | "unsigned";

export interface SignatureResult {
  status: SignatureStatus;
  detail: string;
  keyId?: string;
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

/** Is this value inline key/signature material rather than a URL/path? */
function looksInline(value: string): boolean {
  if (/^https?:\/\//.test(value)) return false;
  if (value.includes("-----BEGIN")) return true;
  // Raw ed25519 material has a telltale size: 32 (raw key), 44 (SPKI DER), or 64 (signature) bytes.
  const bytes = decodeBytes(value);
  return !!bytes && [32, 44, 64].includes(bytes.length);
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
  const candidates = [text, text.replace(/\n*$/, "\n")];
  if (isRowImplemented(eddsaRow, implemented)) {
    for (const candidate of candidates) {
      if (await construction(key, sigBytes, enc.encode(candidate))) {
        return { status: "verified", detail: `ed25519 signature verified (${via})`, keyId };
      }
    }
  }
  return { status: "invalid", detail: "ed25519 signature does not match manifest bytes", keyId };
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
  if (signing.scheme && !/^(ed25519|eddsa)$/i.test(signing.scheme)) {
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

  return verifyResolved(text, material);
}
