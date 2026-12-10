//! `--require-signature` and `--require-signature=quantum-safe` through the real
//! compiled binary (`.claude/pqc-design/design-v1.md` §4, "Port 6") — the CLI
//! wiring, not just the policy function (`require_signature_vectors_conformance`
//! covers that). The same four scenarios, on the same committed examples, as the
//! TypeScript reference's `test/require-signature-cli.test.ts`:
//!
//! (a) classical-only verified manifest + quantum-safe  -> refused, by name
//! (b) hybrid-verified manifest + quantum-safe          -> accepted
//! (c) bare `--require-signature` on both               -> unchanged
//! (d) unsigned / invalid manifest + quantum-safe       -> refused as before
#![cfg(feature = "verify-ed25519")]

use std::path::PathBuf;
use std::process::{Command, Output};

fn bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_kcp-planner"))
}

fn example(name: &str) -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../examples").join(name).to_str().unwrap().to_string()
}

/// `plan task --manifest <manifest> --json <extra…>`.
fn plan(manifest: &str, extra: &[&str]) -> Output {
    let mut args = vec!["plan", "task", "--manifest", manifest, "--json"];
    args.extend_from_slice(extra);
    Command::new(bin()).args(&args).output().expect("run kcp-planner")
}

fn stderr(o: &Output) -> String {
    String::from_utf8_lossy(&o.stderr).to_string()
}

fn signature(o: &Output) -> serde_json::Value {
    let out = String::from_utf8_lossy(&o.stdout).to_string();
    let plan: serde_json::Value = serde_json::from_str(&out).unwrap_or_else(|e| panic!("plan --json output: {}\n{}\nstderr: {}", e, out, stderr(o)));
    plan["signature"].clone()
}

fn envelope(example_name: &str) -> serde_json::Value {
    let sig = std::fs::read_to_string(PathBuf::from(example(example_name)).join("knowledge.yaml.sig")).expect("read signature");
    serde_json::from_str(&sig).expect("envelope json")
}

/// The hybrid public key carried by the dual-signed example's additional signature.
fn hybrid_key() -> String {
    let additional = envelope("sealed-hybrid")["additional_signatures"][0].clone();
    assert_eq!(additional["algorithm"], "ML-DSA-65-Ed25519");
    additional["public_key"].as_str().expect("public_key").to_string()
}

const QUANTUM_SAFE: &str = "--require-signature=quantum-safe";
const NOT_QUANTUM_SAFE: &str = "quantum-safe signature required but the manifest verified with EdDSA, which is not quantum-safe";

fn assert_refused(o: &Output, needle: &str) {
    assert_eq!(o.status.code(), Some(1), "expected exit 1\nstdout: {}\nstderr: {}", String::from_utf8_lossy(&o.stdout), stderr(o));
    assert!(o.stdout.is_empty(), "a refused plan must print nothing on stdout: {}", String::from_utf8_lossy(&o.stdout));
    assert!(stderr(o).contains(needle), "stderr should contain {:?}, got: {}", needle, stderr(o));
}

// ── (a) classical-only verified + quantum-safe ───────────────────────────────

#[test]
fn a_classical_only_verified_manifest_is_refused_by_name() {
    assert_refused(&plan(&example("sealed"), &[QUANTUM_SAFE]), NOT_QUANTUM_SAFE);
}

#[test]
fn a_pinning_the_correct_ed25519_key_does_not_make_it_quantum_safe() {
    let key = envelope("sealed")["public_key"].as_str().unwrap().to_string();
    assert_refused(&plan(&example("sealed"), &["--trust-key", &key, QUANTUM_SAFE]), NOT_QUANTUM_SAFE);
}

/// RFC-0033 R3: without a pinned hybrid key the classical signature determines
/// the result, so a verified *additional* hybrid signature is not enough.
#[test]
fn a_dual_signed_manifest_without_a_pinned_hybrid_key_is_refused_too() {
    assert_refused(&plan(&example("sealed-hybrid"), &[QUANTUM_SAFE]), NOT_QUANTUM_SAFE);
}

// ── (b) hybrid-verified + quantum-safe ───────────────────────────────────────

#[cfg(feature = "verify-mldsa")]
#[test]
fn b_a_hybrid_verified_manifest_is_accepted_and_reported_quantum_safe() {
    let o = plan(&example("sealed-hybrid"), &["--trust-key", &hybrid_key(), QUANTUM_SAFE]);
    assert!(o.status.success(), "exit {:?}\nstderr: {}", o.status.code(), stderr(&o));
    let sig = signature(&o);
    assert_eq!(sig["status"], "verified");
    assert_eq!(sig["algorithm"], "ML-DSA-65-Ed25519");
    assert_eq!(sig["quantumSafe"], true);
}

/// A build without an ML-DSA verifier fails closed (unverifiable), never open.
#[cfg(not(feature = "verify-mldsa"))]
#[test]
fn b_without_an_ml_dsa_verifier_the_same_command_fails_closed() {
    let o = plan(&example("sealed-hybrid"), &["--trust-key", &hybrid_key(), QUANTUM_SAFE]);
    assert_refused(&o, "quantum-safe signature required but unverifiable");
}

// ── (c) the bare flag is unchanged ───────────────────────────────────────────

#[test]
fn c_bare_flag_accepts_a_classical_only_verified_manifest() {
    let o = plan(&example("sealed"), &["--require-signature"]);
    assert!(o.status.success(), "exit {:?}\nstderr: {}", o.status.code(), stderr(&o));
    assert_eq!(signature(&o)["status"], "verified");
}

#[test]
fn c_bare_flag_accepts_the_dual_signed_manifest_on_its_classical_signature() {
    let o = plan(&example("sealed-hybrid"), &["--require-signature"]);
    assert!(o.status.success(), "exit {:?}\nstderr: {}", o.status.code(), stderr(&o));
    let sig = signature(&o);
    assert_eq!(sig["status"], "verified");
    assert_eq!(sig["algorithm"], "EdDSA");
    assert_eq!(sig["quantumSafe"], false);
}

#[cfg(feature = "verify-mldsa")]
#[test]
fn c_bare_flag_accepts_a_hybrid_verified_manifest() {
    let o = plan(&example("sealed-hybrid"), &["--trust-key", &hybrid_key(), "--require-signature"]);
    assert!(o.status.success(), "exit {:?}\nstderr: {}", o.status.code(), stderr(&o));
    assert_eq!(signature(&o)["quantumSafe"], true);
}

#[test]
fn c_bare_flag_refuses_an_unsigned_manifest_with_the_same_message_as_before() {
    let o = plan(&example("fjordwire"), &["--require-signature"]);
    assert_refused(&o, "signature required but unsigned: manifest declares no signature");
    assert!(!stderr(&o).contains("quantum-safe"), "the bare flag must not mention quantum safety: {}", stderr(&o));
}

#[test]
fn c_equals_verified_is_the_bare_flag_spelled_out() {
    assert!(plan(&example("sealed"), &["--require-signature=verified"]).status.success());
    let o = plan(&example("fjordwire"), &["--require-signature=verified"]);
    assert_refused(&o, "signature required but unsigned");
    assert!(!stderr(&o).contains("quantum-safe"));
}

/// `--require-signature quantum-safe` (space, not `=`) is the bare flag followed
/// by a positional — exactly as before the level existed.
#[test]
fn c_bare_flag_still_does_not_swallow_the_next_argument() {
    let o = plan(&example("sealed"), &["--require-signature", "quantum-safe"]);
    assert!(o.status.success(), "exit {:?}\nstderr: {}", o.status.code(), stderr(&o));
}

#[test]
fn c_without_the_flag_nothing_is_required() {
    assert!(plan(&example("fjordwire"), &[]).status.success());
}

// ── (d) unsigned / invalid + quantum-safe ────────────────────────────────────

#[test]
fn d_unsigned_manifest_is_refused() {
    let o = plan(&example("fjordwire"), &[QUANTUM_SAFE]);
    assert_refused(&o, "quantum-safe signature required but unsigned: manifest declares no signature");
}

#[test]
fn d_invalid_manifest_gets_the_existing_refusal_with_or_without_the_flag() {
    let tampered = example("governed-skills/knowledge.tampered.yaml");
    let without = plan(&tampered, &[]);
    let with_flag = plan(&tampered, &[QUANTUM_SAFE]);
    assert_refused(&with_flag, "signature invalid:");
    assert_eq!(stderr(&with_flag), stderr(&without));
    assert_eq!(without.status.code(), Some(1));
}

#[test]
fn d_a_wrong_pinned_key_is_still_invalid_not_merely_not_quantum_safe() {
    let o = plan(&example("sealed"), &["--trust-key", "0boPh4gTKW/HJYdcKlUtvEP4IAl/XPhzMLsEAzxu2Og=", QUANTUM_SAFE]);
    assert_refused(&o, "signature invalid:");
}

// ── the value is validated ───────────────────────────────────────────────────

#[test]
fn an_unknown_level_is_a_usage_error_never_a_weaker_requirement() {
    let o = plan(&example("sealed"), &["--require-signature=quantum"]);
    assert_eq!(o.status.code(), Some(2), "stderr: {}", stderr(&o));
    assert!(stderr(&o).contains("Invalid option: --require-signature=quantum (expected one of: verified, quantum-safe)"), "{}", stderr(&o));
    assert!(o.stdout.is_empty());
}

// ── the same requirement on the `--follow` path ──────────────────────────────

#[cfg(feature = "network")]
#[test]
fn follow_path_enforces_the_same_requirement() {
    assert_refused(&plan(&example("sealed"), &["--follow", QUANTUM_SAFE]), NOT_QUANTUM_SAFE);
    assert!(plan(&example("sealed"), &["--follow", "--require-signature"]).status.success());
    #[cfg(feature = "verify-mldsa")]
    assert!(plan(&example("sealed-hybrid"), &["--follow", "--trust-key", &hybrid_key(), QUANTUM_SAFE]).status.success());
}
