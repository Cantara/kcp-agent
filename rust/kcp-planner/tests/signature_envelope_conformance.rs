//! Conformance for the strict envelope parser, against the vendored
//! `vectors/signature/envelope/strict-parsing.json` (RFC-0032 §3.3 / §6.2
//! ground-truth cases, copied byte for byte from knowledge-context-protocol).
//! Each vector is the exact byte content of a hypothetical `<manifest>.sig`; the
//! raw bytes go to the parser, never re-encoded as text first — several are
//! deliberately not valid UTF-8. Mirrors TypeScript's
//! `test/signature-envelope.test.ts` and the Java port's equivalent.
#![cfg(feature = "verify-ed25519")]

use kcp_planner::signature_envelope::{
    base64_decode, classify_profile, grace_period_active, grace_period_warnings_for, parse_envelope_strict, EnvelopeProfile, GRACE_PERIOD_ENDS_IN_VERSION,
};
use serde_json::Value;
use std::path::PathBuf;

fn vectors() -> Vec<Value> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../vectors/signature/envelope/strict-parsing.json");
    let text = std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {}", path.display(), e));
    let file: Value = serde_json::from_str(&text).unwrap_or_else(|e| panic!("parse {}: {}", path.display(), e));
    file["vectors"].as_array().expect("vectors").clone()
}

fn bytes_of(v: &Value) -> Vec<u8> {
    base64_decode(v["sig_file_base64"].as_str().expect("sig_file_base64"))
}

fn vector(name: &str) -> Value {
    vectors().into_iter().find(|v| v["name"] == name).unwrap_or_else(|| panic!("no strict-parsing vector named {}", name))
}

#[test]
fn every_strict_parsing_vector_parses_as_frozen() {
    let vectors = vectors();
    assert!(vectors.len() >= 25, "expected >= 25 strict-parsing vectors, found {}", vectors.len());
    for v in &vectors {
        let name = v["name"].as_str().expect("name");
        let result = parse_envelope_strict(&bytes_of(v));
        match v["expect"].as_str().expect("expect") {
            "valid" => assert!(result.is_ok(), "{} should be well-formed, got {:?}", name, result),
            "malformed" => {
                let reason = result.expect_err(&format!("{} should be malformed", name));
                assert!(reason.starts_with("RFC-0032 §"), "{}: a reason names its rule, got {:?}", name, reason);
            }
            other => panic!("unknown expectation {:?}", other),
        }
    }
}

/// The reason is contract (it becomes part of a `detail` or a warning), so pin
/// the rule each named vector is the ground-truth case for.
#[test]
fn malformed_vectors_are_attributed_to_the_right_rule() {
    let cases = [
        ("malformed-oversize", "RFC-0032 §3.3 rule 1: envelope is "),
        ("malformed-bom", "RFC-0032 §3.3 rule 2: starts with a UTF-8 byte order mark"),
        ("malformed-not-utf8", "RFC-0032 §3.3 rule 2: not valid UTF-8"),
        ("malformed-yaml-syntax", "RFC-0032 §3.3 rule 3: not exactly one JSON value ("),
        ("malformed-trailing-content", "RFC-0032 §3.3 rule 3: not exactly one JSON value (trailing content after the JSON value at position "),
        ("malformed-empty-file", "RFC-0032 §3.3 rule 3: not exactly one JSON value (unexpected end of input at position 0)"),
        ("malformed-raw-base64-profile", "RFC-0032 §3.3 rule 3: not exactly one JSON value ("),
        ("malformed-null-value", "RFC-0032 §3.3 rule 4: the JSON value is not an object"),
        ("malformed-array-value", "RFC-0032 §3.3 rule 4: the JSON value is not an object"),
        ("malformed-duplicate-member", "RFC-0032 §3.3 rule 5: a member name appears twice"),
        ("malformed-absent-key-id", "RFC-0032 §3.3 rule 6: key_id is absent, not a string, or empty"),
        ("malformed-empty-key-id", "RFC-0032 §3.3 rule 6: key_id is absent, not a string, or empty"),
        ("malformed-non-string-algorithm", "RFC-0032 §3.3 rule 6: algorithm is absent or not a string"),
        ("malformed-base64-newline", "RFC-0032 §3.3 rule 7: "),
        ("malformed-base64-urlsafe", "RFC-0032 §3.3 rule 7: "),
        ("malformed-base64-trailing-chars", "RFC-0032 §3.3 rule 7: "),
        ("malformed-additional-signatures-under-non-eddsa-top", "RFC-0032 §6.2 rule 1: additional_signatures present under a non-EdDSA top-level algorithm"),
        ("malformed-additional-signatures-not-array", "RFC-0032 §6.2 rule 2: additional_signatures is not an array"),
        ("malformed-additional-signatures-too-many", "RFC-0032 §6.2 rule 2: additional_signatures has more than 4 elements"),
        ("malformed-additional-signatures-nested", "RFC-0032 §6.2 rule 4: an additional_signatures element has a member other than key_id/algorithm/public_key/signature ('additional_signatures')"),
        ("malformed-additional-signatures-unknown-member", "RFC-0032 §6.2 rule 4: an additional_signatures element has a member other than key_id/algorithm/public_key/signature ('"),
        ("malformed-additional-signatures-missing-member", "RFC-0032 §6.2 rule 4: an additional_signatures element is missing a required member"),
        ("malformed-additional-signatures-empty-key-id", "RFC-0032 §6.2 rule 5: an additional_signatures element has an empty key_id"),
    ];
    for (name, prefix) in cases {
        let reason = parse_envelope_strict(&bytes_of(&vector(name))).expect_err(name);
        assert!(reason.starts_with(prefix), "{}: expected a reason starting {:?}, got {:?}", name, prefix, reason);
    }
}

#[test]
fn valid_vectors_yield_the_envelope_members() {
    let baseline = parse_envelope_strict(&bytes_of(&vector("valid-baseline"))).expect("valid-baseline");
    assert_eq!(baseline.key_id, "conformance-key-1");
    assert_eq!(baseline.algorithm, "EdDSA");
    assert!(baseline.additional_signatures.is_empty());

    let dual = parse_envelope_strict(&bytes_of(&vector("valid-additional-signatures-clean"))).expect("valid-additional-signatures-clean");
    assert_eq!(dual.algorithm, "EdDSA");
    assert!(!dual.additional_signatures.is_empty(), "the container vector carries an additional signature");
    for entry in &dual.additional_signatures {
        assert!(!entry.key_id.is_empty());
    }
}

/// RFC-0032 §6.2's closing sentence: an empty array is the same as an absent
/// member, so it skips every §6.2 shape rule — including rule 1.
#[test]
fn empty_additional_signatures_is_the_same_as_absent() {
    let envelope = r#"{"key_id":"k","algorithm":"ML-DSA-65-Ed25519","public_key":"","signature":"","additional_signatures":[]}"#;
    let parsed = parse_envelope_strict(envelope.as_bytes()).expect("an empty array is permitted");
    assert!(parsed.additional_signatures.is_empty());
    let non_empty = envelope.replace("[]", "[{}]");
    assert!(parse_envelope_strict(non_empty.as_bytes()).unwrap_err().starts_with("RFC-0032 §6.2 rule 1"));
}

/// The grace period warns and never fails: it names the first violated rule and
/// the (still undecided) cutover, and stays silent for a strict-clean envelope
/// and for a raw signature file, which has no envelope to evaluate.
#[test]
fn grace_period_warns_once_naming_the_rule_and_the_placeholder_cutover() {
    assert!(grace_period_active(), "no cutover version has been decided, so the grace period is on");
    assert_eq!(GRACE_PERIOD_ENDS_IN_VERSION, "a future kcp-agent version (target not yet decided)");

    let missing_key_id = r#"{"algorithm":"EdDSA","public_key":"QQ==","signature":"QQ=="}"#;
    assert_eq!(classify_profile(missing_key_id), EnvelopeProfile::Legacy);
    assert_eq!(
        grace_period_warnings_for(missing_key_id),
        Some(vec![
            "RFC-0032 §3.3 rule 6: key_id is absent, not a string, or empty — will be rejected as malformed starting a future kcp-agent version (target not yet decided)"
                .to_string()
        ])
    );

    let clean = String::from_utf8(bytes_of(&vector("valid-baseline"))).expect("the baseline is UTF-8");
    assert_eq!(classify_profile(&clean), EnvelopeProfile::Legacy, "an ordinary EdDSA envelope stays on LEGACY");
    assert_eq!(grace_period_warnings_for(&clean), None);
    assert_eq!(grace_period_warnings_for("c2lnbmF0dXJl"), None, "a raw signature file is not an envelope");
    assert_eq!(grace_period_warnings_for("[]"), None);
}
