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

import { webcrypto } from "node:crypto";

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
 * The production registry table. Port 1 claims ONLY the EdDSA row — it is
 * wired into src/verify.ts's dispatch. The vendored file also carries
 * ML-DSA-65-Ed25519 (for later ports' convenience, per design-v1.md §2
 * Decision D4); that row is deliberately NOT included here, so no kcp-agent
 * code can reach it yet.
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
 * row, regardless of what it returns. A later port's row (the hybrid) will
 * consult it for real.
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
  const construction = CONSTRUCTIONS[row.construction];
  if (!construction) return false;
  try {
    const key = await importRowKey(row, candidate.publicKey);
    return await construction(key, candidate.signature, message);
  } catch {
    return false;
  }
}
