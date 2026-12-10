//! Construction `rfc10073-mldsa-ed25519` (RFC-0033 §4) — "Port 5b" of
//! `.claude/pqc-design/design-v1.md`, the Rust counterpart of
//! `verifyRfc10073MldsaEd25519` in `src/signature-registry.ts` and of the Java
//! port's `Rfc10073MlDsaEd25519Construction`.
//!
//! Composite ML-DSA as specified in RFC 10073 §3.3: ML-DSA-65 + Ed25519, pre-hash
//! SHA-512, over the KCP application context `KCP-MANIFEST-SIG-V1`. It is the
//! construction of the registry's `ML-DSA-65-Ed25519` row, reachable only through
//! the REGISTRY profile's strict candidate dispatch
//! ([`crate::signature_registry::verify_candidate`]) — never through LEGACY.
//!
//! **Two calls and an AND.** [`verify_rfc10073_mldsa_ed25519`] makes two
//! independent, named verifications — FIPS 204 `ML-DSA.Verify` through the
//! `fips204` crate, RFC 8032 Ed25519 through the crate's single Ed25519 call
//! site — and returns their conjunction. There is no composite "verify the
//! hybrid" library call on the verification path (RFC-0033 §4.2), so the AND is
//! a line in this repository, the same line as in the TypeScript and Java ports.
//!
//! **Two different contexts** (RFC-0033 §4.3). The *application* context is
//! folded into the message representative `M'` that both components sign; the
//! ML-DSA primitive's own context argument is the `Label`, never the application
//! context. Mixing them up is the natural mistake, and three vectors pin it.
//!
//! **Crate.** `fips204` 0.5.0 (pure Rust, `no_std`, no `unsafe`, no heap) is the
//! maintainer's decision on design-v1.md's open question Q1, overriding that
//! document's own default recommendation. Verification only: no signing code is
//! reachable, and `fips204` brings in no RNG implementation (`default-rng` is
//! off, so no `getrandom` through it; only the `rand_core` trait crate, which it
//! depends on unconditionally). The whole module exists only with the
//! `verify-mldsa` Cargo feature; without it the row has no construction and is
//! reported as not implemented in this runtime.
//!
//! Nothing here can panic on attacker-controlled input: every length is checked
//! before a slice is split, and a primitive that refuses its input is `false`
//! for that component (RFC-0033 §4.2: "an error raised by either primitive ...
//! makes that component's result false"). The release profile aborts on panic,
//! so this is a correctness property, not a style one; a test feeds the
//! construction a few thousand malformed inputs.

use crate::signature_envelope::base64_decode;
use crate::signature_registry::{ed25519_pure, find_row, hex_decode, ParamValue, SignatureAlgorithmRow, REGISTRY};
use crate::signature_selftest::{
    MLDSA65_ED25519_SELFTEST_EMPTY_MLDSA_CONTEXT_SIGNATURE_B64, MLDSA65_ED25519_SELFTEST_MESSAGE_B64, MLDSA65_ED25519_SELFTEST_PUBLIC_KEY_B64,
    MLDSA65_ED25519_SELFTEST_TAMPERED_ED25519_SIGNATURE_B64, MLDSA65_ED25519_SELFTEST_VALID_SIGNATURE_B64,
};
use fips204::ml_dsa_65;
use fips204::traits::{SerDes, Verifier};
use sha2::{Digest, Sha512};

/// RFC 10073 §2.2's fixed 32-byte ASCII prefix of every composite `M'`. Fixed by
/// RFC 10073, not by KCP, and not a row parameter.
const RFC10073_PREFIX: &[u8; 32] = b"CompositeAlgorithmSignatures2025";

/// The one ML-DSA parameter set this build can run. A row naming another is not
/// verifiable here, whatever lengths it declares.
const MLDSA_PARAMETER_SET: &str = "ML-DSA-65";

/// RFC 8032 Ed25519 sizes — fixed by the construction (RFC-0033 §4.1), not read
/// from the row.
const ED25519_PUBLIC_KEY_LEN: usize = 32;
const ED25519_SIGNATURE_LEN: usize = 64;

/// The `params` fields `rfc10073-mldsa-ed25519` reads off a row (RFC-0033 §4.1).
struct Params<'a> {
    mldsa_public_key_len: usize,
    mldsa_signature_len: usize,
    label: &'a str,
    context: &'a str,
}

impl<'a> Params<'a> {
    /// `None` when the row does not carry every parameter the construction
    /// needs, in the type it needs, for the parameter set this build has.
    fn of(row: &SignatureAlgorithmRow<'a>) -> Option<Params<'a>> {
        let get = |key: &str| row.params.iter().find(|(k, _)| *k == key).map(|(_, v)| *v);
        let string = |key: &str| match get(key) {
            Some(ParamValue::Str(s)) => Some(s),
            _ => None,
        };
        let int = |key: &str| match get(key) {
            Some(ParamValue::Int(n)) => usize::try_from(n).ok(),
            _ => None,
        };
        if string("mldsa_parameter_set")? != MLDSA_PARAMETER_SET {
            return None;
        }
        Some(Params {
            mldsa_public_key_len: int("mldsa_public_key_len")?,
            mldsa_signature_len: int("mldsa_signature_len")?,
            label: string("label")?,
            context: string("context")?,
        })
    }
}

/// RFC 10073 §3.3's message representative (RFC-0033 §4.1):
///
/// ```text
/// M' = Prefix || Label || byte(len(ctx)) || ctx || SHA-512(M)
/// ```
///
/// The application context is bound into `M'` itself — it is never passed as
/// either primitive's own context argument (RFC-0033 §4.3). `None` when the
/// context does not fit the one unsigned length byte: refused, never silently
/// truncated.
fn message_representative(label: &[u8], application_context: &[u8], message: &[u8]) -> Option<Vec<u8>> {
    let context_len = u8::try_from(application_context.len()).ok()?;
    let digest = Sha512::digest(message);
    let mut m_prime = Vec::with_capacity(RFC10073_PREFIX.len() + label.len() + 1 + application_context.len() + digest.len());
    m_prime.extend_from_slice(RFC10073_PREFIX);
    m_prime.extend_from_slice(label);
    m_prime.push(context_len);
    m_prime.extend_from_slice(application_context);
    m_prime.extend_from_slice(&digest);
    Some(m_prime)
}

/// Call 1 (RFC-0033 §4.2): FIPS 204 `ML-DSA.Verify` (Algorithm 3), pure mode,
/// parameter set ML-DSA-65, with `primitive_context` as the FIPS 204 `ctx`
/// argument. Key or signature bytes of any other length, a key the crate
/// refuses to expand, or a context longer than 255 bytes: `false`.
fn mldsa65_verify(public_key: &[u8], message: &[u8], signature: &[u8], primitive_context: &[u8]) -> bool {
    let Ok(public_key) = <[u8; ml_dsa_65::PK_LEN]>::try_from(public_key) else {
        return false;
    };
    let Ok(signature) = <&[u8; ml_dsa_65::SIG_LEN]>::try_from(signature) else {
        return false;
    };
    let Ok(public_key) = ml_dsa_65::PublicKey::try_from_bytes(public_key) else {
        return false;
    };
    public_key.verify(message, signature, primitive_context)
}

/// Call 2 (RFC-0033 §4.2): RFC 8032 Ed25519, pure mode, no context — through
/// [`ed25519_pure`], the single Ed25519 call site of this crate, so the hybrid's
/// classical half behaves exactly as the `EdDSA` row does.
fn ed25519_verify(public_key: &[u8], message: &[u8], signature: &[u8]) -> bool {
    let Ok(public_key) = <&[u8; ED25519_PUBLIC_KEY_LEN]>::try_from(public_key) else {
        return false;
    };
    // `ed25519_pure` itself refuses a signature that is not exactly 64 bytes.
    ed25519_pure(public_key, signature, message)
}

/// Construction `rfc10073-mldsa-ed25519` (RFC-0033 §4.2), given the row, the RAW
/// candidate bytes (the full composite SubjectPublicKeyInfo and the full
/// composite signature) and the exact message bytes.
///
/// The prefix and both total lengths are checked here although
/// [`crate::signature_registry::verify_candidate`] has already checked the
/// lengths: this is a function tests call directly (RFC-0033 §4.2).
///
/// `context_override` exists ONLY for the function-level vector tests and the
/// oracle tests: the 26 vectors of `vectors/signature/ml-dsa-65-ed25519.json`
/// each carry their own `context_b64`, while the production row fixes its
/// application context to `KCP-MANIFEST-SIG-V1` (design-v1.md §1.8). Production
/// dispatch always passes `None`.
pub fn verify_rfc10073_mldsa_ed25519(
    row: &SignatureAlgorithmRow<'_>,
    public_key: &[u8],
    signature: &[u8],
    message: &[u8],
    context_override: Option<&[u8]>,
) -> bool {
    let Some(p) = Params::of(row) else {
        return false;
    };
    let Some(prefix) = hex_decode(row.spki_prefix_hex) else {
        return false;
    };
    if !public_key.starts_with(&prefix) || public_key.len() != row.public_key_len || signature.len() != row.signature_len {
        return false;
    }
    let raw = &public_key[prefix.len()..];
    // A row whose component lengths do not add up to its totals is not a row
    // this construction can split; refuse rather than slice out of bounds.
    // (Checked addition: a row's declared length is arbitrary data.)
    if p.mldsa_public_key_len.checked_add(ED25519_PUBLIC_KEY_LEN) != Some(raw.len())
        || p.mldsa_signature_len.checked_add(ED25519_SIGNATURE_LEN) != Some(signature.len())
    {
        return false;
    }
    let (mldsa_public_key, ed25519_public_key) = raw.split_at(p.mldsa_public_key_len);
    let (mldsa_signature, ed25519_signature) = signature.split_at(p.mldsa_signature_len);

    let label = p.label.as_bytes();
    let application_context = context_override.unwrap_or(p.context.as_bytes());
    let Some(m_prime) = message_representative(label, application_context, message) else {
        return false;
    };

    // Call 1: FIPS 204 ML-DSA.Verify, pure mode. Its own context argument is the
    // Label — NEVER the application context (RFC-0033 §4.3).
    let mldsa_ok = mldsa65_verify(mldsa_public_key, &m_prime, mldsa_signature, label);

    // Call 2: RFC 8032 Ed25519 verification, pure mode, no context, over the
    // SAME M'.
    let ed25519_ok = ed25519_verify(ed25519_public_key, &m_prime, ed25519_signature);

    // RFC-0033 §4.2: "The result is the conjunction of two separate
    // verifications. A verifier MUST NOT accept when only one of them succeeds,
    // and there is no input, option or policy under which one component is
    // enough."
    mldsa_ok && ed25519_ok
}

/// The capability self-test of RFC-0033 §4.5, run lazily once per process by
/// `signature_registry` and memoised there:
///
/// 1. the positive vector `kcp-valid` verifies;
/// 2. the same key and message with the ML-DSA component signed under an EMPTY
///    primitive context (`mldsa-primitive-context-empty`) does NOT verify — the
///    defect of a backend that ignores its context argument;
/// 3. the positive vector with one bit of the Ed25519 component changed
///    (`kcp-ed25519-half-flipped`) does NOT verify — what tells the
///    construction's AND from an OR.
///
/// The row is implemented in this runtime only if all three hold. A statically
/// linked crate cannot vary at run time, so in practice this always passes; it
/// is kept because it is three verifications once per process, and it turns a
/// dependency bump that breaks context handling into "unsupported" instead of
/// "wrong" (design-v1.md §3.3).
pub(crate) fn self_test() -> bool {
    let Some(row) = find_row(REGISTRY, "ML-DSA-65-Ed25519") else {
        return false;
    };
    let message = base64_decode(MLDSA65_ED25519_SELFTEST_MESSAGE_B64);
    let public_key = base64_decode(MLDSA65_ED25519_SELFTEST_PUBLIC_KEY_B64);
    // Production's own path: the row's fixed context, no override.
    self_test_with(&|signature| verify_rfc10073_mldsa_ed25519(row, &public_key, signature, &message, None))
}

/// The three steps, over any verifier of "this signature, for the self-test's
/// key and message". Separate from [`self_test`] so the unit tests below can run
/// the steps against deliberately broken verifiers and show each step catches
/// the defect it exists for.
fn self_test_with(verifies: &dyn Fn(&[u8]) -> bool) -> bool {
    let positive_verifies = verifies(&base64_decode(MLDSA65_ED25519_SELFTEST_VALID_SIGNATURE_B64));
    let empty_mldsa_context_rejected = !verifies(&base64_decode(MLDSA65_ED25519_SELFTEST_EMPTY_MLDSA_CONTEXT_SIGNATURE_B64));
    let tampered_ed25519_rejected = !verifies(&base64_decode(MLDSA65_ED25519_SELFTEST_TAMPERED_ED25519_SIGNATURE_B64));
    positive_verifies && empty_mldsa_context_rejected && tampered_ed25519_rejected
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hybrid_row() -> &'static SignatureAlgorithmRow<'static> {
        find_row(REGISTRY, "ML-DSA-65-Ed25519").expect("the hybrid row is registered")
    }

    /// RFC-0033 §4.1: for the registered row, `M'` is 146 bytes and its length
    /// byte is 0x13.
    #[test]
    fn message_representative_has_the_rfc_layout() {
        let p = Params::of(hybrid_row()).expect("the registered row carries every parameter");
        let m_prime = message_representative(p.label.as_bytes(), p.context.as_bytes(), b"manifest bytes").expect("a 19-byte context fits");
        assert_eq!(m_prime.len(), 146);
        assert_eq!(&m_prime[..32], b"CompositeAlgorithmSignatures2025");
        assert_eq!(&m_prime[32..62], b"COMPSIG-MLDSA65-Ed25519-SHA512");
        assert_eq!(m_prime[62], 0x13);
        assert_eq!(&m_prime[63..82], b"KCP-MANIFEST-SIG-V1");
        assert_eq!(&m_prime[82..], Sha512::digest(b"manifest bytes").as_slice());
    }

    #[test]
    fn an_application_context_longer_than_255_bytes_is_refused_not_truncated() {
        assert!(message_representative(b"label", &[0u8; 255], b"m").is_some());
        assert!(message_representative(b"label", &[0u8; 256], b"m").is_none());
        // 256 would wrap to a length byte of 0 — the encoding of an EMPTY context.
        assert!(message_representative(b"label", &[0u8; 511], b"m").is_none());
    }

    #[test]
    fn the_registered_row_matches_what_the_backend_can_run() {
        let p = Params::of(hybrid_row()).expect("params");
        assert_eq!(p.mldsa_public_key_len, ml_dsa_65::PK_LEN);
        assert_eq!(p.mldsa_signature_len, ml_dsa_65::SIG_LEN);
    }

    #[test]
    fn self_test_passes_on_this_build() {
        assert!(self_test());
    }

    /// The component results for one of the self-test's signatures, computed
    /// with the real primitives: `(ML-DSA under the Label, ML-DSA under an empty
    /// context, ML-DSA under the application context, Ed25519)`.
    fn components(signature: &[u8]) -> (bool, bool, bool, bool) {
        let row = hybrid_row();
        let p = Params::of(row).expect("params");
        let public_key = base64_decode(MLDSA65_ED25519_SELFTEST_PUBLIC_KEY_B64);
        let message = base64_decode(MLDSA65_ED25519_SELFTEST_MESSAGE_B64);
        let raw = &public_key[hex_decode(row.spki_prefix_hex).expect("prefix").len()..];
        let (mldsa_key, ed25519_key) = raw.split_at(p.mldsa_public_key_len);
        let (mldsa_sig, ed25519_sig) = signature.split_at(p.mldsa_signature_len);
        let m_prime = message_representative(p.label.as_bytes(), p.context.as_bytes(), &message).expect("M'");
        (
            mldsa65_verify(mldsa_key, &m_prime, mldsa_sig, p.label.as_bytes()),
            mldsa65_verify(mldsa_key, &m_prime, mldsa_sig, b""),
            mldsa65_verify(mldsa_key, &m_prime, mldsa_sig, p.context.as_bytes()),
            ed25519_verify(ed25519_key, &m_prime, ed25519_sig),
        )
    }

    /// Each of the three steps earns its place: the self-test passes for the
    /// correct construction and FAILS for every broken one below — each a real
    /// verifier built from the real primitives, wrong in one specific way.
    #[test]
    fn self_test_fails_for_every_broken_construction() {
        // The correct construction, rebuilt from the components.
        assert!(self_test_with(&|sig| {
            let (label, _, _, ed25519) = components(sig);
            label && ed25519
        }));

        // Step 1 catches a backend that verifies nothing (missing, erroring).
        assert!(!self_test_with(&|_| false));
        // …and steps 2-3 one that verifies everything.
        assert!(!self_test_with(&|_| true));

        // Step 2 catches an ML-DSA backend that ignores its context argument:
        // such a backend accepts a signature made under ANY context, so it is
        // modelled as "valid under the Label or under an empty context".
        assert!(!self_test_with(&|sig| {
            let (label, empty, _, ed25519) = components(sig);
            (label || empty) && ed25519
        }));
        // Step 1 catches the ML-DSA primitive being handed an empty context, or
        // the application context, instead of the Label (RFC-0033 §4.3).
        assert!(!self_test_with(&|sig| {
            let (_, empty, _, ed25519) = components(sig);
            empty && ed25519
        }));
        assert!(!self_test_with(&|sig| {
            let (_, _, application, ed25519) = components(sig);
            application && ed25519
        }));

        // Step 3 catches an OR in place of the AND…
        assert!(!self_test_with(&|sig| {
            let (label, _, _, ed25519) = components(sig);
            label || ed25519
        }));
        // …and a construction that checks the ML-DSA half only.
        assert!(!self_test_with(&|sig| components(sig).0));
        // Step 2 catches one that checks the Ed25519 half only (that step's
        // signature has a genuinely valid Ed25519 half).
        assert!(!self_test_with(&|sig| components(sig).3));
    }

    /// The self-test's three signatures are what the steps assume, component by
    /// component — otherwise a step could pass for the wrong reason.
    #[test]
    fn self_test_signatures_have_the_component_validity_each_step_relies_on() {
        let decode = base64_decode;
        // (Label, empty context, application context, Ed25519)
        assert_eq!(components(&decode(MLDSA65_ED25519_SELFTEST_VALID_SIGNATURE_B64)), (true, false, false, true));
        assert_eq!(components(&decode(MLDSA65_ED25519_SELFTEST_EMPTY_MLDSA_CONTEXT_SIGNATURE_B64)), (false, true, false, true));
        assert_eq!(components(&decode(MLDSA65_ED25519_SELFTEST_TAMPERED_ED25519_SIGNATURE_B64)), (true, false, false, false));
    }
}
