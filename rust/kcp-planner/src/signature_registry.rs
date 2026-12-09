//! Algorithm-agnostic signature registry — a Rust port of `src/signature-registry.ts`
//! ("Port 5a" of `.claude/pqc-design/design-v1.md`, mirroring TypeScript's Ports
//! 1-2 and Java's Port 4a). It introduces the registry/dispatch CONCEPT: a constant
//! table of algorithm rows, and [`verify_candidate`], the pure dispatch function
//! RFC-0032 §10 calls the "dispatch test".
//!
//! Row data is copied field for field from the vendored, pinned copy at
//! `vectors/signature/registry/signature-algorithms.json` (see
//! `vectors/signature/PROVENANCE.json`). RFC-0032 §4.5 requires each
//! implementation to keep the registry as a constant table in its own code, never
//! loaded at run time, with a test comparing every claimed row against that file
//! (`tests/signature_registry_conformance.rs`).
//!
//! **Scope of this port.** [`REGISTRY`] claims BOTH rows' data, so Rust's table
//! matches TypeScript's and Java's. Only `ed25519-pure` has a construction wired.
//! `rfc10073-mldsa-ed25519` (the real ML-DSA-65+Ed25519 hybrid, RFC-0033 §4) is
//! Port 5b's addition — no ML-DSA dependency exists in this crate yet. Until then
//! [`is_algorithm_implemented`] reports `ML-DSA-65-Ed25519` as NOT implemented in
//! this runtime — never a crash, never a false accept — purely because no
//! construction is wired for its row; no self-test is even attempted (RFC-0032
//! §4.5, RFC-0033 §3.5: the hybrid is optional for verifiers).
//!
//! `verify.rs`'s LEGACY profile does NOT call [`verify_candidate`]: that function's
//! exact-length gate (`public_key_len`/`signature_len`) only matches the REGISTRY
//! profile's strict, already-SPKI-decoded candidates. LEGACY's lenient decoder also
//! accepts a raw 32-byte key with no SPKI wrapper (documented behaviour, pinned by
//! `vectors/verify/raw-32-byte-key-*.json`). LEGACY therefore imports the key
//! itself exactly as before and calls the `ed25519-pure` construction — the same
//! function [`verify_candidate`] uses — directly. That is the "single Ed25519 call
//! site per language" design-v1.md §1.6 asks for.
//!
//! The table and [`find_row`] are always compiled (the resolve layer's
//! `signing.scheme` gate needs them even in the no-crypto WASM build); everything
//! that touches cryptography is behind the `verify-ed25519` feature.

/// A value in a registry row's `params` object.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ParamValue<'a> {
    Str(&'a str),
    Int(u64),
}

/// A row of the signature algorithm registry, field for field as the vendored
/// `vectors/signature/registry/signature-algorithms.json` has it. The lifetime
/// exists only so a test can build a synthetic row from vector data
/// (`vectors/signature/dispatch-synthetic-row.json`); production rows are
/// `'static`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SignatureAlgorithmRow<'a> {
    pub name: &'a str,
    pub quantum_safe: bool,
    pub spki_prefix_hex: &'a str,
    pub public_key_len: usize,
    pub signature_len: usize,
    pub construction: &'a str,
    pub params: &'a [(&'a str, ParamValue<'a>)],
}

/// The production registry table. Field for field identical to the vendored
/// `vectors/signature/registry/signature-algorithms.json`. `ML-DSA-65-Ed25519` is
/// reachable only through the REGISTRY profile's strict candidate dispatch — never
/// through LEGACY — and has no construction in this build (see the module doc).
pub const REGISTRY: &[SignatureAlgorithmRow<'static>] = &[
    SignatureAlgorithmRow {
        name: "EdDSA",
        quantum_safe: false,
        spki_prefix_hex: "302a300506032b6570032100",
        public_key_len: 44,
        signature_len: 64,
        construction: "ed25519-pure",
        params: &[],
    },
    SignatureAlgorithmRow {
        name: "ML-DSA-65-Ed25519",
        quantum_safe: true,
        spki_prefix_hex: "308207d1300a06082b06010505070630038207c100",
        public_key_len: 2005,
        signature_len: 3373,
        construction: "rfc10073-mldsa-ed25519",
        params: &[
            ("mldsa_parameter_set", ParamValue::Str("ML-DSA-65")),
            ("mldsa_public_key_len", ParamValue::Int(1952)),
            ("mldsa_signature_len", ParamValue::Int(3309)),
            ("label", ParamValue::Str("COMPSIG-MLDSA65-Ed25519-SHA512")),
            ("context", ParamValue::Str("KCP-MANIFEST-SIG-V1")),
        ],
    },
];

/// Look up a row by its registered name (exact string, no case folding), or
/// `None` if unregistered.
pub fn find_row<'t, 'a>(table: &'t [SignatureAlgorithmRow<'a>], name: &str) -> Option<&'t SignatureAlgorithmRow<'a>> {
    table.iter().find(|r| r.name == name)
}

#[cfg(feature = "verify-ed25519")]
pub use crypto::*;

#[cfg(feature = "verify-ed25519")]
mod crypto {
    use super::{find_row, SignatureAlgorithmRow, REGISTRY};
    use ed25519_dalek::{Signature, Verifier, VerifyingKey};
    use std::collections::BTreeMap;
    use std::sync::Mutex;

    /// A construction is the raw cryptographic primitive only: given an
    /// ALREADY-IMPORTED key (for every construction this build has: the 32 raw
    /// Ed25519 public-key bytes), exact signature bytes and exact message bytes,
    /// return whether they verify. No decoding, no registry length checks, no key
    /// import — those are [`verify_candidate`]'s job, or the LEGACY profile's
    /// lenient decoder. Keeping them out is what lets both profiles share one
    /// function per algorithm.
    pub type Construction = fn(key: &[u8; 32], signature: &[u8], message: &[u8]) -> bool;

    /// The constructions this build can run, by registry `construction` name.
    /// `rfc10073-mldsa-ed25519` is deliberately absent (Port 5b).
    pub fn construction_for(name: &str) -> Option<Construction> {
        match name {
            "ed25519-pure" => Some(ed25519_pure),
            _ => None,
        }
    }

    /// RFC 8032 Ed25519, pure mode — the single Ed25519 call site in this crate.
    /// `ed25519-dalek`'s `verify` (not `verify_strict`), for both profiles, so
    /// Ed25519 edge-case behaviour does not differ between them (design-v1.md
    /// §1.7). Key bytes that are not a curve point, or a signature that is not 64
    /// bytes, simply do not verify: the reference imports any 32 bytes as a key
    /// and reports the failure at verification time, so this must not surface as
    /// an import error.
    fn ed25519_pure(key: &[u8; 32], signature: &[u8], message: &[u8]) -> bool {
        let Ok(verifying_key) = VerifyingKey::from_bytes(key) else {
            return false;
        };
        let Ok(sig_bytes) = <&[u8; 64]>::try_from(signature) else {
            return false;
        };
        verifying_key.verify(message, &Signature::from_bytes(sig_bytes)).is_ok()
    }

    /// Import a row's public key bytes (its exact registered encoding — a full
    /// SubjectPublicKeyInfo) as the key type its construction expects. `None` when
    /// the bytes are not that encoding, or the construction has no importer.
    fn import_row_key(row: &SignatureAlgorithmRow<'_>, public_key: &[u8]) -> Option<[u8; 32]> {
        if row.construction != "ed25519-pure" {
            return None;
        }
        let prefix = hex_decode(row.spki_prefix_hex)?;
        let raw = public_key.strip_prefix(prefix.as_slice())?;
        raw.try_into().ok()
    }

    /// Decode an even-length hex string (a row's `spki_prefix_hex`).
    pub(crate) fn hex_decode(s: &str) -> Option<Vec<u8>> {
        let bytes = s.as_bytes();
        if !bytes.len().is_multiple_of(2) {
            return None;
        }
        let mut out = Vec::with_capacity(bytes.len() / 2);
        for pair in bytes.chunks(2) {
            let hi = (pair[0] as char).to_digit(16)?;
            let lo = (pair[1] as char).to_digit(16)?;
            out.push((hi * 16 + lo) as u8);
        }
        Some(out)
    }

    // ── capability detection (RFC-0032 §4.5, RFC-0033 §4.5) ──────────────────
    //
    // "Implemented in the current runtime" is decided ONLY by a known-answer
    // self-test, never by a version check or by whether a key merely imports. No
    // construction this build has needs one (`ed25519-pure` needs none, and
    // `is_row_implemented` never consults the predicate for EdDSA at all), so
    // `construction_self_test` has no entries. The lookup and its memo are kept so
    // Port 5b can add `rfc10073-mldsa-ed25519`'s real three-step self-test here
    // without reshaping this module.

    /// The self-test for a construction, if it needs one. Keyed by construction
    /// name, not row name: the result is a property of the construction's code
    /// running against this build's crypto backend.
    fn construction_self_test(_construction: &str) -> Option<fn() -> bool> {
        None
    }

    /// Lazy-once per process (design-v1.md §3): the self-test runs on first use of
    /// a construction, not at start-up, so `plan` on an unsigned or EdDSA-only
    /// manifest pays nothing.
    fn is_construction_implemented(construction: &str) -> bool {
        static CAPABILITY_CACHE: Mutex<BTreeMap<String, bool>> = Mutex::new(BTreeMap::new());
        let mut cache = CAPABILITY_CACHE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(&cached) = cache.get(construction) {
            return cached;
        }
        let result = construction_self_test(construction).is_none_or(|self_test| self_test());
        cache.insert(construction.to_string(), result);
        result
    }

    /// True if `algorithm` is a registered name whose construction this build can
    /// actually run. This is the REAL predicate production code passes as the
    /// `implemented` argument (`verify.rs`'s resolve layers) — never a stand-in;
    /// only tests pass one. `ML-DSA-65-Ed25519` has no construction wired yet
    /// (Port 5b), so this returns `false` for it: reported as "not implemented in
    /// this runtime", never a crash, never a false accept.
    pub fn is_algorithm_implemented(algorithm: &str) -> bool {
        let Some(row) = find_row(REGISTRY, algorithm) else {
            return false;
        };
        if construction_for(row.construction).is_none() {
            return false;
        }
        is_construction_implemented(row.construction)
    }

    /// Whether `row` is usable in this runtime. EdDSA needs no self-test (RFC-0032
    /// §4.5 / design-v1.md §3), so `implemented` is never consulted for it,
    /// whatever it returns (`vectors/verify/implemented-predicate-not-consulted-
    /// for-eddsa.json`).
    pub fn is_row_implemented(row: &SignatureAlgorithmRow<'_>, implemented: &dyn Fn(&str) -> bool) -> bool {
        if row.name == "EdDSA" {
            return true;
        }
        implemented(row.name)
    }

    /// A signature candidate, already decoded to raw bytes (not yet imported as a key).
    #[derive(Debug, Clone, Copy)]
    pub struct Candidate<'a> {
        pub algorithm: &'a str,
        pub public_key: &'a [u8],
        pub signature: &'a [u8],
    }

    /// The pure, algorithm-agnostic dispatch function (RFC-0032 §10 "dispatch
    /// test" / §4.4-§4.6): given a table (the production [`REGISTRY`], or in tests
    /// only, a table with an extra or mutated row), a candidate and the exact
    /// message bytes, find the row by name, enforce its declared byte lengths
    /// before any cryptography, check the row is implemented in this runtime, and
    /// run its construction. An unregistered name, a length mismatch, an
    /// unimplemented row, a missing construction or an unimportable key all verify
    /// to `false` — never `true`, never a panic.
    pub fn verify_candidate(table: &[SignatureAlgorithmRow<'_>], candidate: &Candidate<'_>, message: &[u8], implemented: &dyn Fn(&str) -> bool) -> bool {
        let Some(row) = find_row(table, candidate.algorithm) else {
            return false;
        };
        if candidate.public_key.len() != row.public_key_len {
            return false;
        }
        if candidate.signature.len() != row.signature_len {
            return false;
        }
        if !is_row_implemented(row, implemented) {
            return false;
        }
        let Some(construction) = construction_for(row.construction) else {
            return false;
        };
        let Some(key) = import_row_key(row, candidate.public_key) else {
            return false;
        };
        construction(&key, candidate.signature, message)
    }
}
