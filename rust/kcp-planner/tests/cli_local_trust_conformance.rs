//! Regression coverage for the local-manifest `plan` path honoring
//! `--trust-key` / `--require-signature` (CVE-shaped bug: the CLI used to
//! verify a local manifest against its own declared/embedded key while
//! completely ignoring a pinned `--trust-key`, and never enforced
//! `--require-signature` at all — so a wrong trust key still printed
//! "verified" with exit 0, and an unsigned manifest with `--require-signature`
//! also exited 0).
//!
//! These drive the actual compiled binary (not just the library function),
//! because the bug was in the CLI's argument-handling/dispatch
//! (`bin/kcp-planner.rs`), not in the verification logic itself — a
//! library-level test alone would not catch a regression in that wiring.

use std::path::PathBuf;
use std::process::{Command, Output};

fn bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_kcp-planner"))
}

fn examples_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../examples")
}

fn run(args: &[&str]) -> Output {
    Command::new(bin()).args(args).output().expect("run kcp-planner")
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).to_string()
}

fn stdout(o: &Output) -> String {
    String::from_utf8_lossy(&o.stdout).to_string()
}

/// The `sealed` example's actual signing key (embedded in `knowledge.yaml.sig`,
/// base64 SPKI-DER) — the one that legitimately verifies this manifest.
const SEALED_CORRECT_KEY: &str = "MCowBQYDK2VwAyEAG9ReBP9qIJZzRIaEuzCViBeCJuNFyDP16oKyaHhZRcI=";

/// A well-formed (32 raw bytes, base64) ed25519 public key that is NOT the one
/// that signed the `sealed` example — a plausible attacker-supplied key, not a
/// malformed string, so this exercises the actual signature check rather than
/// a "can't load the key" short-circuit.
const WRONG_KEY: &str = "0boPh4gTKW/HJYdcKlUtvEP4IAl/XPhzMLsEAzxu2Og=";

#[test]
fn local_manifest_wrong_trust_key_is_rejected_not_verified() {
    let sealed = examples_dir().join("sealed");
    let o = run(&[
        "plan",
        "task",
        "--manifest",
        sealed.to_str().unwrap(),
        "--trust-key",
        WRONG_KEY,
        "--json",
    ]);
    assert!(
        !o.status.success(),
        "a wrong --trust-key must make the CLI fail (nonzero exit), got exit {:?}\nstdout: {}\nstderr: {}",
        o.status.code(),
        stdout(&o),
        stderr(&o)
    );
    let err = stderr(&o);
    assert!(
        err.contains("signature invalid"),
        "expected a clear 'signature invalid' refusal on stderr, got: {}",
        err
    );
    // The historical bug printed "verified (envelope key)" to stdout with exit 0
    // for this exact input — make sure that never comes back.
    let out = stdout(&o);
    assert!(
        !out.contains("\"status\": \"verified\""),
        "must never report the manifest verified against a key it wasn't signed with, got: {}",
        out
    );
}

#[test]
fn local_manifest_correct_trust_key_still_verifies() {
    // Positive-path / no-regression check: a CORRECT --trust-key on a validly
    // signed local manifest must still report verified with exit 0.
    let sealed = examples_dir().join("sealed");
    let o = run(&[
        "plan",
        "task",
        "--manifest",
        sealed.to_str().unwrap(),
        "--trust-key",
        SEALED_CORRECT_KEY,
        "--json",
    ]);
    assert!(
        o.status.success(),
        "a correct --trust-key must still verify and exit 0, got exit {:?}\nstdout: {}\nstderr: {}",
        o.status.code(),
        stdout(&o),
        stderr(&o)
    );
    let out = stdout(&o);
    assert!(
        out.contains("\"status\": \"verified\""),
        "expected a verified signature in the JSON output, got: {}",
        out
    );
    assert!(
        out.contains("pinned key"),
        "expected verification to report it checked against the pinned key, got: {}",
        out
    );
}

#[test]
fn local_manifest_require_signature_rejects_unsigned() {
    let fjordwire = examples_dir().join("fjordwire");
    let o = run(&[
        "plan",
        "task",
        "--manifest",
        fjordwire.to_str().unwrap(),
        "--require-signature",
    ]);
    assert!(
        !o.status.success(),
        "--require-signature on an unsigned local manifest must exit nonzero, got exit {:?}\nstdout: {}\nstderr: {}",
        o.status.code(),
        stdout(&o),
        stderr(&o)
    );
    let err = stderr(&o);
    assert!(
        err.contains("signature required"),
        "expected a clear 'signature required' refusal on stderr, got: {}",
        err
    );
}

#[test]
fn local_manifest_require_signature_passes_for_verified_signed_manifest() {
    // No-regression check: --require-signature must still succeed for a
    // validly signed manifest with no trust-key pinned.
    let sealed = examples_dir().join("sealed");
    let o = run(&[
        "plan",
        "task",
        "--manifest",
        sealed.to_str().unwrap(),
        "--require-signature",
        "--json",
    ]);
    assert!(
        o.status.success(),
        "--require-signature on a validly signed manifest must still succeed, got exit {:?}\nstdout: {}\nstderr: {}",
        o.status.code(),
        stdout(&o),
        stderr(&o)
    );
    assert!(stdout(&o).contains("\"status\": \"verified\""));
}

// ── the REGISTRY profile through the CLI (`examples/sealed-hybrid`) ──────────
// The same wiring, on a dual-signed envelope: an EdDSA top level plus an
// ML-DSA-65-Ed25519 additional signature. A binary built with the `verify-mldsa`
// feature (the default) checks it for real; one built without it cannot, and
// must say so. Both are pinned, each under its own `cfg`.

fn signature_block(o: &Output) -> serde_json::Value {
    let plan: serde_json::Value = serde_json::from_str(&stdout(o)).unwrap_or_else(|e| panic!("plan --json output: {}\n{}", e, stdout(o)));
    plan["signature"].clone()
}

/// The hybrid public key carried by the example's additional signature.
#[cfg(feature = "verify-ed25519")]
fn sealed_hybrid_key() -> String {
    let sig = std::fs::read_to_string(examples_dir().join("sealed-hybrid/knowledge.yaml.sig")).expect("read sealed-hybrid signature");
    let envelope: serde_json::Value = serde_json::from_str(&sig).expect("envelope json");
    let additional = &envelope["additional_signatures"][0];
    assert_eq!(additional["algorithm"], "ML-DSA-65-Ed25519");
    additional["public_key"].as_str().expect("public_key").to_string()
}

#[cfg(feature = "verify-mldsa")]
#[test]
fn dual_signed_manifest_reports_the_verified_hybrid_signature_in_json() {
    let sealed_hybrid = examples_dir().join("sealed-hybrid");
    let o = run(&["plan", "task", "--manifest", sealed_hybrid.to_str().unwrap(), "--require-signature", "--json"]);
    assert!(o.status.success(), "the dual-signed example verifies, got exit {:?}\nstderr: {}", o.status.code(), stderr(&o));
    // Without a pinned hybrid key the result is still driven by the EdDSA top
    // level (RFC-0033 R3) — `additional` is what shows the hybrid was checked.
    assert_eq!(
        signature_block(&o),
        serde_json::json!({
            "status": "verified",
            "detail": "EdDSA signature verified (envelope key)",
            "keyId": "sealed-hybrid-eddsa-2026",
            "algorithm": "EdDSA",
            "quantumSafe": false,
            "additional": [{ "keyId": "sealed-hybrid-mldsa65-ed25519-2026", "algorithm": "ML-DSA-65-Ed25519", "status": "verified" }],
        })
    );
}

#[cfg(feature = "verify-mldsa")]
#[test]
fn pinned_hybrid_key_is_verified_and_quantum_safe_with_an_ml_dsa_verifier() {
    let sealed_hybrid = examples_dir().join("sealed-hybrid");
    let key = sealed_hybrid_key();
    let o = run(&["plan", "task", "--manifest", sealed_hybrid.to_str().unwrap(), "--trust-key", &key, "--require-signature", "--json"]);
    assert!(o.status.success(), "a pinned hybrid key that signed the manifest verifies, got exit {:?}\nstderr: {}", o.status.code(), stderr(&o));
    assert_eq!(
        signature_block(&o),
        serde_json::json!({
            "status": "verified",
            "detail": "ML-DSA-65-Ed25519 signature verified (pinned key)",
            "keyId": "sealed-hybrid-mldsa65-ed25519-2026",
            "algorithm": "ML-DSA-65-Ed25519",
            "quantumSafe": true,
            "additional": [{ "keyId": "sealed-hybrid-mldsa65-ed25519-2026", "algorithm": "ML-DSA-65-Ed25519", "status": "verified" }],
        })
    );
}

/// Through the real binary: one bit of ONLY the ML-DSA component, then of ONLY
/// the Ed25519 component, of the example's hybrid signature. Either is fatal,
/// with or without the hybrid key pinned — the genuine EdDSA top-level signature
/// does not rescue the envelope.
#[cfg(feature = "verify-mldsa")]
#[test]
fn dual_signed_manifest_with_one_hybrid_component_flipped_is_invalid() {
    use kcp_planner::signature_envelope::{base64_decode, base64_encode};
    let key = sealed_hybrid_key();
    for (label, byte) in [("mldsa", 1500usize), ("ed25519", 3309 + 32)] {
        let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!("sealed-hybrid-{}-flipped", label));
        std::fs::create_dir_all(&dir).expect("create scratch dir");
        for file in ["knowledge.yaml", "knowledge.yaml.sig", "ledger.md"] {
            std::fs::copy(examples_dir().join("sealed-hybrid").join(file), dir.join(file)).expect("copy example file");
        }
        let mut envelope: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(dir.join("knowledge.yaml.sig")).expect("read signature")).expect("envelope json");
        let mut signature = base64_decode(envelope["additional_signatures"][0]["signature"].as_str().expect("signature"));
        assert_eq!(signature.len(), 3373);
        signature[byte] ^= 0x01;
        envelope["additional_signatures"][0]["signature"] = serde_json::json!(base64_encode(&signature));
        std::fs::write(dir.join("knowledge.yaml.sig"), envelope.to_string()).expect("write tampered signature");

        for pin in [None, Some(key.as_str())] {
            let mut args = vec!["plan", "task", "--manifest", dir.to_str().unwrap(), "--json"];
            if let Some(pin) = pin {
                args.extend(["--trust-key", pin]);
            }
            let o = run(&args);
            assert!(!o.status.success(), "{} component flipped (pin: {}) must fail, got exit {:?}\nstdout: {}", label, pin.is_some(), o.status.code(), stdout(&o));
            assert!(stderr(&o).contains("signature invalid"), "got: {}", stderr(&o));
            assert!(stderr(&o).contains("ML-DSA-65-Ed25519 signature does not match manifest bytes"), "got: {}", stderr(&o));
            assert!(!stdout(&o).contains("\"status\": \"verified\""), "got: {}", stdout(&o));
        }
    }
}

#[cfg(all(feature = "verify-ed25519", not(feature = "verify-mldsa")))]
#[test]
fn dual_signed_manifest_reports_the_unchecked_hybrid_signature_in_json() {
    let sealed_hybrid = examples_dir().join("sealed-hybrid");
    let o = run(&["plan", "task", "--manifest", sealed_hybrid.to_str().unwrap(), "--require-signature", "--json"]);
    assert!(o.status.success(), "the EdDSA top level verifies, got exit {:?}\nstderr: {}", o.status.code(), stderr(&o));
    assert_eq!(
        signature_block(&o),
        serde_json::json!({
            "status": "verified",
            "detail": "EdDSA signature verified (envelope key)",
            "keyId": "sealed-hybrid-eddsa-2026",
            "algorithm": "EdDSA",
            "quantumSafe": false,
            "additional": [{ "keyId": "sealed-hybrid-mldsa65-ed25519-2026", "algorithm": "ML-DSA-65-Ed25519", "status": "unsupported" }],
        })
    );
}

#[cfg(all(feature = "verify-ed25519", not(feature = "verify-mldsa")))]
#[test]
fn pinned_hybrid_key_is_never_reported_verified_without_an_ml_dsa_verifier() {
    // This build has no ML-DSA construction. Pinning the hybrid key asks for a
    // check it cannot make, so the answer is `unverifiable` — never `verified`,
    // never `quantumSafe: true` on the strength of the EdDSA signature alone.
    let sealed_hybrid = examples_dir().join("sealed-hybrid");
    let key = sealed_hybrid_key();
    let o = run(&["plan", "task", "--manifest", sealed_hybrid.to_str().unwrap(), "--trust-key", &key, "--json"]);
    assert_eq!(
        signature_block(&o),
        serde_json::json!({
            "status": "unverifiable",
            "detail": "pinned key requires 'ML-DSA-65-Ed25519', which is not implemented in this runtime",
            "keyId": "sealed-hybrid-eddsa-2026",
        })
    );

    let o = run(&["plan", "task", "--manifest", sealed_hybrid.to_str().unwrap(), "--trust-key", &key, "--require-signature", "--json"]);
    assert!(!o.status.success(), "--require-signature must refuse an unverifiable pin, got exit {:?}\nstdout: {}", o.status.code(), stdout(&o));
    assert!(stderr(&o).contains("signature required but unverifiable"), "got: {}", stderr(&o));
    assert!(!stdout(&o).contains("\"status\": \"verified\""), "got: {}", stdout(&o));
}

#[test]
fn dual_signed_manifest_unloadable_trust_key_never_falls_back_to_the_envelope_key() {
    let sealed_hybrid = examples_dir().join("sealed-hybrid");
    let missing = examples_dir().join("sealed-hybrid/no-such-key.pem");
    let args = ["plan", "task", "--manifest", sealed_hybrid.to_str().unwrap(), "--trust-key", missing.to_str().unwrap(), "--json"];
    let block = signature_block(&run(&args));
    assert_eq!(block["status"], "unverifiable", "got: {}", block);
    assert!(block["detail"].as_str().is_some_and(|d| d.starts_with("cannot load public key: ")), "got: {}", block);

    let o = run(&[&args[..], &["--require-signature"]].concat());
    assert!(!o.status.success(), "--require-signature must refuse an unloadable pin, got exit {:?}\nstdout: {}", o.status.code(), stdout(&o));
    assert!(stderr(&o).contains("signature required but unverifiable"), "got: {}", stderr(&o));
}

#[test]
fn dual_signed_manifest_tampered_is_invalid() {
    // A copy of the example with one manifest byte changed, in a scratch
    // directory under the build's own temp dir.
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join("sealed-hybrid-tampered");
    std::fs::create_dir_all(&dir).expect("create scratch dir");
    for file in ["knowledge.yaml", "knowledge.yaml.sig", "ledger.md"] {
        std::fs::copy(examples_dir().join("sealed-hybrid").join(file), dir.join(file)).expect("copy example file");
    }
    let manifest = std::fs::read_to_string(dir.join("knowledge.yaml")).expect("read manifest");
    let tampered = manifest.replace("project: sealed-hybrid-ledger", "project: sealed-hybrid-ledger-tampered");
    assert_ne!(tampered, manifest);
    std::fs::write(dir.join("knowledge.yaml"), tampered).expect("write tampered manifest");

    let o = run(&["plan", "task", "--manifest", dir.to_str().unwrap(), "--json"]);
    assert!(!o.status.success(), "a tampered manifest must fail, got exit {:?}\nstdout: {}", o.status.code(), stdout(&o));
    assert!(stderr(&o).contains("signature invalid"), "got: {}", stderr(&o));
    assert!(!stdout(&o).contains("\"status\": \"verified\""), "got: {}", stdout(&o));
}
