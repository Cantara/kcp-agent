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
