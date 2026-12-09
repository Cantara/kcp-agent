//! Behaviour the shared `vectors/verify/` corpus does not pin, found by mutation
//! testing Port 5a: each test here fails if one specific check in `verify.rs` (or
//! one field in `json.rs`) is removed, where the vector corpus alone would still
//! pass. Several of them are the difference between fail-closed and fail-open —
//! above all the pinned-hybrid-key test, the one line that keeps a runtime that
//! cannot check the hybrid from reporting a quantum-safe `verified`.
//!
//! Every expected status/`detail` was taken from the TypeScript reference's
//! `verifyResolved` on the same input — with the hybrid row reported unsupported
//! for the "unimplemented" cases, and implemented for the "Port 5b" cases at the
//! end of the REGISTRY section. The unimplemented cases run in EVERY build: in
//! one without the `verify-mldsa` feature through the real predicate, and in one
//! with it by turning the row off, so the fail-closed lines stay mutation-tested
//! now that the default build can verify the hybrid.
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

/// A runtime in which the hybrid row is NOT implemented: the real predicate in a
/// build without `verify-mldsa`, and the same predicate with the row turned off
/// in a build with it. Everything else is production's answer.
fn verify_without_hybrid(text: &str, material: &ResolvedMaterial) -> SignatureResult {
    verify_resolved(text, material, &|algorithm| algorithm != HYBRID && is_algorithm_implemented(algorithm))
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
    let (text, sig) = example("sealed-hybrid");
    let additional = &envelope(&sig)["additional_signatures"][0];
    assert_eq!(additional["algorithm"], HYBRID);
    let hybrid_key = additional["public_key"].as_str().unwrap();

    let result = verify_without_hybrid(&text, &pinned(&sig, hybrid_key));
    assert_result(&result, "unverifiable", "pinned key requires 'ML-DSA-65-Ed25519', which is not implemented in this runtime", "sealed-hybrid-eddsa-2026");
    // Without a pin the EdDSA top level still decides, and the hybrid additional
    // signature is surfaced as unsupported — never dropped, never `verified`.
    let unpinned = verify_without_hybrid(&text, &material(&sig));
    assert_result(&unpinned, "verified", "EdDSA signature verified (envelope key)", "sealed-hybrid-eddsa-2026");
    assert_eq!((unpinned.algorithm.as_deref(), unpinned.quantum_safe), (Some("EdDSA"), Some(false)));
    let listed = unpinned.additional.expect("additional");
    assert_eq!((listed.len(), listed[0].algorithm.as_str(), listed[0].status.as_str()), (1, HYBRID, "unsupported"));
    // A hybrid signature that is WRONG is not caught by a runtime that cannot
    // check it — which is exactly why it must say `unsupported`, not `verified`.
    let mut broken = envelope(&sig);
    broken["additional_signatures"][0]["signature"] = json!(flip_bit(additional["signature"].as_str().unwrap()));
    let result = verify_without_hybrid(&text, &material(&broken.to_string()));
    assert_eq!(result.additional.expect("additional")[0].status, "unsupported");

    // The build without the feature gives the same answers through the REAL
    // predicate, with no stand-in anywhere.
    #[cfg(not(feature = "verify-mldsa"))]
    {
        assert!(!is_algorithm_implemented(HYBRID), "a build without `verify-mldsa` has no ML-DSA construction");
        let result = verify(&text, &pinned(&sig, hybrid_key));
        assert_result(&result, "unverifiable", "pinned key requires 'ML-DSA-65-Ed25519', which is not implemented in this runtime", "sealed-hybrid-eddsa-2026");
        assert_eq!(verify(&text, &material(&sig)).additional.expect("additional")[0].status, "unsupported");
    }
}

// ── REGISTRY profile: the hybrid, verified for real ("Port 5b") ──────────────
// `examples/sealed-hybrid` was signed by another codebase and another crypto
// stack (scripts/seal-hybrid-example.mjs: Node's `node:crypto`, i.e. OpenSSL);
// here it is verified by `fips204` + `ed25519-dalek`, end to end through
// `verify_resolved` and the real capability predicate.

/// Splits the hybrid additional signature of the dual-signed example and returns
/// the envelope with one bit of the chosen byte flipped.
#[cfg(feature = "verify-mldsa")]
fn sealed_hybrid_with_hybrid_signature_byte_flipped(sig: &str, byte: usize) -> String {
    let mut e = envelope(sig);
    let mut bytes = base64_decode(e["additional_signatures"][0]["signature"].as_str().unwrap());
    assert_eq!(bytes.len(), 3373);
    bytes[byte] ^= 0x01;
    e["additional_signatures"][0]["signature"] = json!(base64_encode(&bytes));
    e.to_string()
}

#[cfg(feature = "verify-mldsa")]
#[test]
fn dual_signed_example_verifies_both_signatures_and_a_pinned_hybrid_key_is_quantum_safe() {
    assert!(is_algorithm_implemented(HYBRID), "a build with `verify-mldsa` implements the hybrid row");
    let (text, sig) = example("sealed-hybrid");
    let e = envelope(&sig);
    let hybrid_key = e["additional_signatures"][0]["public_key"].as_str().unwrap();
    let eddsa_key = e["public_key"].as_str().unwrap();

    // No pin: accepted on its EdDSA top level exactly as before (RFC-0033 R3),
    // but the hybrid additional signature is now really checked.
    let unpinned = verify(&text, &material(&sig));
    assert_result(&unpinned, "verified", "EdDSA signature verified (envelope key)", "sealed-hybrid-eddsa-2026");
    assert_eq!((unpinned.algorithm.as_deref(), unpinned.quantum_safe), (Some("EdDSA"), Some(false)));
    let listed = unpinned.additional.expect("additional");
    assert_eq!((listed.len(), listed[0].key_id.as_str(), listed[0].algorithm.as_str(), listed[0].status.as_str()), (1, "sealed-hybrid-mldsa65-ed25519-2026", HYBRID, "verified"));

    // Pinned hybrid key: the hybrid candidate has standing and determines the result.
    let pinned_hybrid = verify(&text, &pinned(&sig, hybrid_key));
    assert_result(&pinned_hybrid, "verified", "ML-DSA-65-Ed25519 signature verified (pinned key)", "sealed-hybrid-mldsa65-ed25519-2026");
    assert_eq!((pinned_hybrid.algorithm.as_deref(), pinned_hybrid.quantum_safe), (Some(HYBRID), Some(true)));

    // Pinned EdDSA key: standing through the top level; not quantum-safe.
    let pinned_eddsa = verify(&text, &pinned(&sig, eddsa_key));
    assert_result(&pinned_eddsa, "verified", "EdDSA signature verified (pinned key)", "sealed-hybrid-eddsa-2026");
    assert_eq!((pinned_eddsa.algorithm.as_deref(), pinned_eddsa.quantum_safe), (Some("EdDSA"), Some(false)));

    // Another, well-formed hybrid key pinned: no candidate carries it.
    let (_, other_sig, _) = vector("registry-hybrid-only-verified");
    let other_hybrid_key = envelope(&other_sig)["public_key"].as_str().unwrap().to_string();
    assert_ne!(other_hybrid_key, hybrid_key);
    assert_result(&verify(&text, &pinned(&sig, &other_hybrid_key)), "invalid", "pinned ML-DSA-65-Ed25519 key does not match any signature in the envelope", "sealed-hybrid-eddsa-2026");
}

/// AND-semantics end to end, on a signature another implementation made: one bit
/// flipped in ONLY the ML-DSA component, then in ONLY the Ed25519 component, of
/// the example's hybrid signature. Each makes the WHOLE envelope `invalid` — the
/// genuine EdDSA top level does not rescue it, and neither does a pinned key.
#[cfg(feature = "verify-mldsa")]
#[test]
fn dual_signed_example_with_one_hybrid_component_flipped_is_invalid() {
    let (text, sig) = example("sealed-hybrid");
    let e = envelope(&sig);
    let hybrid_key = e["additional_signatures"][0]["public_key"].as_str().unwrap();
    let eddsa_key = e["public_key"].as_str().unwrap();
    let detail = "ML-DSA-65-Ed25519 signature does not match manifest bytes";
    // ML-DSA component: bytes [0, 3309). Ed25519 component: bytes [3309, 3373).
    for byte in [0, 1500, 3308, 3309, 3341, 3372] {
        let flipped = sealed_hybrid_with_hybrid_signature_byte_flipped(&sig, byte);
        assert_result(&verify(&text, &material(&flipped)), "invalid", detail, "sealed-hybrid-eddsa-2026");
        assert_result(&verify(&text, &pinned(&flipped, hybrid_key)), "invalid", detail, "sealed-hybrid-eddsa-2026");
        assert_result(&verify(&text, &pinned(&flipped, eddsa_key)), "invalid", detail, "sealed-hybrid-eddsa-2026");
    }
    // The hybrid KEY altered in either half (and pinned as altered, so standing
    // is not what fails): the signature no longer verifies under it.
    for byte in [21 + 100, 21 + 1952 + 5] {
        let mut altered = envelope(&sig);
        let mut key = base64_decode(hybrid_key);
        assert_eq!(key.len(), 2005);
        key[byte] ^= 0x01;
        let key = base64_encode(&key);
        altered["additional_signatures"][0]["public_key"] = json!(key);
        assert_result(&verify(&text, &material(&altered.to_string())), "invalid", detail, "sealed-hybrid-eddsa-2026");
        assert_result(&verify(&text, &pinned(&altered.to_string(), &key)), "invalid", detail, "sealed-hybrid-eddsa-2026");
    }
    // A hybrid key or signature one byte short is an encoding failure, as for EdDSA.
    for member in ["signature", "public_key"] {
        let mut short = envelope(&sig);
        let value = drop_last_byte(short["additional_signatures"][0][member].as_str().unwrap());
        short["additional_signatures"][0][member] = json!(value);
        let result = verify(&text, &material(&short.to_string()));
        assert_result(&result, "invalid", "ML-DSA-65-Ed25519 key or signature does not have the registered encoding", "sealed-hybrid-eddsa-2026");
    }
}

/// The hybrid as the TOP-LEVEL algorithm (the vendored hybrid-only vector):
/// verified and quantum-safe as frozen, `invalid` once the manifest or either
/// signature component changes, and never rescued by the trailing-newline
/// tolerance.
#[cfg(feature = "verify-mldsa")]
#[test]
fn hybrid_only_envelope_is_invalid_when_the_manifest_or_either_component_changes() {
    let (text, sig, _) = vector("registry-hybrid-only-verified");
    let detail = "ML-DSA-65-Ed25519 signature does not match manifest bytes";
    let ok = verify(&text, &material(&sig));
    assert_result(&ok, "verified", "ML-DSA-65-Ed25519 signature verified (envelope key)", "hybrid-key");
    assert_eq!((ok.algorithm.as_deref(), ok.quantum_safe, &ok.additional), (Some(HYBRID), Some(true), &None));
    // The trailing-newline tolerance is a property of how the message is
    // obtained, so it holds for the hybrid too (design-v1.md §1.4 rule 6, Q4)…
    assert_eq!(verify(&format!("{}

", text), &material(&sig)).status, "verified");
    // …and nothing else about the manifest may change.
    assert_result(&verify(&format!("{} ", text), &material(&sig)), "invalid", detail, "hybrid-key");
    assert_result(&verify(&text.replacen("project", "Project", 1), &material(&sig)), "invalid", detail, "hybrid-key");

    for byte in [0usize, 2000, 3308, 3309, 3372] {
        let mut e = envelope(&sig);
        let mut bytes = base64_decode(e["signature"].as_str().unwrap());
        bytes[byte] ^= 0x80;
        e["signature"] = json!(base64_encode(&bytes));
        assert_result(&verify(&text, &material(&e.to_string())), "invalid", detail, "hybrid-key");
    }
    // The lenient forms stay closed for the hybrid: a lower-case algorithm name
    // is not a registered name (and is not LEGACY's either).
    let mut lower = envelope(&sig);
    lower["algorithm"] = json!("ml-dsa-65-ed25519");
    assert_result(&verify(&text, &material(&lower.to_string())), "unverifiable", "unsupported signature algorithm 'ml-dsa-65-ed25519'", "hybrid-key");
    // A declared EdDSA key does not apply to a hybrid top level (not its row's
    // encoding): the envelope's own key decides.
    let (_, eddsa_sig, _) = vector("registry-dual-eddsa-verified");
    let eddsa_key = envelope(&eddsa_sig)["public_key"].as_str().unwrap().to_string();
    assert_result(&verify(&text, &declared(&sig, &eddsa_key)), "verified", "ML-DSA-65-Ed25519 signature verified (envelope key)", "hybrid-key");
    // The envelope's own hybrid key, declared: used, and reported as such.
    let own_key = envelope(&sig)["public_key"].as_str().unwrap().to_string();
    assert_result(&verify(&text, &declared(&sig, &own_key)), "verified", "ML-DSA-65-Ed25519 signature verified (declared key)", "hybrid-key");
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
    // The same candidate relabelled as the hybrid, in a runtime that does not
    // implement it: registered, unchecked, and still no standing.
    let mut relabelled = envelope(&sig);
    relabelled["additional_signatures"][0]["algorithm"] = json!(HYBRID);
    assert_result(&verify_without_hybrid(&text, &pinned(&relabelled.to_string(), &key)), "invalid", detail, "top-key");
    // In a runtime that does implement it, the relabelled candidate is checked
    // first — and an EdDSA-sized key and signature are not the hybrid's
    // registered encoding. `invalid` either way; only the reason differs.
    let expected = if is_algorithm_implemented(HYBRID) { "ML-DSA-65-Ed25519 key or signature does not have the registered encoding" } else { detail };
    assert_result(&verify(&text, &pinned(&relabelled.to_string(), &key)), "invalid", expected, "top-key");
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

/// The same for a HYBRID top level, in a runtime that implements the row: a key
/// or signature that is not the row's registered length is an encoding failure,
/// reported as such — not as a cryptographic mismatch. Runs in every build: with
/// the row turned on by the predicate, and (with `verify-mldsa`) through the real
/// one.
#[test]
fn registry_hybrid_top_level_of_the_wrong_length_names_the_encoding() {
    let detail = "ML-DSA-65-Ed25519 key or signature does not have the registered encoding";
    let implemented = |text: &str, m: &ResolvedMaterial| verify_resolved(text, m, &|_| true);

    let (text, sig, _) = vector("registry-hybrid-only-verified");
    for pointer in ["/signature", "/public_key"] {
        let mut e = envelope(&sig);
        let member = e.pointer_mut(pointer).unwrap();
        *member = json!(drop_last_byte(member.as_str().unwrap()));
        assert_result(&implemented(&text, &material(&e.to_string())), "invalid", detail, "hybrid-key");
        #[cfg(feature = "verify-mldsa")]
        assert_result(&verify(&text, &material(&e.to_string())), "invalid", detail, "hybrid-key");
    }

    // An EdDSA envelope relabelled as the hybrid: EdDSA-sized key and signature
    // under the hybrid's name.
    let (text, sig, _) = vector("registry-dual-eddsa-verified");
    // (Without its additional signatures: RFC-0032 §6.2 rule 1 refuses them under
    // a non-EdDSA top level before any length is looked at.)
    let mut relabelled = envelope(&sig);
    relabelled.as_object_mut().unwrap().remove("additional_signatures");
    assert_eq!(verify(&text, &material(&relabelled.to_string())).status, "verified", "still a valid EdDSA envelope before relabelling");
    relabelled["algorithm"] = json!(HYBRID);
    assert_result(&implemented(&text, &material(&relabelled.to_string())), "invalid", detail, "top-key");
    #[cfg(feature = "verify-mldsa")]
    assert_result(&verify(&text, &material(&relabelled.to_string())), "invalid", detail, "top-key");
}

// ── REGISTRY profile: pinned-key classification (Decision D3 rule 1) ─────────

/// A pinned key is classified by its EXACT registered encoding — the row's SPKI
/// prefix AND the row's length, both — with the raw 32-byte Ed25519 key as the
/// only carve-out. A key that has one without the other is in no registered
/// encoding: `unverifiable`, never matched against the envelope as if it were a
/// key of that row.
#[test]
fn registry_pinned_key_must_have_both_the_rows_prefix_and_the_rows_length() {
    let detail = "cannot import public key: unrecognized public key encoding";

    // The hybrid row.
    let (text, sig) = example("sealed-hybrid");
    let hybrid_key = envelope(&sig)["additional_signatures"][0]["public_key"].as_str().unwrap().to_string();
    let hybrid_bytes = base64_decode(&hybrid_key);
    assert_eq!(hybrid_bytes.len(), 2005);
    let hybrid_cases = [
        ("right prefix, one byte short", drop_last_byte(&hybrid_key)),
        ("right prefix, one byte long", base64_encode(&[hybrid_bytes.as_slice(), &[0u8]].concat())),
        ("right prefix, prefix only", base64_encode(&hybrid_bytes[..21])),
        ("right length, first prefix byte changed", flip_bit(&hybrid_key)),
        ("right length, last prefix byte changed", {
            let mut bytes = hybrid_bytes.clone();
            bytes[20] ^= 1;
            base64_encode(&bytes)
        }),
    ];
    for (what, key) in &hybrid_cases {
        let result = verify(&text, &pinned(&sig, key));
        assert_eq!((result.status.as_str(), result.detail.as_str()), ("unverifiable", detail), "hybrid key, {}", what);
        assert_result(&result, "unverifiable", detail, "sealed-hybrid-eddsa-2026");
        let result = verify_without_hybrid(&text, &pinned(&sig, key));
        assert_eq!((result.status.as_str(), result.detail.as_str()), ("unverifiable", detail), "hybrid key, {}, hybrid off", what);
    }

    // The EdDSA row.
    let (text, sig, _) = vector("registry-dual-eddsa-verified");
    let top_key = envelope(&sig)["public_key"].as_str().unwrap().to_string();
    let top_bytes = base64_decode(&top_key);
    assert_eq!(top_bytes.len(), 44);
    assert_eq!(verify(&text, &pinned(&sig, &top_key)).status, "verified", "the untouched key has standing");
    // The raw 32-byte form IS classified (as an EdDSA key — the carve-out), so it
    // is not `unverifiable`; it is compared byte for byte with the envelope's
    // SubjectPublicKeyInfo and matches none.
    let raw_pinned = verify(&text, &pinned(&sig, &base64_encode(&raw_key(&top_key))));
    assert_result(&raw_pinned, "invalid", "pinned EdDSA key does not match any signature in the envelope", "top-key");
    let eddsa_cases = [
        ("right prefix, one byte short", drop_last_byte(&top_key)),
        ("right prefix, one byte long", base64_encode(&[top_bytes.as_slice(), &[0u8]].concat())),
        ("right length, X25519 prefix", wrap(X25519_SPKI_PREFIX, &raw_key(&top_key))),
        ("right length, first prefix byte changed", flip_bit(&top_key)),
        ("raw key, one byte long", base64_encode(&[raw_key(&top_key).as_slice(), &[0u8]].concat())),
        ("raw key, one byte short", base64_encode(&raw_key(&top_key)[..31])),
    ];
    for (what, key) in &eddsa_cases {
        let result = verify(&text, &pinned(&sig, key));
        assert_eq!((result.status.as_str(), result.detail.as_str()), ("unverifiable", detail), "EdDSA key, {}", what);
        assert_result(&result, "unverifiable", detail, "top-key");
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

    // The dual-signed example: the hybrid additional signature is `verified`
    // where this runtime implements the row, `unsupported` where it does not.
    let (text, sig) = example("sealed-hybrid");
    let block_with = |hybrid_status: &str| {
        format!(
            r#"{{"status":"verified","detail":"EdDSA signature verified (envelope key)","keyId":"sealed-hybrid-eddsa-2026","algorithm":"EdDSA","quantumSafe":false,"additional":[{{"keyId":"sealed-hybrid-mldsa65-ed25519-2026","algorithm":"ML-DSA-65-Ed25519","status":"{}"}}]}}"#,
            hybrid_status
        )
    };
    let block = signature_to_value(&verify(&text, &material(&sig)));
    assert_eq!(block.to_string(), block_with(if is_algorithm_implemented(HYBRID) { "verified" } else { "unsupported" }));
    let block = signature_to_value(&verify_without_hybrid(&text, &material(&sig)));
    assert_eq!(block.to_string(), block_with("unsupported"));
}
