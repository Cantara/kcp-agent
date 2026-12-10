// The signature REQUIREMENT policy (pqc-design/design-v1.md §4, Port 6):
// what `--require-signature[=<level>]` demands of a verification result.
//
// This is deliberately not a verification path. It is a pure function of the
// `SignatureResult` the verifier already produced — it never looks at keys,
// bytes or the registry, so it cannot promote or demote an algorithm. Two
// levels exist:
//
//   verified      any verified signature, classical or quantum-safe. This is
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
// The same function, messages included, is ported to Java
// (`SignatureRequirement`) and Rust (`signature_requirement.rs`); all three
// replay vectors/require-signature/.

import type { SignatureResult } from "./verify.js";

export type SignatureRequirement = "verified" | "quantum-safe";

/** Every value `--require-signature=<value>` accepts. The bare flag is `verified`. */
export const SIGNATURE_REQUIREMENTS: readonly SignatureRequirement[] = ["verified", "quantum-safe"];

/** Parse the value of `--require-signature=<value>`; `undefined` when it is not a known level. */
export function parseSignatureRequirement(value: string): SignatureRequirement | undefined {
  return (SIGNATURE_REQUIREMENTS as readonly string[]).includes(value) ? (value as SignatureRequirement) : undefined;
}

/** The library option `requireSignature` (`true` is the historical boolean) as a level. */
export function toSignatureRequirement(option: boolean | SignatureRequirement | undefined): SignatureRequirement | undefined {
  if (option === true) return "verified";
  if (option === false || option === undefined) return undefined;
  return option;
}

/**
 * Why `result` does not satisfy `requirement`, or `undefined` when it does.
 * The `verified` message is byte-for-byte the pre-Port-6 one.
 */
export function signatureRequirementError(requirement: SignatureRequirement, result: SignatureResult): string | undefined {
  if (requirement === "verified") {
    return result.status === "verified" ? undefined : `signature required but ${result.status}: ${result.detail}`;
  }
  if (result.status !== "verified") {
    return `quantum-safe signature required but ${result.status}: ${result.detail}`;
  }
  if (result.quantumSafe === true) return undefined;
  // LEGACY-profile results carry no `algorithm`; that profile is EdDSA only.
  const algorithm = result.algorithm ?? "EdDSA";
  return `quantum-safe signature required but the manifest verified with ${algorithm}, which is not quantum-safe: ${result.detail}`;
}
