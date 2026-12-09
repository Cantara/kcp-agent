//! Behaviour the shared `vectors/verify/` corpus does not pin, found by mutation
//! testing Port 5a: each test here fails if one specific check in `verify.rs` (or
//! one field in `json.rs`) is removed, where the vector corpus alone would still
//! pass. Several of them are the difference between fail-closed and fail-open —
//! above all the pinned-hybrid-key test, the one line that keeps this build (no
//! ML-DSA construction) from reporting a quantum-safe `verified`.
//!
//! Every expected status/`detail` was taken from the TypeScript reference's
//! `verifyResolved` on the same input, with the hybrid row reported unsupported.
//! Fixtures are the repo's own: `examples/sealed` (a LEGACY envelope),
//! `examples/sealed-hybrid` (EdDSA top level + a hybrid additional signature) and
//! two REGISTRY vectors, mutated in place.
#![cfg(feature = "verify-ed25519")]

use kcp_planner::json::signature_to_value;
use kcp_planner::model::Signing;
use kcp_planner::signature_envelope::{base64_decode, base64_encode};
use kcp_planner::signature_registry::is_algorithm_implemented;
use kcp_planner::{verify_manifest_text, verify_resolved, Loaded, ResolvedMaterial, SignatureResult};
use serde_json::{json, Value};
use std::path::PathBuf;

const HYBRID: &str = "ML-DSA-65-Ed25519";

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn read(relative: &str) -> String {
    let path = repo_root().join(relative);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {}", path.display(), e))
}

/// `(manifest text, raw signature text)` of an example directory.
fn example(dir: &str) -> (String, String) {
    (read(&format!("examples/{}/knowledge.yaml", dir)), read(&format!("examples/{}/knowledge.yaml.sig", dir)))
}

/// `(text, raw signature text, whole vector)` of a `vectors/verify/` fixture.
fn vector(name: &str) -> (String, String, Value) {
    let v: Value = serde_json::from_str(&read(&format!("vectors/verify/{}.json", name))).expect("vector json");
    (v["text"].as_str().expect("text").to_string(), v["material"]["rawSignature"].as_str().expect("rawSignature").to_string(), v)
}

fn envelope(raw_signature: &str) -> Value {
    serde_json::from_str(raw_signature).expect("envelope json")
}

fn material(raw_signature: &str) -> ResolvedMaterial {
    ResolvedMaterial { raw_signature: Loaded::Text(raw_signature.to_string()), declared_key: None, pinned_key: None, manifest_key_id: None, scheme_hint: None }
}

fn pinned(raw_signature: &str, key: &str) -> ResolvedMaterial {
    ResolvedMaterial { pinned_key: Some(Loaded::Text(key.to_string())), ..material(raw_signature) }
}

fn declared(raw_signature: &str, key: &str) -> ResolvedMaterial {
    ResolvedMaterial { declared_key: Some(Loaded::Text(key.to_string())), ..material(raw_signature) }
}

/// Production's predicate — never a stand-in.
fn verify(text: &str, material: &ResolvedMaterial) -> SignatureResult {
    verify_resolved(text, material, &is_algorithm_implemented)
}

#[track_caller]
fn assert_result(actual: &SignatureResult, status: &str, detail: &str, key_id: &str) {
    assert_eq!((actual.status.as_str(), actual.detail.as_str(), actual.key_id.as_deref()), (status, detail, Some(key_id)));
    if status != "verified" {
        assert_eq!((&actual.algorithm, &actual.quantum_safe, &actual.additional, &actual.warnings), (&None, &None, &None, &None), "only a verified result carries the optional fields");
    }
}

/// base64 with one bit of the decoded bytes flipped (still canonical base64).
fn flip_bit(b64: &str) -> String {
    let mut bytes = base64_decode(b64);
    bytes[0] ^= 1;
    base64_encode(&bytes)
}

/// base64 of the decoded bytes minus the last one.
fn drop_last_byte(b64: &str) -> String {
    let bytes = base64_decode(b64);
    base64_encode(&bytes[..bytes.len() - 1])
}

/// The raw 32-byte key inside a base64 Ed25519 SubjectPublicKeyInfo.
fn raw_key(spki_b64: &str) -> Vec<u8> {
    let bytes = base64_decode(spki_b64);
    assert_eq!(bytes.len(), 44);
    bytes[12..].to_vec()
}

/// 44 bytes shaped like an Ed25519 SPKI but with another 12-byte prefix.
fn wrap(prefix: [u8; 12], raw: &[u8]) -> String {
    base64_encode(&[&prefix[..], raw].concat())
}

/// The X25519 SubjectPublicKeyInfo prefix: Ed25519's with the OID's last byte changed.
const X25519_SPKI_PREFIX: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x21, 0x00];

// ── REGISTRY profile: pinned key ─────────────────────────────────────────────

/// The one line between this build and a false quantum-safe `verified`: the
/// envelope's EdDSA top level verifies, its hybrid additional signature cannot
/// be checked, and the consumer pinned the hybrid key. Standing would be granted
/// by a candidate nothing verified, so the answer must be `unverifiable`.
#[test]
fn pinned_hybrid_key_is_unverifiable_while_the_hybrid_is_unimplemented() {
    assert!(!is_algorithm_implemented(HYBRID), "Port 5a has no ML-DSA construction; Port 5b must revisit this test");
    let (text, sig) = example("sealed-hybrid");
    let additional = &envelope(&sig)["additional_signatures"][0];
    assert_eq!(additional["algorithm"], HYBRID);
    let hybrid_key = additional["public_key"].as_str().unwrap();

    let result = verify(&text, &pinned(&sig, hybrid_key));
    assert_result(&result, "unverifiable", "pinned key requires 'ML-DSA-65-Ed25519', which is not implemented in this runtime", "sealed-hybrid-eddsa-2026");
}

/// A pinned key that cannot be loaded never falls back to the envelope's own key
/// (the LEGACY case is vectors/verify/pinned-key-load-error-never-falls-back.json).
#[test]
fn registry_pinned_key_load_error_never_falls_back() {
    let (text, sig) = example("sealed-hybrid");
    let m = ResolvedMaterial { pinned_key: Some(Loaded::Error("boom".into())), ..material(&sig) };
    assert_result(&verify(&text, &m), "unverifiable", "cannot load public key: boom", "sealed-hybrid-eddsa-2026");
}

/// Standing needs a candidate in the pinned key's own algorithm. A candidate that
/// merely carries the pinned key's bytes under another algorithm — one nothing
/// verified — grants none.
#[test]
fn pinned_key_carried_only_by_a_candidate_of_another_algorithm_has_no_standing() {
    let (text, sig, _) = vector("registry-additional-unsupported-algorithm-not-dropped");
    let key = envelope(&sig)["additional_signatures"][0]["public_key"].as_str().unwrap().to_string();
    let detail = "pinned EdDSA key does not match any signature in the envelope";
    // As the vector has it: the additional candidate names an unregistered algorithm.
    assert_result(&verify(&text, &pinned(&sig, &key)), "invalid", detail, "top-key");
    // The same candidate relabelled as the (registered, unimplemented) hybrid.
    let mut relabelled = envelope(&sig);
    relabelled["additional_signatures"][0]["algorithm"] = json!(HYBRID);
    assert_result(&verify(&text, &pinned(&relabelled.to_string(), &key)), "invalid", detail, "top-key");
}

/// A pinned key in no registered encoding is `unverifiable` on the REGISTRY path
/// (a valid RSA SubjectPublicKeyInfo here), never a fallback to the envelope key.
#[test]
fn registry_pinned_key_in_an_unregistered_encoding_is_unverifiable() {
    let (text, sig, _) = vector("registry-dual-eddsa-verified");
    assert_result(&verify(&text, &pinned(&sig, RSA_1024_SPKI)), "unverifiable", "cannot import public key: unrecognized public key encoding", "top-key");
}

// ── REGISTRY profile: cryptographic and encoding failures ────────────────────

/// A REGISTRY envelope whose top-level signature is simply wrong for the bytes.
#[test]
fn registry_tampered_manifest_is_invalid() {
    let (text, sig) = example("sealed-hybrid");
    assert_eq!(verify(&text, &material(&sig)).status, "verified", "the untampered example verifies");
    let tampered = text.replace("sealed-hybrid-ledger", "sealed-hybrid-ledger-tampered");
    assert_ne!(tampered, text);
    assert_result(&verify(&tampered, &material(&sig)), "invalid", "EdDSA signature does not match manifest bytes", "sealed-hybrid-eddsa-2026");
    // The same under the correct pinned key: a pin grants standing, not validity.
    let top_key = envelope(&sig)["public_key"].as_str().unwrap().to_string();
    assert_result(&verify(&tampered, &pinned(&sig, &top_key)), "invalid", "EdDSA signature does not match manifest bytes", "sealed-hybrid-eddsa-2026");
}

/// An implemented additional signature that does not verify is fatal for the
/// whole envelope, however genuine the top level is.
#[test]
fn registry_wrong_additional_signature_is_invalid() {
    let (text, sig, _) = vector("registry-dual-eddsa-verified");
    let mut e = envelope(&sig);
    let flipped = flip_bit(e["additional_signatures"][0]["signature"].as_str().unwrap());
    e["additional_signatures"][0]["signature"] = json!(flipped);
    assert_result(&verify(&text, &material(&e.to_string())), "invalid", "EdDSA signature does not match manifest bytes", "top-key");
}

/// A key or signature of the wrong length is reported as an encoding failure —
/// its own `detail`, distinct from a cryptographic mismatch.
#[test]
fn registry_wrong_length_key_or_signature_names_the_encoding() {
    let (text, sig, _) = vector("registry-dual-eddsa-verified");
    let detail = "EdDSA key or signature does not have the registered encoding";
    for pointer in ["/signature", "/public_key", "/additional_signatures/0/signature", "/additional_signatures/0/public_key"] {
        let mut e = envelope(&sig);
        let member = e.pointer_mut(pointer).unwrap();
        *member = json!(drop_last_byte(member.as_str().unwrap()));
        let result = verify(&text, &material(&e.to_string()));
        assert_result(&result, "invalid", detail, "top-key");
    }
}

// ── REGISTRY profile: declared key (design-v1.md §1.4, Decision D3 rule 4) ───

#[test]
fn registry_declared_key_applies_only_in_the_top_level_rows_exact_encoding() {
    let (text, sig, _) = vector("registry-dual-eddsa-verified");
    let e = envelope(&sig);
    let top_key = e["public_key"].as_str().unwrap();
    let other_key = e["additional_signatures"][0]["public_key"].as_str().unwrap();

    // The envelope's own top-level key, declared: used, and reported as such.
    assert_result(&verify(&text, &declared(&sig, top_key)), "verified", "EdDSA signature verified (declared key)", "top-key");
    // Another well-formed EdDSA key, declared: used — so the signature fails.
    assert_result(&verify(&text, &declared(&sig, other_key)), "invalid", "EdDSA signature does not match manifest bytes", "top-key");
    // Right length, wrong SubjectPublicKeyInfo prefix: not this row's encoding,
    // so it is ignored and the envelope's key decides.
    let wrong_prefix = wrap(X25519_SPKI_PREFIX, &raw_key(other_key));
    assert_result(&verify(&text, &declared(&sig, &wrong_prefix)), "verified", "EdDSA signature verified (envelope key)", "top-key");
    // A raw 32-byte key is not the registered encoding either (the raw-key
    // carve-out is for the pinned key alone).
    let raw = base64_encode(&raw_key(other_key));
    assert_result(&verify(&text, &declared(&sig, &raw)), "verified", "EdDSA signature verified (envelope key)", "top-key");
    // A declared key that could not be loaded: the envelope's key decides.
    let unloadable = ResolvedMaterial { declared_key: Some(Loaded::Error("nope".into())), ..material(&sig) };
    assert_result(&verify(&text, &unloadable), "verified", "EdDSA signature verified (envelope key)", "top-key");
}

// ── LEGACY profile: key import ───────────────────────────────────────────────

/// A valid RSA-1024 SubjectPublicKeyInfo (throwaway key, generated for this test).
const RSA_1024_SPKI: &str = "MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDNKT3uGb8Nb1OMH0AopU8FyL6YIAWhEVjoeGO1qJvg+akXmFPm/n67pgoJ7JRyMo6pMh2qRhleo7+GysTNIsaZhf5qTDbh0GtVFlsjQkYpaDBNbg8uGB7gbcFT68Mz2eR5ltnmetfPFwCU1TDzVG3yQN3Ham+XwJD1pIzEgsGxTQIDAQAB";
/// Valid SubjectPublicKeyInfos of other key types (throwaway keys likewise).
const P256_SPKI: &str = "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEd9mLRVij8JZK92bTXckb/wTIll0BsnVKgaZR5/CdwQ3c6VIYuKs+vzvQTLoS4LKJfJKrmgNOh6+hKxK/eXWtxQ==";
const X25519_SPKI: &str = "MCowBQYDK2VuAyEA+dUDUadfJD5ptF9Na0lEjPbW6WmEjzwduowhaLQTgS0=";
const X448_SPKI: &str = "MEIwBQYDK2VvAzkAzv7r2JvUDvBEQyPkPMT5lX1QvY9ZfyQn0ScoE3rym2IxzP/4yOk/CmAkgnMhmfnJO0IgOY63exI=";
const ED448_SPKI: &str = "MEMwBQYDK2VxAzoAKwz4peWM5j3avxrl2Romv/QewxHrpDDQFFpLDY7vA/AWHq+8atCWKM44IuldLHtymyU8bKO7+3WA";

const INVALID_KEY_TYPE: &str = "cannot import public key: Invalid key type";
const INVALID_KEY_DATA: &str = "cannot import public key: Invalid keyData";

/// A key longer than 32 bytes is imported only as an Ed25519
/// SubjectPublicKeyInfo. The "last 32 bytes are the key" shortcut this port once
/// took would accept both of these: they end in the example's real key.
#[test]
fn legacy_key_with_the_right_bytes_under_the_wrong_spki_prefix_is_not_imported() {
    let (text, sig) = example("sealed");
    let real = raw_key(envelope(&sig)["public_key"].as_str().unwrap());
    assert_eq!(verify(&text, &material(&sig)).status, "verified", "the example verifies under its own key");

    let no_spki = wrap([0; 12], &real);
    let x25519 = wrap(X25519_SPKI_PREFIX, &real);
    for (key, detail) in [(&no_spki, INVALID_KEY_DATA), (&x25519, INVALID_KEY_TYPE)] {
        assert_result(&verify(&text, &declared(&sig, key)), "unverifiable", detail, "sealed-2026");
        assert_result(&verify(&text, &pinned(&sig, key)), "unverifiable", detail, "sealed-2026");
    }
}

/// The reference runtime words the two import failures differently, and `detail`
/// is contract: a well-formed SubjectPublicKeyInfo of another key type is
/// "Invalid key type"; bytes that are no SubjectPublicKeyInfo are "Invalid keyData".
#[test]
fn legacy_key_of_another_type_is_invalid_key_type_not_invalid_key_data() {
    let (text, sig) = example("sealed");
    let rsa_pem = format!("-----BEGIN PUBLIC KEY-----\n{}\n{}\n-----END PUBLIC KEY-----\n", &RSA_1024_SPKI[..64], &RSA_1024_SPKI[64..]);
    let rsa_with_trailing_byte = base64_encode(&[base64_decode(RSA_1024_SPKI), vec![0]].concat());
    for key in [RSA_1024_SPKI, rsa_pem.as_str(), rsa_with_trailing_byte.as_str(), P256_SPKI, X25519_SPKI, X448_SPKI, ED448_SPKI] {
        assert_result(&verify(&text, &pinned(&sig, key)), "unverifiable", INVALID_KEY_TYPE, "sealed-2026");
        assert_result(&verify(&text, &declared(&sig, key)), "unverifiable", INVALID_KEY_TYPE, "sealed-2026");
    }

    let hybrid_key = envelope(&example("sealed-hybrid").1)["additional_signatures"][0]["public_key"].as_str().unwrap().to_string();
    let truncated_rsa = drop_last_byte(RSA_1024_SPKI);
    // An Ed25519 OID over a key of the wrong length, and an X25519 one likewise.
    let short_ed25519 = base64_encode(&[&[0x30, 0x29, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x20, 0x00][..], &[7; 31]].concat());
    let short_x25519 = base64_encode(&[&[0x30, 0x29, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x03, 0x20, 0x00][..], &[7; 31]].concat());
    // A well-formed SubjectPublicKeyInfo naming an OID no runtime knows.
    let unknown_oid = wrap([0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x7f, 0x03, 0x21, 0x00], &[7; 32]);
    let zeros = base64_encode(&[0; 33]);
    for key in [hybrid_key.as_str(), truncated_rsa.as_str(), short_ed25519.as_str(), short_x25519.as_str(), unknown_oid.as_str(), zeros.as_str()] {
        assert_result(&verify(&text, &pinned(&sig, key)), "unverifiable", INVALID_KEY_DATA, "sealed-2026");
    }
}

// ── the `signing.scheme` gate ────────────────────────────────────────────────

/// The scheme is a hint, never used for dispatch: the legacy spellings and any
/// registered algorithm name pass the gate; anything else is refused before I/O.
#[test]
fn signing_scheme_gate_accepts_legacy_spellings_and_registered_names() {
    let source = repo_root().join("examples/sealed-hybrid/knowledge.yaml");
    let (text, _) = example("sealed-hybrid");
    let signing = |scheme: &str| Signing { scheme: Some(scheme.to_string()), public_key: None, signature: Some("knowledge.yaml.sig".to_string()), key_id: None };
    for scheme in ["ed25519", "EdDSA", "EDDSA", HYBRID] {
        let result = verify_manifest_text(&text, Some(&signing(scheme)), source.to_str());
        assert_result(&result, "verified", "EdDSA signature verified (envelope key)", "sealed-hybrid-eddsa-2026");
    }
    // Registered names are matched exactly; only the legacy spellings fold case.
    for scheme in ["rsa-9999", "ml-dsa-65-ed25519"] {
        let result = verify_manifest_text(&text, Some(&signing(scheme)), source.to_str());
        assert_eq!((result.status.as_str(), result.detail), ("unverifiable", format!("unsupported signing scheme '{}'", scheme)));
    }
}

// ── `--json`: the signature block ────────────────────────────────────────────

/// The four optional result fields reach the `--json` artifact, in the
/// reference's member order. Each expectation is the vector's own frozen object.
#[test]
fn signature_block_carries_algorithm_quantum_safe_additional_and_warnings() {
    for (name, field) in [
        ("registry-dual-eddsa-verified", "additional"),
        ("registry-additional-unsupported-algorithm-not-dropped", "additional"),
        ("grace-period-missing-key-id-is-verified-with-warning", "warnings"),
        ("grace-period-duplicate-member-is-verified-with-warning", "warnings"),
    ] {
        let (text, sig, v) = vector(name);
        let block = signature_to_value(&verify(&text, &material(&sig)));
        assert!(block[field].as_array().is_some_and(|entries| !entries.is_empty()), "{}: `{}` is present and non-empty", name, field);
        // Compared as text, so member order is part of the comparison.
        assert_eq!(block.to_string(), v["expect"].to_string(), "{}", name);
    }

    let (text, sig) = example("sealed-hybrid");
    let block = signature_to_value(&verify(&text, &material(&sig)));
    assert_eq!(
        block.to_string(),
        r#"{"status":"verified","detail":"EdDSA signature verified (envelope key)","keyId":"sealed-hybrid-eddsa-2026","algorithm":"EdDSA","quantumSafe":false,"additional":[{"keyId":"sealed-hybrid-mldsa65-ed25519-2026","algorithm":"ML-DSA-65-Ed25519","status":"unsupported"}]}"#
    );
}
