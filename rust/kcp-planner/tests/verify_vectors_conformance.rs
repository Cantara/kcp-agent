//! Conformance vectors for the pure verification core (`.claude/pqc-design/
//! design-v1.md` §1.1, §1.8). Each file in the repo-root `vectors/verify/` is a
//! frozen `(text, material) -> SignatureResult` fixture, generated from the
//! TypeScript reference's `verifyResolved`. The corpus is language-agnostic and
//! read in place — no per-port copy. If every vector passes, `verify_resolved`
//! decides exactly as the reference (and the Java port) do: same status, same
//! `detail` byte for byte, same `keyId`/`algorithm`/`quantumSafe`/`additional`/
//! `warnings`. Mirrors TypeScript's `test/verify-vectors.test.ts`.
//!
//! Every field is compared exactly. There is no "compare by prefix" carve-out
//! for platform wording here.
//!
//! "Port 5a": this build claims the `ML-DSA-65-Ed25519` row but has no
//! construction for it, so a vector that depends on that row's capability must
//! land on its `expect_if_unsupported` branch — "support is a property of the
//! runtime". Port 5b flips those vectors to `expect`.
#![cfg(feature = "verify-ed25519")]

use kcp_planner::signature_registry::is_algorithm_implemented;
use kcp_planner::{verify_resolved, AdditionalSignatureStatus, Loaded, ResolvedMaterial, SignatureResult};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::path::PathBuf;

/// `string | { error }` — a resolved text or the reason it could not be loaded.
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

/// JSON has no `undefined`: `null` means "absent", as the generator encodes it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct RawMaterial {
    raw_signature: RawLoaded,
    declared_key: Option<RawLoaded>,
    pinned_key: Option<RawLoaded>,
    manifest_key_id: Option<String>,
    scheme_hint: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ExpectedAdditional {
    key_id: String,
    algorithm: String,
    status: String,
}

/// `deny_unknown_fields` on purpose: a result field this port does not model
/// would otherwise be silently ignored instead of failing the comparison.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Expected {
    status: String,
    detail: String,
    key_id: Option<String>,
    algorithm: Option<String>,
    quantum_safe: Option<bool>,
    additional: Option<Vec<ExpectedAdditional>>,
    warnings: Option<Vec<String>>,
}

impl From<Expected> for SignatureResult {
    fn from(e: Expected) -> SignatureResult {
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
struct VerifyVector {
    name: String,
    #[allow(dead_code)]
    description: String,
    text: String,
    material: RawMaterial,
    /// When true, `implemented` is a predicate returning false for every algorithm.
    #[serde(rename = "implementedReturnsFalse", default)]
    implemented_returns_false: bool,
    expect: Expected,
    /// The outcome when a named algorithm's row is NOT implemented in the running
    /// build, keyed by registry algorithm name.
    #[serde(default)]
    expect_if_unsupported: Option<BTreeMap<String, Expected>>,
}

/// Which frozen expectation a vector was held to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Branch {
    Expect,
    ExpectIfUnsupported,
}

struct Outcome {
    name: String,
    touches_hybrid: bool,
    branch: Branch,
    actual: SignatureResult,
    expected: SignatureResult,
}

fn vectors_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../vectors/verify")
}

fn load_vectors() -> Vec<(String, String, VerifyVector)> {
    let pattern = vectors_dir().join("*.json");
    let mut out = Vec::new();
    for entry in glob::glob(pattern.to_str().unwrap()).expect("glob pattern") {
        let path = entry.expect("dir entry");
        let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {}", path.display(), e));
        let v: VerifyVector = serde_json::from_str(&text).unwrap_or_else(|e| panic!("parse {}: {}", path.display(), e));
        out.push((path.file_name().unwrap().to_string_lossy().to_string(), text, v));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out
}

/// Run one vector exactly as the reference's own vector test does: against the
/// REAL capability predicate, never forced either way (unless the vector itself
/// asks for the all-false predicate).
fn run(raw_text: &str, v: VerifyVector) -> Outcome {
    let touches_hybrid = serde_json::from_str::<serde_json::Value>(raw_text).expect("json")["material"].to_string().contains("ML-DSA-65-Ed25519");
    let material = ResolvedMaterial {
        raw_signature: v.material.raw_signature.into(),
        declared_key: v.material.declared_key.map(Into::into),
        pinned_key: v.material.pinned_key.map(Into::into),
        manifest_key_id: v.material.manifest_key_id,
        scheme_hint: v.material.scheme_hint,
    };
    if v.implemented_returns_false {
        let actual = verify_resolved(&v.text, &material, &|_| false);
        return Outcome { name: v.name, touches_hybrid, branch: Branch::Expect, actual, expected: v.expect.into() };
    }
    let actual = verify_resolved(&v.text, &material, &is_algorithm_implemented);
    let unsupported = v.expect_if_unsupported.and_then(|by_algorithm| by_algorithm.into_iter().find(|(algorithm, _)| !is_algorithm_implemented(algorithm)));
    match unsupported {
        Some((_, expected)) => Outcome { name: v.name, touches_hybrid, branch: Branch::ExpectIfUnsupported, actual, expected: expected.into() },
        None => Outcome { name: v.name, touches_hybrid, branch: Branch::Expect, actual, expected: v.expect.into() },
    }
}

fn outcomes() -> Vec<Outcome> {
    load_vectors().into_iter().map(|(_, raw_text, v)| run(&raw_text, v)).collect()
}

// Without this, deleting the corpus would make the suite pass with nothing to check.
#[test]
fn corpus_is_non_trivial() {
    let vectors = load_vectors();
    assert!(vectors.len() >= 20, "expected >= 20 verify vectors, found {}", vectors.len());
}

#[test]
fn every_vector_name_matches_its_filename() {
    for (file, _, v) in load_vectors() {
        assert_eq!(format!("{}.json", v.name), file);
    }
}

/// The proof: every vector reproduces its frozen outcome, field for field.
#[test]
fn every_vector_produces_the_frozen_outcome() {
    let outcomes = outcomes();
    let failures: Vec<String> = outcomes
        .iter()
        .filter(|o| o.actual != o.expected)
        .map(|o| format!("  {} ({:?}):\n    expected {:?}\n    actual   {:?}", o.name, o.branch, o.expected, o.actual))
        .collect();
    assert!(failures.is_empty(), "{} of {} verify vectors diverged:\n{}", failures.len(), outcomes.len(), failures.join("\n"));
}

/// Every vector that does not touch the hybrid row is held to its one `expect`
/// — the outcome the TypeScript and Java ports produce — never to a fallback.
#[test]
fn non_hybrid_vectors_are_held_to_the_reference_expect() {
    let outcomes = outcomes();
    let non_hybrid: Vec<&Outcome> = outcomes.iter().filter(|o| !o.touches_hybrid).collect();
    assert!(non_hybrid.len() >= 30, "expected >= 30 non-hybrid vectors, found {}", non_hybrid.len());
    for o in non_hybrid {
        assert_eq!(o.branch, Branch::Expect, "{} does not touch the hybrid row and must not use a fallback expectation", o.name);
        assert_eq!(o.actual, o.expected, "{}", o.name);
    }
}

/// Port 5a's capability statement, pinned: this build has no ML-DSA construction,
/// so every vector that carries an `expect_if_unsupported` for the hybrid row is
/// decided by it — `unverifiable` when the hybrid is the top-level algorithm, and
/// recorded as `unsupported` (never dropped, never `verified`) when it is an
/// additional signature. Port 5b wires the construction and must change this
/// test, deliberately, to the `expect` branch.
#[test]
fn hybrid_vectors_land_on_expect_if_unsupported() {
    assert!(!is_algorithm_implemented("ML-DSA-65-Ed25519"), "Port 5a has no ML-DSA construction");
    let outcomes = outcomes();
    let unsupported: Vec<&Outcome> = outcomes.iter().filter(|o| o.branch == Branch::ExpectIfUnsupported).collect();
    let names: Vec<&str> = unsupported.iter().map(|o| o.name.as_str()).collect();
    assert_eq!(
        names,
        ["registry-dual-eddsa-and-hybrid-additional", "registry-hybrid-only-verified", "registry-pinned-hybrid-key-verified"],
        "the vectors whose outcome depends on the hybrid row's capability"
    );
    for o in &unsupported {
        assert!(o.touches_hybrid, "{}", o.name);
        assert_eq!(o.actual, o.expected, "{}", o.name);
        assert_ne!(o.actual.algorithm.as_deref(), Some("ML-DSA-65-Ed25519"), "{}: nothing may be reported as verified by the hybrid", o.name);
        assert_ne!(o.actual.quantum_safe, Some(true), "{}", o.name);
        for a in o.actual.additional.iter().flatten().filter(|a| a.algorithm == "ML-DSA-65-Ed25519") {
            assert_eq!(a.status, "unsupported", "{}: a hybrid additional signature is surfaced as unsupported", o.name);
        }
    }
    // The downgrade case does not depend on capability: a pinned hybrid key (its
    // row is recognised from the key's registered encoding alone) against an
    // EdDSA-only envelope is `invalid` either way, so it has one expectation.
    let downgrade = outcomes.iter().find(|o| o.name == "registry-pinned-hybrid-key-downgrade-is-invalid").expect("downgrade vector");
    assert_eq!(downgrade.branch, Branch::Expect);
    assert_eq!(downgrade.actual, downgrade.expected);
    assert_eq!(downgrade.actual.status, "invalid");
    assert_eq!(downgrade.actual.detail, "pinned ML-DSA-65-Ed25519 key does not match any signature in the envelope");
}

// Without this, a vector that drifts to carry NO `expect_if_unsupported` while
// genuinely depending on the hybrid row's capability would pass or fail by the
// accident of which build runs it.
#[test]
fn every_vector_naming_the_hybrid_row_carries_expect_if_unsupported() {
    for (_, raw_text, v) in load_vectors() {
        let material = serde_json::from_str::<serde_json::Value>(&raw_text).expect("json")["material"].to_string();
        if material.contains("ML-DSA-65-Ed25519") && !v.name.contains("downgrade") {
            assert!(v.expect_if_unsupported.is_some(), "{} touches the hybrid row but has no expect_if_unsupported", v.name);
        }
    }
}
