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
//! **Constructions.** [`REGISTRY`] claims BOTH rows' data, so Rust's table
//! matches TypeScript's and Java's. `ed25519-pure` is always wired (with the
//! `verify-ed25519` feature). `rfc10073-mldsa-ed25519` — the real
//! ML-DSA-65+Ed25519 hybrid of RFC-0033 §4, "Port 5b" — is wired only with the
//! `verify-mldsa` Cargo feature (default-on for the CLI), which brings in the
//! `fips204` crate; the construction itself lives in `signature_mldsa.rs`.
//!
//! Whether the hybrid row is "implemented in this runtime" is decided by
//! [`is_algorithm_implemented`], and by nothing else:
//!
//! - **with `verify-mldsa`**: by the three-step known-answer self-test of
//!   RFC-0033 §4.5, run lazily once per process and memoised;
//! - **without it**: no construction is wired for the row, so it is reported as
//!   NOT implemented — never a crash, never a false accept — and no self-test is
//!   even attempted (RFC-0032 §4.5, RFC-0033 §3.5: the hybrid is optional for
//!   verifiers). `verify.rs` then answers `unverifiable` for a hybrid top level
//!   and records a hybrid additional signature as `unsupported`.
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
/// through LEGACY — and has a construction only in a build with the `verify-mldsa`
/// feature (see the module doc).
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

    /// The single-imported-key constructions this build can run, by registry
    /// `construction` name. `rfc10073-mldsa-ed25519` is not of this shape — it
    /// needs two keys — and is dispatched through [`raw_construction_for`].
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
    ///
    /// `pub(crate)` so the hybrid construction's Ed25519 half goes through this
    /// same function rather than a second Ed25519 call site.
    pub(crate) fn ed25519_pure(key: &[u8; 32], signature: &[u8], message: &[u8]) -> bool {
        let Ok(verifying_key) = VerifyingKey::from_bytes(key) else {
            return false;
        };
        let Ok(sig_bytes) = <&[u8; 64]>::try_from(signature) else {
            return false;
        };
        verifying_key.verify(message, &Signature::from_bytes(sig_bytes)).is_ok()
    }

    /// A construction that needs more than one imported key (the hybrid: an
    /// ML-DSA-65 key and an Ed25519 key) and so cannot fit the single-key
    /// [`Construction`] shape. It takes the row and the RAW (not yet imported)
    /// candidate bytes and does its own splitting and key import — the same
    /// second, parallel map the TypeScript reference calls `RAW_CONSTRUCTIONS`.
    /// `ed25519-pure`, [`construction_for`] and the LEGACY profile's call site
    /// are untouched by its existence.
    pub type RawConstruction = fn(row: &SignatureAlgorithmRow<'_>, public_key: &[u8], signature: &[u8], message: &[u8]) -> bool;

    /// The raw constructions this build can run, by registry `construction`
    /// name. With the `verify-mldsa` feature: `rfc10073-mldsa-ed25519`. Without
    /// it: none — which is exactly what makes [`is_algorithm_implemented`]
    /// report the hybrid row as not implemented.
    pub fn raw_construction_for(name: &str) -> Option<RawConstruction> {
        match name {
            #[cfg(feature = "verify-mldsa")]
            "rfc10073-mldsa-ed25519" => Some(rfc10073_mldsa_ed25519),
            _ => None,
        }
    }

    /// Production dispatch for the hybrid: always under the row's own fixed
    /// application context (`context_override` is `None`). Only tests ever vary
    /// the context, and they call the construction function directly.
    #[cfg(feature = "verify-mldsa")]
    fn rfc10073_mldsa_ed25519(row: &SignatureAlgorithmRow<'_>, public_key: &[u8], signature: &[u8], message: &[u8]) -> bool {
        crate::signature_mldsa::verify_rfc10073_mldsa_ed25519(row, public_key, signature, message, None)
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
    // self-test, never by a version check or by whether a key merely imports.
    // `ed25519-pure` needs none (and `is_row_implemented` never consults the
    // predicate for EdDSA at all); `rfc10073-mldsa-ed25519` has the three-step
    // self-test of RFC-0033 §4.5.

    /// A lookup from construction name to its self-test, if it needs one.
    type SelfTestFor<'f> = &'f dyn Fn(&str) -> Option<fn() -> bool>;

    /// The memo of self-test results, by construction name.
    type CapabilityCache = Mutex<BTreeMap<String, bool>>;

    /// The self-test for a construction, if it needs one. Keyed by construction
    /// name, not row name: the result is a property of the construction's code
    /// running against this build's crypto backend.
    fn construction_self_test(construction: &str) -> Option<fn() -> bool> {
        match construction {
            #[cfg(feature = "verify-mldsa")]
            "rfc10073-mldsa-ed25519" => Some(crate::signature_mldsa::self_test),
            _ => None,
        }
    }

    /// Lazy-once per cache (design-v1.md §3): the self-test runs on first use of
    /// a construction, not at start-up, so `plan` on an unsigned or EdDSA-only
    /// manifest pays nothing. A construction with no self-test is implemented; one
    /// with a self-test is implemented exactly when that self-test passes.
    fn is_construction_implemented(construction: &str, self_test_for: SelfTestFor<'_>, cache: &CapabilityCache) -> bool {
        let mut cache = cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(&cached) = cache.get(construction) {
            return cached;
        }
        let result = self_test_for(construction).is_none_or(|self_test| self_test());
        cache.insert(construction.to_string(), result);
        result
    }

    /// Whether this build can actually run `row`: a construction is wired for it
    /// AND that construction's self-test (if it has one) passes. The self-test
    /// lookup and the memo are parameters only so the unit tests below can show
    /// that a FAILING self-test makes the row unsupported (RFC-0033 §4.5) —
    /// production passes [`construction_self_test`] and the process-wide cache,
    /// through [`is_algorithm_implemented`], and nothing else calls this.
    fn is_row_runnable(row: &SignatureAlgorithmRow<'_>, self_test_for: SelfTestFor<'_>, cache: &CapabilityCache) -> bool {
        if construction_for(row.construction).is_none() && raw_construction_for(row.construction).is_none() {
            return false;
        }
        is_construction_implemented(row.construction, self_test_for, cache)
    }

    /// True if `algorithm` is a registered name whose construction this build can
    /// actually run. This is the REAL predicate production code passes as the
    /// `implemented` argument (`verify.rs`'s resolve layers) — never a stand-in;
    /// only tests pass one. For `ML-DSA-65-Ed25519`: the self-test result in a
    /// build with the `verify-mldsa` feature; `false` in a build without it,
    /// where no construction is wired — reported as "not implemented in this
    /// runtime", never a crash, never a false accept.
    pub fn is_algorithm_implemented(algorithm: &str) -> bool {
        static CAPABILITY_CACHE: CapabilityCache = Mutex::new(BTreeMap::new());
        find_row(REGISTRY, algorithm).is_some_and(|row| is_row_runnable(row, &construction_self_test, &CAPABILITY_CACHE))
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
        // A construction needing more than one imported key (the hybrid) is
        // looked up first, in its own map. `ed25519-pure` has no entry there.
        if let Some(raw_construction) = raw_construction_for(row.construction) {
            return raw_construction(row, candidate.public_key, candidate.signature, message);
        }
        let Some(construction) = construction_for(row.construction) else {
            return false;
        };
        let Some(key) = import_row_key(row, candidate.public_key) else {
            return false;
        };
        construction(&key, candidate.signature, message)
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::sync::atomic::{AtomicUsize, Ordering};

        fn fresh_cache() -> CapabilityCache {
            Mutex::new(BTreeMap::new())
        }

        fn failing_self_test() -> bool {
            false
        }

        fn passing_self_test() -> bool {
            true
        }

        /// A stand-in self-test lookup: `self_test` for `construction`, none for
        /// anything else.
        fn only(construction: &'static str, self_test: fn() -> bool) -> impl Fn(&str) -> Option<fn() -> bool> {
            move |name| (name == construction).then_some(self_test)
        }

        /// `ed25519-pure` needs no self-test; the hybrid construction has one
        /// exactly when it is compiled in — and then it is consulted, memoised,
        /// and passes.
        #[test]
        fn self_tests_are_wired_for_the_constructions_that_need_one() {
            assert!(construction_self_test("ed25519-pure").is_none());
            assert!(construction_self_test("no-such-construction").is_none());
            assert!(is_construction_implemented("ed25519-pure", &construction_self_test, &fresh_cache()));
            assert_eq!(construction_self_test("rfc10073-mldsa-ed25519").is_some(), cfg!(feature = "verify-mldsa"));
            assert_eq!(raw_construction_for("rfc10073-mldsa-ed25519").is_some(), cfg!(feature = "verify-mldsa"));
            assert_eq!(is_algorithm_implemented("ML-DSA-65-Ed25519"), cfg!(feature = "verify-mldsa"));
            if let Some(self_test) = construction_self_test("rfc10073-mldsa-ed25519") {
                assert!(self_test());
                assert!(is_construction_implemented("rfc10073-mldsa-ed25519", &construction_self_test, &fresh_cache()));
            }
        }

        /// RFC-0033 §4.5, the link the self-test exists for: a construction whose
        /// self-test FAILS makes every row using it unsupported — in every build,
        /// shown on each production row whose construction this build has wired.
        #[test]
        fn a_failing_self_test_makes_the_row_unsupported() {
            let mut wired = 0;
            for row in REGISTRY {
                if construction_for(row.construction).is_none() && raw_construction_for(row.construction).is_none() {
                    continue;
                }
                wired += 1;
                // Sanity: runnable when its construction's self-test passes, or
                // when it has none.
                assert!(is_row_runnable(row, &only(row.construction, passing_self_test), &fresh_cache()), "{}", row.name);
                assert!(is_row_runnable(row, &|_| None, &fresh_cache()), "{}", row.name);
                // The self-test fails: unsupported.
                assert!(!is_row_runnable(row, &only(row.construction, failing_self_test), &fresh_cache()), "{}", row.name);
                assert!(!is_row_runnable(row, &|_| Some(failing_self_test as fn() -> bool), &fresh_cache()), "{}", row.name);
            }
            assert_eq!(wired, if cfg!(feature = "verify-mldsa") { 2 } else { 1 });
        }

        /// The self-test is looked up by CONSTRUCTION name, never by row name: a
        /// failing self-test registered under the row's name is not the row's.
        #[test]
        fn the_self_test_is_keyed_by_construction_name_not_row_name() {
            let row = find_row(REGISTRY, "EdDSA").expect("registered");
            assert_ne!(row.name, row.construction);
            assert!(is_row_runnable(row, &only("EdDSA", failing_self_test), &fresh_cache()));
            assert!(!is_row_runnable(row, &only("ed25519-pure", failing_self_test), &fresh_cache()));
        }

        /// A row with no construction wired in this build is not implemented,
        /// whatever any self-test says — it must not default to "implemented"
        /// because nothing was there to fail.
        #[test]
        fn a_row_without_a_wired_construction_is_not_runnable() {
            let row = SignatureAlgorithmRow { construction: "no-such-construction", ..*find_row(REGISTRY, "EdDSA").expect("registered") };
            assert!(!is_row_runnable(&row, &|_| None, &fresh_cache()));
            assert!(!is_row_runnable(&row, &|_| Some(passing_self_test as fn() -> bool), &fresh_cache()));
            assert!(!is_row_runnable(&row, &construction_self_test, &fresh_cache()));
        }

        /// The self-test runs once per cache and its answer — pass or fail — is
        /// what every later call gets.
        #[test]
        fn the_self_test_result_is_memoised() {
            static RUNS: AtomicUsize = AtomicUsize::new(0);
            fn counted_failure() -> bool {
                RUNS.fetch_add(1, Ordering::SeqCst);
                false
            }
            let cache = fresh_cache();
            let row = find_row(REGISTRY, "EdDSA").expect("registered");
            for _ in 0..3 {
                assert!(!is_row_runnable(row, &only(row.construction, counted_failure), &cache));
            }
            assert_eq!(RUNS.load(Ordering::SeqCst), 1);
            // A cached failure is not re-litigated by a later, passing lookup.
            assert!(!is_row_runnable(row, &only(row.construction, passing_self_test), &cache));
        }
    }
}
