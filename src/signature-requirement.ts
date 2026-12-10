// The signature REQUIREMENT policy (pqc-design/design-v1.md §4, Port 6):
// what `--require-signature[=<level>]` demands of a verification result.
//
// This is deliberately not a verification path. It is a pure function of the
// `SignatureResult` the verifier already produced — it never looks at keys or
// bytes, and the accept/refuse decision never looks at the registry, so it
// cannot promote or demote an algorithm. (The registry is read only to word a
// hint in one refusal message; see `pinHint`.) Two levels exist, named as
// RFC-0033 §7.2 reserves them:
//
//   any           any verified signature, classical or quantum-safe. This is
//                 the bare `--require-signature` and its behaviour and message
//                 are unchanged from before the level existed.
//   quantum-safe  the result must be `verified` AND carry `quantumSafe: true`,
//                 i.e. the signature that DETERMINED the result is a
//                 quantum-safe registry row (today: ML-DSA-65-Ed25519).
//
// RFC-0033 R3 falls out of that definition without a special case: a
// dual-signed manifest read without a pinned hybrid key is determined by its
// classical top-level signature, reports `quantumSafe: false`, and so does not
// satisfy `quantum-safe` — a verified *additional* signature is not enough,
// because an attacker who can forge the classical one can drop it.
//
// Limit (design-v1.md §4): without a pinned key (`--trust-key`) either level is
// an integrity check only — the signature is checked against the key the
// envelope itself supplies, so a forger can supply their own hybrid key.
// `quantum-safe` is an authenticity requirement only together with a pinned key.
//
// The same function, messages included, is ported to Java
// (`SignatureRequirement`) and Rust (`signature_requirement.rs`); all three
// replay vectors/require-signature/.

import { REGISTRY, findRow } from "./signature-registry.js";
import type { SignatureResult } from "./verify.js";

export type SignatureRequirement = "any" | "quantum-safe";

/** Every value `--require-signature=<value>` accepts, weakest first. The bare flag is `any`. */
export const SIGNATURE_REQUIREMENTS: readonly SignatureRequirement[] = ["any", "quantum-safe"];

/** The stricter of two requirements (`undefined` = none). Repeating the flag never weakens it. */
export function strictestSignatureRequirement(
  a: SignatureRequirement | undefined,
  b: SignatureRequirement | undefined,
): SignatureRequirement | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return SIGNATURE_REQUIREMENTS.indexOf(a) >= SIGNATURE_REQUIREMENTS.indexOf(b) ? a : b;
}

/** Parse the value of `--require-signature=<value>`; `undefined` when it is not a known level. */
export function parseSignatureRequirement(value: string): SignatureRequirement | undefined {
  return (SIGNATURE_REQUIREMENTS as readonly string[]).includes(value) ? (value as SignatureRequirement) : undefined;
}

/**
 * The library option `requireSignature` as a level. The option was a boolean
 * tested for truthiness before levels existed, and untyped callers pass other
 * things (`requireSignature: process.env.X`), so:
 *   - a known level name is that level;
 *   - any other string that is not empty THROWS — a misspelt level
 *     (`"Quantum-Safe"`) must be neither a silent `any` nor a silent
 *     `quantum-safe`;
 *   - every other value keeps its historical truthiness: truthy is `any`,
 *     falsy is no requirement.
 */
export function toSignatureRequirement(option: unknown): SignatureRequirement | undefined {
  if (typeof option === "string" && option !== "") {
    const level = parseSignatureRequirement(option);
    if (!level) throw new TypeError(`requireSignature: unknown level ${JSON.stringify(option)} (expected true or one of: ${SIGNATURE_REQUIREMENTS.join(", ")})`);
    return level;
  }
  return option ? "any" : undefined;
}

/**
 * The remedy for the one refusal that otherwise misleads: a manifest that DOES
 * carry a verified quantum-safe additional signature, refused because its
 * classical signature determined the result. Wording only — the decision is
 * already made when this runs.
 */
function pinHint(result: SignatureResult): string {
  const candidate = result.additional?.find((a) => a.status === "verified" && findRow(REGISTRY, a.algorithm)?.quantum_safe === true);
  return candidate
    ? ` (a verified ${candidate.algorithm} additional signature is present; pin its key with --trust-key to have it determine the result)`
    : "";
}

/**
 * Why `result` does not satisfy `requirement`, or `undefined` when it does.
 * The `any` message is byte-for-byte the pre-Port-6 one.
 */
export function signatureRequirementError(requirement: SignatureRequirement, result: SignatureResult): string | undefined {
  if (requirement === "any") {
    return result.status === "verified" ? undefined : `signature required but ${result.status}: ${result.detail}`;
  }
  if (result.status !== "verified") {
    return `quantum-safe signature required but ${result.status}: ${result.detail}`;
  }
  if (result.quantumSafe === true) return undefined;
  // LEGACY-profile results carry no `algorithm`; that profile is EdDSA only.
  const algorithm = result.algorithm ?? "EdDSA";
  return `quantum-safe signature required but the manifest verified with ${algorithm}, which is not quantum-safe: ${result.detail}${pinHint(result)}`;
}
