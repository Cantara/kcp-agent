//! The signature REQUIREMENT policy (`.claude/pqc-design/design-v1.md` §4,
//! "Port 6"): what `--require-signature[=<level>]` demands of a verification
//! result. A port of the TypeScript reference's `src/signature-requirement.ts`,
//! messages included; both replay the repo-root `vectors/require-signature/`.
//!
//! This is deliberately not a verification path. It is a pure function of the
//! [`SignatureResult`] the verifier already produced — it never looks at keys or
//! bytes, and the accept/refuse decision never looks at the registry, so it
//! cannot promote or demote an algorithm. (The registry is read only to word a
//! hint in one refusal message; see `pin_hint`.) The levels are named as
//! RFC-0033 §7.2 reserves them:
//!
//! - [`SignatureRequirement::Any`] (`any`): any verified signature, classical or
//!   quantum-safe. This is the bare `--require-signature`; behaviour and message
//!   are unchanged from before the level existed.
//! - [`SignatureRequirement::QuantumSafe`]: the result must be `verified` AND
//!   carry `quantumSafe: true`, i.e. the signature that DETERMINED the result is
//!   a quantum-safe registry row (today: `ML-DSA-65-Ed25519`).
//!
//! RFC-0033 R3 falls out of that definition without a special case: a dual-signed
//! manifest read without a pinned hybrid key is determined by its classical
//! top-level signature, reports `quantumSafe: false`, and so does not satisfy
//! `quantum-safe` — a verified *additional* signature is not enough, because an
//! attacker who can forge the classical one can drop it.
//!
//! Limit (design-v1.md §4): without a pinned key (`--trust-key`) either level is
//! an integrity check only — the signature is checked against the key the
//! envelope itself supplies, so a forger can supply their own hybrid key.
//! `quantum-safe` is an authenticity requirement only together with a pinned key.

use crate::signature_registry::{find_row, REGISTRY};
use crate::verify::SignatureResult;

/// A level of `--require-signature`. Ordered weakest first, so `max` of two
/// levels is the stricter one.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum SignatureRequirement {
    /// Any verified signature (the bare `--require-signature`).
    Any,
    /// A verified signature whose determining algorithm is quantum-safe.
    QuantumSafe,
}

impl SignatureRequirement {
    /// Every value `--require-signature=<value>` accepts, in documentation order.
    pub const ALL: [SignatureRequirement; 2] = [SignatureRequirement::Any, SignatureRequirement::QuantumSafe];

    /// The level's name, as written after `--require-signature=`.
    pub fn as_str(self) -> &'static str {
        match self {
            SignatureRequirement::Any => "any",
            SignatureRequirement::QuantumSafe => "quantum-safe",
        }
    }

    /// Parse the value of `--require-signature=<value>`; `None` when it is not a
    /// known level (exact match — never a fallback to a weaker requirement).
    pub fn parse(value: &str) -> Option<SignatureRequirement> {
        SignatureRequirement::ALL.into_iter().find(|r| r.as_str() == value)
    }

    /// Why `result` does not satisfy this requirement, or `None` when it does.
    /// The `Any` message is byte-for-byte the pre-Port-6 one.
    pub fn error(self, result: &SignatureResult) -> Option<String> {
        match self {
            SignatureRequirement::Any => {
                if result.status == "verified" {
                    None
                } else {
                    Some(format!("signature required but {}: {}", result.status, result.detail))
                }
            }
            SignatureRequirement::QuantumSafe => {
                if result.status != "verified" {
                    return Some(format!("quantum-safe signature required but {}: {}", result.status, result.detail));
                }
                if result.quantum_safe == Some(true) {
                    return None;
                }
                // LEGACY-profile results carry no `algorithm`; that profile is EdDSA only.
                let algorithm = result.algorithm.as_deref().unwrap_or("EdDSA");
                Some(format!(
                    "quantum-safe signature required but the manifest verified with {}, which is not quantum-safe: {}{}",
                    algorithm,
                    result.detail,
                    pin_hint(result)
                ))
            }
        }
    }
}

/// The remedy for the one refusal that otherwise misleads: a manifest that DOES
/// carry a verified quantum-safe additional signature, refused because its
/// classical signature determined the result. Wording only — the decision is
/// already made when this runs.
fn pin_hint(result: &SignatureResult) -> String {
    let candidate = result
        .additional
        .iter()
        .flatten()
        .find(|a| a.status == "verified" && find_row(REGISTRY, &a.algorithm).is_some_and(|row| row.quantum_safe));
    match candidate {
        Some(a) => format!(
            " (a verified {} additional signature is present; pin its key with --trust-key to have it determine the result)",
            a.algorithm
        ),
        None => String::new(),
    }
}
