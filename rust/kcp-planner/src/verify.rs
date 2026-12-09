//! Manifest signature verification — a Rust port of `src/verify.ts` (signatures
//! over the exact published manifest bytes). The CLI attaches the result to every
//! plan by default (mirroring `follow.ts`), so `plan`/`--json` byte-parity depends
//! on it.
//!
//! Verification is fail-closed: a signature that is present but wrong is fatal
//! (`invalid`); one we cannot load or cannot check is `unverifiable` and left to
//! policy (`--require-signature`).
//!
//! Split in two, per `.claude/pqc-design/design-v1.md` §1.1:
//!
//! - **resolve layers** — [`verify_manifest_text`] / [`verify_manifest_text_trusted`]
//!   (offline: inline material and local files; a remote location is reported
//!   `unverifiable`, never fail-open) and [`verify_manifest_text_net`] (the same,
//!   plus fetching through the SSRF guard). All I/O lives here. A load failure
//!   becomes a [`Loaded::Error`] value, and the key lookups stay mutually exclusive
//!   (pinned key, else declared key): a declared key is never read when a key is
//!   pinned.
//! - **pure core** — [`verify_resolved`]: profile classification, parsing, key
//!   selection and the cryptographic check. No I/O, no clock; deterministic in
//!   `text` and `material`. This is what the shared `vectors/verify/` corpus pins
//!   (`tests/verify_vectors_conformance.rs`). Both resolve layers end in it, so
//!   there is one verification tail, not two.
//!
//! [`verify_resolved`] dispatches between two profiles by the raw signature text
//! alone ([`classify_profile`]), before either profile's parser runs (design-v1.md
//! §1.2, Decision D1):
//!
//! - **LEGACY** — the long-standing lenient behaviour, frozen and Ed25519 only: a
//!   JSON envelope or a raw base64/hex signature file; keys as PEM SPKI, base64
//!   DER SPKI or a raw 32-byte base64/hex key. Its one cryptographic call goes
//!   through the registry's `ed25519-pure` construction. Since the "grace period"
//!   decision (2026-12-09), a cryptographically `verified` envelope is also checked
//!   against RFC-0032 §3.3's strict rules and a violation is surfaced as an
//!   additive `warnings` entry; `status`/`detail` never change because of it.
//! - **REGISTRY** — RFC-0032 §3-§6 as written: strict envelope parsing,
//!   `additional_signatures`, and the key-selection rules of design-v1.md §1.4
//!   (Decision D3), mapped onto the four statuses per §1.3 (Decision D2).
//!
//! The hybrid row (`ML-DSA-65-Ed25519`, RFC-0033) is verified for real in a build
//! with the `verify-mldsa` feature — default-on for the CLI — through the
//! `rfc10073-mldsa-ed25519` construction (`signature_mldsa.rs`). In a build
//! without it the registry still claims the row's data but no construction is
//! wired, so an envelope whose top-level algorithm is the hybrid is `unverifiable`
//! ("not implemented in this runtime"), a hybrid *additional* signature is
//! recorded as `unsupported` and never dropped, and a pinned hybrid key is
//! `unverifiable` — never a `verified` on the strength of another signature.
//! Nothing in this file knows which build it is: it only asks `implemented`.
//!
//! ## Decided differences from the TypeScript reference
//!
//! Every one is fail-closed or wording only; none can turn a failing signature
//! into `verified`.
//!
//! - **JSON nested deeper than 512.** The envelope reader refuses it (a Rust
//!   stack overflow aborts the process), so an envelope carrying an ignored
//!   member nested that deep is `invalid` here and can verify in the reference.
//! - **A lone surrogate escape** in an envelope string (`"\ud83d"` on its own)
//!   becomes U+FFFD in `keyId`/`detail`, because a Rust `String` cannot hold one.
//!   The status is the same.
//! - **"Invalid key type" vs "Invalid keyData"** in a LEGACY `cannot import public
//!   key` detail. Both are the reference runtime's (OpenSSL's) wording, and both
//!   are `unverifiable`. This port says "Invalid key type" for a structurally
//!   well-formed SubjectPublicKeyInfo of RSA, RSA-PSS, DSA, DH, EC, X25519, X448
//!   or Ed448, which is what the reference says for a valid key of those types.
//!   It does not validate the foreign key itself, so a *corrupt* one (an EC point
//!   off its curve) still reads "Invalid key type" here and "Invalid keyData"
//!   there; and a key type only newer Node versions parse (ML-DSA, ML-KEM,
//!   SLH-DSA) reads "Invalid keyData" here.
//!
//! The cryptography is behind the default `verify-ed25519` feature. The WASM build
//! disables it (no filesystem to read a local `.sig`, and it drops the
//! curve25519/ed25519 dependencies): the offline branches — unsigned / no
//! signature location / unsupported scheme — still resolve, and a locatable
//! signature reports `unverifiable` rather than fail open.

use crate::model::Signing;
use crate::signature_registry::{find_row, REGISTRY};
#[cfg(feature = "verify-ed25519")]
use crate::signature_envelope::{
    base64_decode, classify_profile, grace_period_warnings_for, is_legacy_algorithm_name, lenient_get, parse_envelope_strict, parse_json_lenient,
    EnvelopeProfile, JsonValue,
};
#[cfg(feature = "verify-ed25519")]
use crate::signature_registry::{construction_for, hex_decode, is_algorithm_implemented, is_row_implemented, verify_candidate, Candidate, SignatureAlgorithmRow};

/// One other candidate in a REGISTRY-profile envelope's `additional_signatures`
/// (design-v1.md §1.5). `status` is `"verified"` or `"unsupported"`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdditionalSignatureStatus {
    pub key_id: String,
    pub algorithm: String,
    pub status: String,
}

/// Mirrors the TS `SignatureResult`: `{ status, detail, keyId? }` plus the four
/// optional fields of design-v1.md §1.5.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct SignatureResult {
    pub status: String, // "verified" | "invalid" | "unverifiable" | "unsigned"
    pub detail: String,
    pub key_id: Option<String>,
    /// REGISTRY profile only, on a `verified` result: the registry name of the
    /// candidate that determined it. LEGACY never sets this.
    pub algorithm: Option<String>,
    /// Present alongside `algorithm`: that row's `quantum_safe`.
    pub quantum_safe: Option<bool>,
    /// REGISTRY profile only, when the envelope has other candidates: every entry
    /// the envelope declares, in envelope order — never silently dropped
    /// (RFC-0032 §6.3).
    pub additional: Option<Vec<AdditionalSignatureStatus>>,
    /// RFC-0032 §3.3 grace period, LEGACY profile only: present (and non-empty)
    /// exactly when an ordinary single-signature EdDSA envelope that verified
    /// cryptographically also violates a strict-parsing rule. Never changes
    /// `status`/`detail`.
    pub warnings: Option<Vec<String>>,
}

impl SignatureResult {
    fn new(status: &str, detail: impl Into<String>, key_id: Option<String>) -> SignatureResult {
        SignatureResult { status: status.into(), detail: detail.into(), key_id, ..SignatureResult::default() }
    }
}

/// The checks every resolve layer makes before any I/O: an absent signing block,
/// a signing block with no signature location, and the `signing.scheme` gate.
/// `Err` is the final result (boxed only to keep the `Result` small); `Ok` is the
/// signing block and its signature location.
fn precheck(signing: Option<&Signing>) -> Result<(&Signing, &str), Box<SignatureResult>> {
    let Some(s) = signing else {
        return Err(Box::new(SignatureResult::new("unsigned", "manifest declares no signature", None)));
    };
    // A signing block without a locatable signature is a declaration we cannot
    // act on, not an unsigned manifest — report it loudly (fail-closed).
    let Some(signature) = &s.signature else {
        return Err(Box::new(SignatureResult::new(
            "unverifiable",
            "manifest declares a signing block but no signature location — treating as unverified",
            s.key_id.clone(),
        )));
    };
    // design-v1.md §1.4: the scheme is a hint, never used for dispatch. The gate
    // accepts the legacy spellings or an exact registered name, so a manifest
    // naming the hybrid row is not refused here before REGISTRY ever sees it.
    if let Some(scheme) = &s.scheme {
        let legacy = scheme.eq_ignore_ascii_case("ed25519") || scheme.eq_ignore_ascii_case("eddsa");
        if !legacy && find_row(REGISTRY, scheme).is_none() {
            return Err(Box::new(SignatureResult::new("unverifiable", format!("unsupported signing scheme '{}'", scheme), s.key_id.clone())));
        }
    }
    Ok((s, signature))
}

/// Verify manifest `text` against its signing block. `source` (the path the
/// manifest was loaded from) anchors relative signature/key locations.
pub fn verify_manifest_text(text: &str, signing: Option<&Signing>, source: Option<&str>) -> SignatureResult {
    verify_manifest_text_trusted(text, signing, source, None)
}

/// Same as [`verify_manifest_text`], but honors an optional pinned `trusted_key`
/// (a local path or inline material — this is the offline resolve layer, so a URL
/// trusted key is reported `unverifiable`, never fail-open, same as any other
/// remote location here). When given, the pinned key is the only identity anchor:
/// it overrides the manifest's declared key and the signature envelope's embedded
/// key, and the declared key is not even read. A signature that does not verify
/// under the pinned key comes back `invalid`, never `verified` — callers must
/// never report "verified" without actually having checked against the key they
/// were asked to trust.
pub fn verify_manifest_text_trusted(text: &str, signing: Option<&Signing>, source: Option<&str>, trusted_key: Option<&str>) -> SignatureResult {
    let (s, signature) = match precheck(signing) {
        Ok(v) => v,
        Err(result) => return *result,
    };
    verify_signature_material(text, s, signature, source, trusted_key)
}

/// The offline resolve layer: load the signature and at most one key, then hand
/// everything to the pure core. Only compiled with the `verify-ed25519` feature
/// (the CLI); the WASM stub is below.
#[cfg(feature = "verify-ed25519")]
fn verify_signature_material(text: &str, s: &Signing, signature: &str, source: Option<&str>, trusted_key: Option<&str>) -> SignatureResult {
    let mut material = ResolvedMaterial {
        raw_signature: load_material(signature, source).into(),
        declared_key: None,
        pinned_key: None,
        manifest_key_id: s.key_id.clone(),
        scheme_hint: s.scheme.clone(),
    };
    // Mutually exclusive: a pinned key means the declared key is never read. Both
    // are skipped when the signature itself failed to load — the core returns
    // `unverifiable` immediately, so reading a key that can never be used would be
    // needless I/O against manifest-controlled locations.
    if matches!(material.raw_signature, Loaded::Text(_)) {
        if let Some(tk) = trusted_key {
            material.pinned_key = Some(load_material(tk, None).into());
        } else if let Some(pk) = &s.public_key {
            material.declared_key = Some(load_material(pk, source).into());
        }
    }
    // Production always passes the REAL capability predicate, never a stand-in.
    verify_resolved(text, &material, &is_algorithm_implemented)
}

/// No-crypto build (WASM): the manifest declares a signature but this build has no
/// verifier and no filesystem to fetch a local one — report `unverifiable`, never
/// fail open.
#[cfg(not(feature = "verify-ed25519"))]
fn verify_signature_material(_text: &str, s: &Signing, _signature: &str, _source: Option<&str>, _trusted_key: Option<&str>) -> SignatureResult {
    SignatureResult::new("unverifiable", "signature present but this build has no ed25519 verifier (offline)", s.key_id.clone())
}

// ── pure core ────────────────────────────────────────────────────────────────

/// A location's text, or why it could not be loaded — an I/O failure carried as
/// data, so the pure core decides fallback/fail-closed behaviour itself (the TS
/// `string | LoadError`).
#[cfg(feature = "verify-ed25519")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Loaded {
    Text(String),
    Error(String),
}

#[cfg(feature = "verify-ed25519")]
impl From<Result<String, String>> for Loaded {
    fn from(r: Result<String, String>) -> Loaded {
        match r {
            Ok(text) => Loaded::Text(text),
            Err(error) => Loaded::Error(error),
        }
    }
}

/// Everything [`verify_resolved`] needs, already resolved (or already failed to
/// resolve) by a resolve layer. Shape per design-v1.md §1.1; this is the
/// `material` object of a `vectors/verify/` vector.
#[cfg(feature = "verify-ed25519")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedMaterial {
    /// The signature file's raw text (JSON envelope or raw base64/hex), or why it
    /// could not be loaded.
    pub raw_signature: Loaded,
    /// `signing.public_key`, resolved — `None` when no declared key was consulted
    /// (including whenever a key is pinned).
    pub declared_key: Option<Loaded>,
    /// The pinned key (`--trust-key`), resolved — `None` when none was given.
    pub pinned_key: Option<Loaded>,
    /// `signing.key_id`, before any override from the envelope's own `key_id`.
    pub manifest_key_id: Option<String>,
    /// `signing.scheme`, as a hint only — never used for dispatch.
    pub scheme_hint: Option<String>,
}

/// The pure verification core: profile classification, parsing, key selection and
/// the cryptographic check, given already-resolved material. No file I/O, no
/// network, no clock — deterministic in `text` and `material`.
///
/// `implemented` says whether an algorithm name is implemented in this runtime.
/// Production code passes [`is_algorithm_implemented`]; only tests pass a
/// stand-in. EdDSA never consults it.
#[cfg(feature = "verify-ed25519")]
pub fn verify_resolved(text: &str, material: &ResolvedMaterial, implemented: &dyn Fn(&str) -> bool) -> SignatureResult {
    let raw_sig = match &material.raw_signature {
        Loaded::Error(e) => return SignatureResult::new("unverifiable", format!("cannot load signature: {}", e), None),
        Loaded::Text(t) => t,
    };
    match classify_profile(raw_sig) {
        EnvelopeProfile::Registry => verify_registry_profile(text, raw_sig, material, implemented),
        EnvelopeProfile::Legacy => verify_legacy_profile(text, raw_sig, material, implemented),
    }
}

/// The two messages a signature may be over: the exact text, then the text with
/// its trailing newlines normalized to exactly one (`text.replace(/\n*$/, "\n")`),
/// which survives editor/git end-of-file differences without weakening the check.
#[cfg(feature = "verify-ed25519")]
fn candidate_messages(text: &str) -> [String; 2] {
    [text.to_string(), format!("{}\n", text.trim_end_matches('\n'))]
}

/// LEGACY profile (design-v1.md §1.2): the pre-registry behaviour, frozen. Every
/// input keeps the status and `detail` the TypeScript reference gives it.
#[cfg(feature = "verify-ed25519")]
fn verify_legacy_profile(text: &str, raw_sig: &str, material: &ResolvedMaterial, implemented: &dyn Fn(&str) -> bool) -> SignatureResult {
    // Locate the signature (and possibly an embedded key + key id). The envelope
    // is read the way the reference's `JSON.parse` + `String(...)` reads it:
    // repeated members resolve to the last occurrence, and a non-string member is
    // coerced to its JavaScript string form.
    let mut key_id = material.manifest_key_id.clone();
    let mut embedded_key: Option<String> = None;
    let signature_material: String = match parse_json_lenient(raw_sig) {
        Some(JsonValue::Object(envelope)) => {
            let sig_field = match lenient_get(&envelope, "signature") {
                None | Some(JsonValue::Null) => String::new(),
                Some(v) => js_string(v),
            };
            embedded_key = lenient_get(&envelope, "public_key").map(js_string);
            if let Some(kid) = lenient_get(&envelope, "key_id") {
                key_id = Some(js_string(kid));
            }
            if let Some(alg) = lenient_get(&envelope, "algorithm").map(js_string) {
                if !alg.is_empty() && !is_legacy_algorithm_name(&alg) {
                    return SignatureResult::new("unverifiable", format!("unsupported signature algorithm '{}'", alg), key_id);
                }
            }
            sig_field
        }
        // Not JSON at all (or the JSON literal `null`): a raw base64/hex signature file.
        None | Some(JsonValue::Null) => raw_sig.to_string(),
        // Any other JSON value has no `signature` member to read.
        Some(_) => String::new(),
    };
    let sig_bytes = match decode_bytes(&signature_material) {
        Some(b) if b.len() == 64 => b,
        _ => return SignatureResult::new("invalid", "signature is not 64 ed25519 signature bytes", key_id),
    };

    // Locate the public key. A pinned key always wins (the manifest's own claims
    // about its key must not be able to override it); otherwise the manifest's
    // declared key; the key embedded in the signature envelope is the last resort
    // (self-attesting — fine for integrity, weak for identity).
    let embedded_key = embedded_key.filter(|k| !k.is_empty());
    let (key_material, via): (&str, &str) = match (&material.pinned_key, &material.declared_key) {
        (Some(Loaded::Error(e)), _) => return SignatureResult::new("unverifiable", format!("cannot load public key: {}", e), key_id),
        (Some(Loaded::Text(pinned)), _) => (pinned, "pinned key"),
        // Declared key unreachable: fall back to the envelope's own key. Still
        // reported as "(declared key)" — the reference's exact, slightly
        // misleading text, pinned by vectors/verify/declared-key-load-error-
        // falls-back-to-embedded-key.json so no port "fixes" it on its own.
        (None, Some(Loaded::Error(e))) => match &embedded_key {
            Some(embedded) => (embedded, "declared key"),
            None => return SignatureResult::new("unverifiable", format!("cannot load public key: {}", e), key_id),
        },
        (None, Some(Loaded::Text(declared))) => (declared, "declared key"),
        (None, None) => match &embedded_key {
            Some(embedded) => (embedded, "envelope key"),
            None => return SignatureResult::new("unverifiable", "no public key available", key_id),
        },
    };

    let key = match import_public_key(key_material) {
        Ok(k) => k,
        Err(e) => return SignatureResult::new("unverifiable", format!("cannot import public key: {}", e), key_id),
    };

    // The registry's EdDSA row and `ed25519-pure` construction: the single
    // Ed25519 call site. `is_row_implemented` never consults `implemented` for
    // EdDSA, so this is unconditional in practice.
    let eddsa_row = find_row(REGISTRY, "EdDSA").expect("the EdDSA row is always registered");
    if let (true, Some(construction)) = (is_row_implemented(eddsa_row, implemented), construction_for(eddsa_row.construction)) {
        for candidate in candidate_messages(text) {
            if construction(&key, &sig_bytes, candidate.as_bytes()) {
                // Grace period: the signature verifies, so status/detail are
                // exactly what they always were — but the envelope is also held
                // against RFC-0032 §3.3's strict rules, and a violation is
                // surfaced as a warning rather than left unreported.
                let mut result = SignatureResult::new("verified", format!("ed25519 signature verified ({})", via), key_id);
                result.warnings = grace_period_warnings_for(raw_sig);
                return result;
            }
        }
    }
    SignatureResult::new("invalid", "ed25519 signature does not match manifest bytes", key_id)
}

// ── REGISTRY profile (design-v1.md §1.2-§1.4, §1.6) ──────────────────────────

#[cfg(feature = "verify-ed25519")]
fn has_spki_prefix(bytes: &[u8], prefix_hex: &str) -> bool {
    hex_decode(prefix_hex).is_some_and(|prefix| bytes.starts_with(&prefix))
}

/// Classify key bytes against the registry by exact encoding (design-v1.md §1.4
/// Decision D3, rule 1): a raw 32-byte key is an `EdDSA` key, as the lenient
/// decoder already treats it; any other length must match some row's exact
/// `spki_prefix_hex` + `public_key_len`. Used only for the pinned key
/// (`--trust-key`) — consumer configuration, not attacker input, so it alone gets
/// the raw-key carve-out.
#[cfg(feature = "verify-ed25519")]
fn classify_key_row(bytes: &[u8]) -> Option<&'static SignatureAlgorithmRow<'static>> {
    if bytes.len() == 32 {
        return find_row(REGISTRY, "EdDSA");
    }
    REGISTRY.iter().find(|row| bytes.len() == row.public_key_len && has_spki_prefix(bytes, row.spki_prefix_hex))
}

/// REGISTRY profile (design-v1.md §1.2): RFC-0032 §3-§6 as written. Strict
/// envelope parsing, every candidate (`additional_signatures` included) verified
/// through [`verify_candidate`], and the key-selection rules of Decision D3.
/// Outcomes are mapped onto the four statuses per Decision D2 (§1.3).
#[cfg(feature = "verify-ed25519")]
fn verify_registry_profile(text: &str, raw_sig: &str, material: &ResolvedMaterial, implemented: &dyn Fn(&str) -> bool) -> SignatureResult {
    // `raw_sig` is already a `&str`, so RFC-0032 §3.3 rule 2's "not valid UTF-8"
    // cannot fire through this path (the resolve layers read text, and a file that
    // is not UTF-8 fails to load, which is `unverifiable`). The rule is exercised
    // on raw bytes by tests/signature_envelope_conformance.rs.
    let envelope = match parse_envelope_strict(raw_sig.as_bytes()) {
        Ok(e) => e,
        Err(reason) => {
            return SignatureResult::new("invalid", format!("malformed signature envelope: {}", reason), material.manifest_key_id.clone());
        }
    };
    let key_id = Some(envelope.key_id.clone());

    // D2: the top-level candidate is never skipped (RFC-0032 §5.1) — an
    // unregistered or unimplemented top-level algorithm ends verification here,
    // unlike the same situation for an *additional* candidate (below).
    let Some(top_row) = find_row(REGISTRY, &envelope.algorithm) else {
        return SignatureResult::new("unverifiable", format!("unsupported signature algorithm '{}'", envelope.algorithm), key_id);
    };
    if !is_row_implemented(top_row, implemented) {
        return SignatureResult::new(
            "unverifiable",
            format!("signature algorithm '{}' is not implemented in this runtime", envelope.algorithm),
            key_id,
        );
    }

    // A pinned key that cannot be loaded is fail-closed with no fallback, exactly
    // as LEGACY (vectors/verify/pinned-key-load-error-never-falls-back.json).
    if let Some(Loaded::Error(e)) = &material.pinned_key {
        return SignatureResult::new("unverifiable", format!("cannot load public key: {}", e), key_id);
    }

    // D3 rule 4: without a pinned key, a *declared* key (signing.public_key)
    // applies to the top-level candidate only, and only when it decodes to the
    // top-level algorithm's exact registered encoding; otherwise (absent, a load
    // error, or an encoding the row does not recognise) the envelope's own key is
    // used. Never consulted when a key is pinned.
    let mut top_public_key = base64_decode(&envelope.public_key);
    let mut top_via = "envelope key";
    if let (None, Some(Loaded::Text(declared))) = (&material.pinned_key, &material.declared_key) {
        if let Some(declared_bytes) = decode_bytes(declared) {
            if declared_bytes.len() == top_row.public_key_len && has_spki_prefix(&declared_bytes, top_row.spki_prefix_hex) {
                top_public_key = declared_bytes;
                top_via = "declared key";
            }
        }
    }

    // RFC-0032 §3.4 / Q4: the whole envelope is evaluated against one message at
    // a time. The trailing-newline tolerance is a property of how kcp-agent
    // obtains the signed bytes, not of an algorithm, so REGISTRY keeps it.
    let messages = candidate_messages(text);
    let verifies = |row: &SignatureAlgorithmRow<'_>, public_key: &[u8], signature: &[u8]| {
        let candidate = Candidate { algorithm: row.name, public_key, signature };
        messages.iter().any(|m| verify_candidate(REGISTRY, &candidate, m.as_bytes(), implemented))
    };
    let encoding_mismatch = |row: &SignatureAlgorithmRow<'_>| format!("{} key or signature does not have the registered encoding", row.name);
    let crypto_mismatch = |row: &SignatureAlgorithmRow<'_>| format!("{} signature does not match manifest bytes", row.name);

    // The top-level candidate: never skipped, already confirmed registered and
    // implemented above.
    let top_sig = base64_decode(&envelope.signature);
    if top_public_key.len() != top_row.public_key_len || top_sig.len() != top_row.signature_len {
        return SignatureResult::new("invalid", encoding_mismatch(top_row), key_id);
    }
    if !verifies(top_row, &top_public_key, &top_sig) {
        return SignatureResult::new("invalid", crypto_mismatch(top_row), key_id);
    }

    // Additional candidates (RFC-0032 §6): each independently verified. One whose
    // algorithm this runtime does not implement is recorded as unsupported and
    // surfaced below — never dropped (§6.3) — but any implemented candidate that
    // fails, on encoding or cryptographically, is fatal for the whole envelope,
    // exactly like the top level.
    let mut additional_field = Vec::with_capacity(envelope.additional_signatures.len());
    for a in &envelope.additional_signatures {
        let mut status = "unsupported";
        if let Some(row) = find_row(REGISTRY, &a.algorithm).filter(|row| is_row_implemented(row, implemented)) {
            let pk = base64_decode(&a.public_key);
            let sig = base64_decode(&a.signature);
            if pk.len() != row.public_key_len || sig.len() != row.signature_len {
                return SignatureResult::new("invalid", encoding_mismatch(row), key_id);
            }
            if !verifies(row, &pk, &sig) {
                return SignatureResult::new("invalid", crypto_mismatch(row), key_id);
            }
            status = "verified";
        }
        additional_field.push(AdditionalSignatureStatus { key_id: a.key_id.clone(), algorithm: a.algorithm.clone(), status: status.to_string() });
    }
    let additional_field = (!additional_field.is_empty()).then_some(additional_field);

    // D3 rules 1-3: a pinned key never changes which key verifies a candidate's
    // own signature (every check above used each candidate's own envelope key) —
    // it only decides *standing*, i.e. whether the result is reported as
    // verified "(pinned key)" at all.
    if let Some(Loaded::Text(pinned)) = &material.pinned_key {
        let pinned = decode_bytes(pinned).and_then(|bytes| classify_key_row(&bytes).map(|row| (bytes, row)));
        let Some((pinned_bytes, pinned_row)) = pinned else {
            return SignatureResult::new("unverifiable", "cannot import public key: unrecognized public key encoding", key_id);
        };
        // Envelope order: the top level, then `additional_signatures` in order.
        let candidates = std::iter::once((&envelope.key_id, &envelope.algorithm, &envelope.public_key))
            .chain(envelope.additional_signatures.iter().map(|a| (&a.key_id, &a.algorithm, &a.public_key)));
        let determining = candidates
            .filter(|(_, algorithm, _)| algorithm.as_str() == pinned_row.name)
            .find(|(_, _, public_key)| base64_decode(public_key) == pinned_bytes);
        // The downgrade case (RFC-0033 T13): no candidate in the pinned key's
        // algorithm carries the pinned key — e.g. a pinned hybrid key and an
        // envelope replaced by an EdDSA-only one.
        let Some((determining_key_id, _, _)) = determining else {
            return SignatureResult::new("invalid", format!("pinned {} key does not match any signature in the envelope", pinned_row.name), key_id);
        };
        if !is_row_implemented(pinned_row, implemented) {
            return SignatureResult::new(
                "unverifiable",
                format!("pinned key requires '{}', which is not implemented in this runtime", pinned_row.name),
                key_id,
            );
        }
        // design-v1.md §1.4 rule 5: the determining candidate — the first with
        // standing — decides both `algorithm` and `keyId`. Every implemented
        // candidate already verified above, so it is verified by construction.
        return SignatureResult {
            status: "verified".into(),
            detail: format!("{} signature verified (pinned key)", pinned_row.name),
            key_id: Some(determining_key_id.clone()),
            algorithm: Some(pinned_row.name.to_string()),
            quantum_safe: Some(pinned_row.quantum_safe),
            additional: additional_field,
            warnings: None,
        };
    }

    // D3 rule 5 (no pinned key): there is no "standing" without a pin, so the
    // determining candidate is always the top level.
    SignatureResult {
        status: "verified".into(),
        detail: format!("{} signature verified ({})", top_row.name, top_via),
        key_id,
        algorithm: Some(top_row.name.to_string()),
        quantum_safe: Some(top_row.quantum_safe),
        additional: additional_field,
        warnings: None,
    }
}

// ── helpers (ported from src/verify.ts) ──────────────────────────────────────

/// JavaScript's `String(value)` for a JSON value — how the reference coerces a
/// non-string envelope member (`String(envelope["key_id"])`).
#[cfg(feature = "verify-ed25519")]
fn js_string(v: &JsonValue) -> String {
    match v {
        JsonValue::String(s) => s.clone(),
        JsonValue::Null => "null".to_string(),
        JsonValue::Bool(b) => b.to_string(),
        JsonValue::Number(n) => js_number(*n),
        JsonValue::Object(_) => "[object Object]".to_string(),
        // `Array.prototype.toString`: elements joined by ",", null as "".
        JsonValue::Array(items) => {
            items.iter().map(|item| if matches!(item, JsonValue::Null) { String::new() } else { js_string(item) }).collect::<Vec<_>>().join(",")
        }
    }
}

/// JavaScript's `Number.prototype.toString()` for the values a JSON number can
/// hold (never NaN).
#[cfg(feature = "verify-ed25519")]
fn js_number(n: f64) -> String {
    if n == 0.0 {
        return "0".to_string();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    if (1e-6..1e21).contains(&n.abs()) {
        return format!("{}", n);
    }
    // Exponent form: Rust writes `1e21` / `1e-7`, JavaScript `1e+21` / `1e-7`.
    let s = format!("{:e}", n);
    match s.split_once('e') {
        Some((mantissa, exponent)) if !exponent.starts_with('-') => format!("{}e+{}", mantissa, exponent),
        _ => s,
    }
}

/// Resolve inline-or-local material to a string. Inline material and local file
/// paths are read offline; an HTTPS location is refused (deferred to #50).
#[cfg(feature = "verify-ed25519")]
fn load_material(value: &str, source: Option<&str>) -> Result<String, String> {
    if looks_url(value) {
        return Err("remote fetch not available in this build (see #50)".to_string());
    }
    if looks_inline(value) {
        return Ok(value.to_string());
    }
    let path = resolve_location(source, value);
    std::fs::read_to_string(&path).map_err(|e| format!("{}: {}", path, e))
}

#[cfg(feature = "verify-ed25519")]
fn looks_url(value: &str) -> bool {
    let v = value.trim_start();
    v.starts_with("https://") || v.starts_with("http://")
}

/// Resolve a possibly-relative local location against the manifest's source dir
/// (mirrors TS `resolveLocation` for the non-URL case: `join(dirname(base), loc)`).
#[cfg(feature = "verify-ed25519")]
fn resolve_location(base: Option<&str>, loc: &str) -> String {
    if std::path::Path::new(loc).is_absolute() {
        return loc.to_string();
    }
    match base {
        Some(b) => {
            let dir = std::path::Path::new(b).parent();
            match dir {
                Some(d) if !d.as_os_str().is_empty() => d.join(loc).to_string_lossy().to_string(),
                _ => loc.to_string(),
            }
        }
        None => loc.to_string(),
    }
}

/// Is this inline key/signature material rather than a URL/path? Mirrors TS
/// `looksInline`: PEM markers, or raw material of a telltale size — the legacy
/// 32-byte raw (non-SPKI) ed25519 key carve-out, plus every registered row's
/// `public_key_len`/`signature_len` (design-v1.md §1.4), read from the table so a
/// row's sizes (the hybrid's 2005/3373) never need a hand-edit here.
#[cfg(feature = "verify-ed25519")]
fn looks_inline(value: &str) -> bool {
    if looks_url(value) {
        return false;
    }
    if value.contains("-----BEGIN") {
        return true;
    }
    match decode_bytes(value) {
        Some(b) => b.len() == 32 || REGISTRY.iter().any(|row| b.len() == row.public_key_len || b.len() == row.signature_len),
        None => false,
    }
}

/// JavaScript's `\s` (and `String.prototype.trim`) whitespace set — wider than
/// ASCII, and unlike Rust's `char::is_whitespace` it includes U+FEFF and excludes
/// U+0085.
#[cfg(feature = "verify-ed25519")]
fn is_js_whitespace(c: char) -> bool {
    matches!(c, '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

/// Decode PEM/hex/base64 material to bytes — a port of TS `decodeBytes`. `None`
/// when the text is none of the three.
#[cfg(feature = "verify-ed25519")]
fn decode_bytes(material: &str) -> Option<Vec<u8>> {
    let s = material.trim_matches(is_js_whitespace);
    if let Some(body) = pem_body(s) {
        return Some(base64_decode(&strip_ws(body)));
    }
    if s.is_empty() {
        return None;
    }
    let stripped = strip_ws(s);
    // `stripped` is `s` minus whitespace, so "`s` is only hex digits and
    // whitespace" is "`stripped` is only hex digits".
    if stripped.bytes().all(|b| b.is_ascii_hexdigit()) && stripped.len().is_multiple_of(2) && stripped.len() >= 64 {
        return hex_decode(&stripped);
    }
    if stripped.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=') {
        return Some(base64_decode(&stripped));
    }
    None
}

/// The body of the first PEM block: the capture group of the reference's
/// `/-----BEGIN [^-]+-----([\s\S]*?)-----END [^-]+-----/`.
#[cfg(feature = "verify-ed25519")]
fn pem_body(s: &str) -> Option<&str> {
    const BEGIN: &str = "-----BEGIN ";
    const END: &str = "-----END ";
    // `[^-]+-----` anchored at `at`: the index just past the closing dashes.
    fn label_end(s: &str, at: usize) -> Option<usize> {
        let rest = &s[at..];
        let n = rest.find('-')?;
        (n > 0 && rest[n..].starts_with("-----")).then_some(at + n + 5)
    }
    let mut from = 0;
    while let Some(rel) = s[from..].find(BEGIN) {
        let begin = from + rel;
        if let Some(body_start) = label_end(s, begin + BEGIN.len()) {
            let mut end_from = body_start;
            while let Some(end_rel) = s[end_from..].find(END) {
                let end = end_from + end_rel;
                if label_end(s, end + END.len()).is_some() {
                    return Some(&s[body_start..end]);
                }
                end_from = end + 1;
            }
        }
        from = begin + 1;
    }
    None
}

#[cfg(feature = "verify-ed25519")]
fn strip_ws(s: &str) -> String {
    s.chars().filter(|c| !is_js_whitespace(*c)).collect()
}

/// The SubjectPublicKeyInfo prefix (RFC 8410) wrapping a raw 32-byte Ed25519 key.
#[cfg(feature = "verify-ed25519")]
const ED25519_SPKI_PREFIX: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];

/// Import an Ed25519 public key for the LEGACY profile, as the reference does: 32
/// bytes are a raw key; anything else must be an Ed25519 SubjectPublicKeyInfo.
/// Returns the 32 raw key bytes. Whether those bytes are a usable curve point is
/// decided at verification time (a key that is not one verifies nothing, i.e.
/// `invalid`), again as in the reference, which imports any 32 bytes.
///
/// The two error texts are the reference runtime's own (they end up in `detail`,
/// which is contract): "Invalid key type" for a well-formed SubjectPublicKeyInfo
/// of another key type (RSA, EC, X25519, …), "Invalid keyData" for anything else
/// (vectors/verify/cannot-import-public-key-is-unverifiable.json).
#[cfg(feature = "verify-ed25519")]
fn import_public_key(material: &str) -> Result<[u8; 32], String> {
    let bytes = decode_bytes(material).ok_or_else(|| "unrecognized public key encoding".to_string())?;
    let raw = if bytes.len() == 32 { Some(bytes.as_slice()) } else { bytes.strip_prefix(&ED25519_SPKI_PREFIX).and_then(|rest| rest.get(..32)) };
    raw.and_then(|raw| raw.try_into().ok())
        .ok_or_else(|| if is_foreign_spki(&bytes) { "Invalid key type" } else { "Invalid keyData" }.to_string())
}

/// The key types the reference runtime can parse from a SubjectPublicKeyInfo on
/// every supported Node version, other than Ed25519: the DER content bytes of the
/// algorithm OID, and the exact key length where the type fixes one.
#[cfg(feature = "verify-ed25519")]
const FOREIGN_SPKI_KEY_TYPES: [(&[u8], Option<usize>); 8] = [
    (&[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01], None), // rsaEncryption
    (&[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0a], None), // RSASSA-PSS
    (&[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x03, 0x01], None), // dhKeyAgreement
    (&[0x2a, 0x86, 0x48, 0xce, 0x38, 0x04, 0x01], None),             // DSA
    (&[0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01], None),             // id-ecPublicKey
    (&[0x2b, 0x65, 0x6e], Some(32)),                                 // X25519
    (&[0x2b, 0x65, 0x6f], Some(56)),                                 // X448
    (&[0x2b, 0x65, 0x71], Some(57)),                                 // Ed448
];

/// One DER element at the start of `bytes`: `(tag, content, rest)`. Definite
/// lengths only, at most four length bytes; `None` when the element is cut short.
#[cfg(feature = "verify-ed25519")]
fn der_element(bytes: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = bytes.split_first()?;
    let (&first, rest) = rest.split_first()?;
    let (len, rest) = if first < 0x80 {
        (usize::from(first), rest)
    } else {
        let n = usize::from(first & 0x7f);
        if n == 0 || n > 4 || rest.len() < n {
            return None;
        }
        (rest[..n].iter().fold(0usize, |acc, b| (acc << 8) | usize::from(*b)), &rest[n..])
    };
    (rest.len() >= len).then(|| (tag, &rest[..len], &rest[len..]))
}

/// Is this a well-formed SubjectPublicKeyInfo of a key type other than Ed25519?
/// Structural only — `SEQUENCE { SEQUENCE { OID, … }, BIT STRING }` naming one of
/// [`FOREIGN_SPKI_KEY_TYPES`] — and, like the reference runtime, indifferent to
/// bytes after the outer SEQUENCE. It only picks between two `unverifiable`
/// wordings; no such key is ever used.
#[cfg(feature = "verify-ed25519")]
fn is_foreign_spki(bytes: &[u8]) -> bool {
    const SEQUENCE: u8 = 0x30;
    const OID: u8 = 0x06;
    const BIT_STRING: u8 = 0x03;
    let Some((SEQUENCE, spki, _trailing)) = der_element(bytes) else { return false };
    let Some((SEQUENCE, algorithm, after_algorithm)) = der_element(spki) else { return false };
    let Some((OID, oid, _parameters)) = der_element(algorithm) else { return false };
    let Some((BIT_STRING, [0, key @ ..], [])) = der_element(after_algorithm) else { return false };
    FOREIGN_SPKI_KEY_TYPES.iter().any(|(known, key_len)| *known == oid && key_len.is_none_or(|n| n == key.len()))
}

// ── network resolve layer ────────────────────────────────────────────────────
// The full path (a port of the complete `verifyManifestText`): fetch a remote
// signature/key through the SSRF guard, and honor a pinned `trusted_key`. It
// differs from the offline layer only in how text is loaded; every decision is
// `verify_resolved`'s.

/// Options for network verification (a port of TS `VerifyOptions`).
#[cfg(feature = "network")]
#[derive(Debug, Clone, Default)]
pub struct VerifyOptions {
    /// Pinned key material (path/URL/inline) — overrides any manifest/envelope key.
    pub trusted_key: Option<String>,
    pub guard: crate::fetch::FetchGuard,
}

/// Verify a manifest, fetching a remote signature/key through the guard. Mirrors
/// the offline `verify_manifest_text` but completes the deferred remote path.
#[cfg(feature = "network")]
pub async fn verify_manifest_text_net(text: &str, signing: Option<&Signing>, source: Option<&str>, opts: &VerifyOptions) -> SignatureResult {
    let (s, signature) = match precheck(signing) {
        Ok(v) => v,
        Err(result) => return *result,
    };
    let mut material = ResolvedMaterial {
        raw_signature: load_material_net(signature, source, &opts.guard).await.into(),
        declared_key: None,
        pinned_key: None,
        manifest_key_id: s.key_id.clone(),
        scheme_hint: s.scheme.clone(),
    };
    // Mutually exclusive, and skipped when the signature failed to load — see the
    // offline layer.
    if matches!(material.raw_signature, Loaded::Text(_)) {
        if let Some(tk) = &opts.trusted_key {
            material.pinned_key = Some(load_material_net(tk, None, &opts.guard).await.into());
        } else if let Some(pk) = &s.public_key {
            material.declared_key = Some(load_material_net(pk, source, &opts.guard).await.into());
        }
    }
    verify_resolved(text, &material, &is_algorithm_implemented)
}

/// Resolve inline / local / remote material to a string. Inline is returned as-is;
/// a relative location is resolved against `source` (URL join or path join); a URL
/// is fetched through the guard.
#[cfg(feature = "network")]
async fn load_material_net(value: &str, source: Option<&str>, guard: &crate::fetch::FetchGuard) -> Result<String, String> {
    if looks_inline(value) {
        return Ok(value.to_string());
    }
    let loc = resolve_location_net(source, value);
    if crate::client::is_url(&loc) {
        return crate::fetch::guarded_fetch_text(&loc, guard).await;
    }
    std::fs::read_to_string(&loc).map_err(|e| format!("{}: {}", loc, e))
}

/// Resolve a location against a base that may itself be a URL (mirrors TS
/// `resolveLocation`): URL base → URL join; path base → dir join.
#[cfg(feature = "network")]
fn resolve_location_net(base: Option<&str>, loc: &str) -> String {
    if crate::client::is_url(loc) {
        return loc.to_string();
    }
    if let Some(b) = base {
        if crate::client::is_url(b) {
            if let Ok(u) = reqwest::Url::parse(b).and_then(|bu| bu.join(loc)) {
                return u.to_string();
            }
        }
    }
    resolve_location(base, loc)
}
