//! Conformance vectors for the `--require-signature[=<level>]` policy
//! (`.claude/pqc-design/design-v1.md` §4, "Port 6"). Each file in the repo-root
//! `vectors/require-signature/` is a frozen `(requirement, SignatureResult) ->
//! error-or-null` fixture generated from the TypeScript reference's
//! `signatureRequirementError`; the corpus is read in place. Mirrors TypeScript's
//! `test/require-signature-vectors.test.ts`.
//!
//! The policy is a pure function of a verification RESULT, so the vectors carry
//! results. What ties them to real verification is checked here too: a vector
//! naming a `verifyVector` is re-derived by running `verify_resolved` on that
//! `vectors/verify/` fixture in this build, and the requirement is applied to
//! what actually came out.
#![cfg(feature = "verify-ed25519")]

use kcp_planner::signature_registry::is_algorithm_implemented;
use kcp_planner::{verify_resolved, AdditionalSignatureStatus, Loaded, ResolvedMaterial, SignatureRequirement, SignatureResult};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawAdditional {
    key_id: String,
    algorithm: String,
    status: String,
}

/// `deny_unknown_fields` on purpose: a result field this port does not model
/// would otherwise be silently ignored.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawResult {
    status: String,
    detail: String,
    key_id: Option<String>,
    algorithm: Option<String>,
    quantum_safe: Option<bool>,
    additional: Option<Vec<RawAdditional>>,
    warnings: Option<Vec<String>>,
}

impl From<RawResult> for SignatureResult {
    fn from(e: RawResult) -> SignatureResult {
        SignatureResult {
            status: e.status,
            detail: e.detail,
            key_id: e.key_id,
            algorithm: e.algorithm,
            quantum_safe: e.quantum_safe,
            additional: e
                .additional
                .map(|list| list.into_iter().map(|a| AdditionalSignatureStatus { key_id: a.key_id, algorithm: a.algorithm, status: a.status }).collect()),
            warnings: e.warnings,
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Expect {
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct Unsupported {
    signature: RawResult,
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct RequirementVector {
    name: String,
    #[allow(dead_code)]
    description: String,
    requirement: String,
    #[serde(rename = "verifyVector")]
    verify_vector: Option<String>,
    signature: RawResult,
    expect: Expect,
    #[serde(default)]
    expect_if_unsupported: BTreeMap<String, Unsupported>,
}

// ── the slice of a vectors/verify/ fixture needed to re-run it ───────────────
#[derive(Debug, Deserialize)]
#[serde(untagged)]
enum RawLoaded {
    Text(String),
    Error { error: String },
}

impl From<RawLoaded> for Loaded {
    fn from(raw: RawLoaded) -> Loaded {
        match raw {
            RawLoaded::Text(text) => Loaded::Text(text),
            RawLoaded::Error { error } => Loaded::Error(error),
        }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawMaterial {
    raw_signature: RawLoaded,
    declared_key: Option<RawLoaded>,
    pinned_key: Option<RawLoaded>,
    manifest_key_id: Option<String>,
    scheme_hint: Option<String>,
}

#[derive(Debug, Deserialize)]
struct VerifyFixture {
    text: String,
    material: RawMaterial,
    expect: RawResult,
}

fn vectors_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../vectors")
}

fn load_vectors() -> Vec<(String, RequirementVector)> {
    let pattern = vectors_root().join("require-signature/*.json");
    let mut out = Vec::new();
    for entry in glob::glob(pattern.to_str().unwrap()).expect("glob pattern") {
        let path = entry.expect("dir entry");
        let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {}", path.display(), e));
        let v: RequirementVector = serde_json::from_str(&text).unwrap_or_else(|e| panic!("parse {}: {}", path.display(), e));
        out.push((path.file_name().unwrap().to_string_lossy().to_string(), v));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

fn requirement(v: &RequirementVector) -> SignatureRequirement {
    SignatureRequirement::parse(&v.requirement).unwrap_or_else(|| panic!("{}: unknown requirement '{}'", v.name, v.requirement))
}

#[test]
fn corpus_is_non_trivial_and_covers_both_levels() {
    let vectors = load_vectors();
    assert!(vectors.len() >= 20, "expected >= 20 require-signature vectors, found {}", vectors.len());
    for level in SignatureRequirement::ALL {
        assert!(vectors.iter().any(|(_, v)| v.requirement == level.as_str()), "no vector for level {}", level.as_str());
    }
}

#[test]
fn every_vector_name_matches_its_filename() {
    for (file, v) in load_vectors() {
        assert_eq!(format!("{}.json", v.name), file);
    }
}

/// The proof: the policy reproduces every frozen outcome, message for message —
/// on the main result and on every `expect_if_unsupported` one.
#[test]
fn every_vector_produces_the_frozen_outcome() {
    let mut failures = Vec::new();
    let mut checked = 0;
    for (_, v) in load_vectors() {
        let level = requirement(&v);
        let actual = level.error(&v.signature.into());
        checked += 1;
        if actual != v.expect.error {
            failures.push(format!("  {}:\n    expected {:?}\n    actual   {:?}", v.name, v.expect.error, actual));
        }
        for (algorithm, u) in v.expect_if_unsupported {
            let actual = level.error(&u.signature.into());
            checked += 1;
            if actual != u.error {
                failures.push(format!("  {} (without {}):\n    expected {:?}\n    actual   {:?}", v.name, algorithm, u.error, actual));
            }
        }
    }
    assert!(failures.is_empty(), "{} of {} outcomes diverged:\n{}", failures.len(), checked, failures.join("\n"));
}

/// End to end in THIS build: verify the referenced `vectors/verify/` fixture for
/// real, then apply the requirement to the live result. Which frozen error it is
/// held to follows the real capability predicate, never the test.
#[test]
fn every_vector_holds_on_the_live_verification_result() {
    let mut replayed = 0;
    for (_, v) in load_vectors() {
        let Some(from) = v.verify_vector.clone() else { continue };
        let path = vectors_root().join("verify").join(format!("{}.json", from));
        let fixture: VerifyFixture =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {}", path.display(), e))).expect("verify fixture");
        let level = requirement(&v);
        // The frozen result is the verify corpus's own, not a copy that can drift.
        assert_eq!(SignatureResult::from(v.signature), SignatureResult::from(fixture.expect), "{}: `signature` is not {}'s `expect`", v.name, from);

        let material = ResolvedMaterial {
            raw_signature: fixture.material.raw_signature.into(),
            declared_key: fixture.material.declared_key.map(Into::into),
            pinned_key: fixture.material.pinned_key.map(Into::into),
            manifest_key_id: fixture.material.manifest_key_id,
            scheme_hint: fixture.material.scheme_hint,
        };
        let live = verify_resolved(&fixture.text, &material, &is_algorithm_implemented);
        let expected = match v.expect_if_unsupported.into_iter().find(|(algorithm, _)| !is_algorithm_implemented(algorithm)) {
            Some((_, u)) => u.error,
            None => v.expect.error,
        };
        assert_eq!(level.error(&live), expected, "{}: live result {:?}", v.name, live);
        replayed += 1;
    }
    assert!(replayed >= 20, "expected >= 20 vectors replayed against verify_resolved, got {}", replayed);
}

#[test]
fn quantum_safe_is_strictly_stricter_than_any() {
    for (_, v) in load_vectors() {
        let result: SignatureResult = v.signature.into();
        let verified = SignatureRequirement::Any.error(&result).is_none();
        let quantum_safe = SignatureRequirement::QuantumSafe.error(&result).is_none();
        assert_eq!(verified, result.status == "verified", "{}", v.name);
        assert_eq!(quantum_safe, result.status == "verified" && result.quantum_safe == Some(true), "{}", v.name);
        assert!(!quantum_safe || verified, "{}: quantum-safe accepted what any rejects", v.name);
    }
}

#[test]
fn an_invalid_result_never_satisfies_either_level_even_naming_a_quantum_safe_algorithm() {
    let forged = SignatureResult {
        status: "invalid".into(),
        detail: "x".into(),
        algorithm: Some("ML-DSA-65-Ed25519".into()),
        quantum_safe: Some(true),
        ..Default::default()
    };
    assert_eq!(SignatureRequirement::Any.error(&forged).as_deref(), Some("signature required but invalid: x"));
    assert_eq!(SignatureRequirement::QuantumSafe.error(&forged).as_deref(), Some("quantum-safe signature required but invalid: x"));
}

#[test]
fn parse_accepts_exactly_the_documented_levels() {
    assert_eq!(SignatureRequirement::parse("any"), Some(SignatureRequirement::Any));
    assert_eq!(SignatureRequirement::parse("quantum-safe"), Some(SignatureRequirement::QuantumSafe));
    for bad in ["", "true", "Quantum-Safe", "quantum_safe", "pqc", "none", "verified", "Any"] {
        assert_eq!(SignatureRequirement::parse(bad), None, "{:?}", bad);
    }
}

/// The refusal names the remedy exactly when a verified quantum-safe additional
/// signature is present. Wording only: an unsupported or unregistered additional
/// entry never earns the hint, and `any` is satisfied regardless.
#[test]
fn the_refusal_names_the_remedy_only_for_a_verified_quantum_safe_additional_signature() {
    const HINT: &str = "(a verified ML-DSA-65-Ed25519 additional signature is present; pin its key with --trust-key to have it determine the result)";
    let with = |algorithm: &str, status: &str| SignatureResult {
        status: "verified".into(),
        detail: "d".into(),
        algorithm: Some("EdDSA".into()),
        quantum_safe: Some(false),
        additional: Some(vec![AdditionalSignatureStatus { key_id: "k".into(), algorithm: algorithm.into(), status: status.into() }]),
        ..Default::default()
    };
    assert_eq!(
        SignatureRequirement::QuantumSafe.error(&with("ML-DSA-65-Ed25519", "verified")),
        Some(format!("quantum-safe signature required but the manifest verified with EdDSA, which is not quantum-safe: d {}", HINT))
    );
    assert!(!SignatureRequirement::QuantumSafe.error(&with("ML-DSA-65-Ed25519", "unsupported")).unwrap().contains("--trust-key"));
    assert!(!SignatureRequirement::QuantumSafe.error(&with("SLH-DSA-SHA2-128s", "verified")).unwrap().contains("--trust-key"));
    assert!(!SignatureRequirement::QuantumSafe.error(&with("EdDSA", "verified")).unwrap().contains("--trust-key"));
    assert_eq!(SignatureRequirement::Any.error(&with("ML-DSA-65-Ed25519", "verified")), None);
}

#[test]
fn levels_are_ordered_weakest_first_so_max_is_the_strictest() {
    assert!(SignatureRequirement::QuantumSafe > SignatureRequirement::Any);
    assert_eq!(None.max(Some(SignatureRequirement::Any)), Some(SignatureRequirement::Any));
    assert_eq!(Some(SignatureRequirement::QuantumSafe).max(Some(SignatureRequirement::Any)), Some(SignatureRequirement::QuantumSafe));
}
