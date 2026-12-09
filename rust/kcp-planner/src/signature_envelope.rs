//! Strict signature envelope parsing — a Rust port of `src/signature-envelope.ts`
//! ("Port 5a" of `.claude/pqc-design/design-v1.md` §1.2, §1.6, mirroring
//! TypeScript's Ports 2 and 2b and Java's Port 4a). This is the REGISTRY profile's
//! own parser: RFC-0032 §3.3 (strict parsing of the top-level envelope) and §6.2
//! (shape rules for `additional_signatures`). It is a pure function of raw bytes
//! to a well-typed envelope or a precise reason the bytes are malformed — no I/O,
//! no cryptography, no registry lookups beyond what [`classify_profile`] needs to
//! decide routing.
//!
//! Why a hand-written JSON reader instead of `serde_json`: RFC-0032 §3.3 rule 5
//! requires rejecting a JSON object that repeats a member name, and a
//! `serde_json::Value` has already merged duplicates (last occurrence wins) by the
//! time it can be inspected. This reader keeps every member occurrence in an
//! ordered list, so duplicate detection is a simple scan. It is a port of the
//! reference's `parseJsonDocument`, working over UTF-16 code units exactly as the
//! reference (and the Java port) do, so the position in a syntax-error message is
//! the same number in all three languages.
//!
//! The same reader also stands in for the reference's lenient `JSON.parse` (the
//! "is this even a JSON object" test of [`classify_profile`],
//! [`grace_period_warnings_for`] and the LEGACY profile's envelope decoding) via
//! [`parse_json_lenient`]. It accepts what `JSON.parse` accepts — including
//! numbers outside the `f64` range and lone surrogate escapes, which `serde_json`
//! rejects — with two Rust-specific, fail-closed differences: nesting deeper than
//! [`MAX_JSON_DEPTH`] is a syntax error (an unbounded recursive descent would
//! overflow the stack, which in Rust aborts the process), and a lone surrogate in
//! a string becomes U+FFFD because a Rust `String` cannot hold one.

use crate::signature_registry::{find_row, REGISTRY};

// ── a minimal JSON value tree that preserves duplicate object members ──────

/// A JSON value. `Object` keeps every member in source order, duplicates
/// included, so the caller can detect them.
#[derive(Debug, Clone, PartialEq)]
pub(crate) enum JsonValue {
    Object(Vec<(String, JsonValue)>),
    Array(Vec<JsonValue>),
    String(String),
    Number(f64),
    Bool(bool),
    Null,
}

/// Nesting limit for the recursive-descent reader (see the module doc).
const MAX_JSON_DEPTH: usize = 512;

/// RFC 8259 grammar, by hand: duplicate object members are preserved (not
/// merged); whitespace is exactly RFC 8259's four characters; no comments, no
/// trailing commas, nothing after the value.
struct JsonReader {
    text: Vec<u16>,
    i: usize,
    depth: usize,
}

type JsonResult<T> = Result<T, String>;

const fn unit(c: char) -> u16 {
    c as u16
}

fn is_digit(c: Option<u16>) -> bool {
    matches!(c, Some(c) if (unit('0')..=unit('9')).contains(&c))
}

impl JsonReader {
    fn peek(&self) -> Option<u16> {
        self.text.get(self.i).copied()
    }

    fn peek_is(&self, c: char) -> bool {
        self.peek() == Some(unit(c))
    }

    fn fail<T>(&self, msg: impl AsRef<str>) -> JsonResult<T> {
        Err(format!("{} at position {}", msg.as_ref(), self.i))
    }

    fn skip_ws(&mut self) {
        while matches!(self.peek(), Some(c) if c == unit(' ') || c == unit('\t') || c == unit('\n') || c == unit('\r')) {
            self.i += 1;
        }
    }

    fn parse_value(&mut self) -> JsonResult<JsonValue> {
        self.skip_ws();
        let Some(c) = self.peek() else {
            return self.fail("unexpected end of input");
        };
        if c == unit('{') || c == unit('[') {
            if self.depth >= MAX_JSON_DEPTH {
                return self.fail("nesting too deep");
            }
            self.depth += 1;
            let value = if c == unit('{') { self.parse_object() } else { self.parse_array() };
            self.depth -= 1;
            return value;
        }
        if c == unit('"') {
            return Ok(JsonValue::String(self.parse_string()?));
        }
        if c == unit('t') {
            self.expect_literal("true")?;
            return Ok(JsonValue::Bool(true));
        }
        if c == unit('f') {
            self.expect_literal("false")?;
            return Ok(JsonValue::Bool(false));
        }
        if c == unit('n') {
            self.expect_literal("null")?;
            return Ok(JsonValue::Null);
        }
        if c == unit('-') || is_digit(Some(c)) {
            return self.parse_number();
        }
        self.fail(format!("unexpected character '{}'", String::from_utf16_lossy(&[c])))
    }

    fn expect_literal(&mut self, lit: &str) -> JsonResult<()> {
        let end = self.i + lit.len();
        let matches = self.text.get(self.i..end).is_some_and(|s| s.iter().copied().eq(lit.encode_utf16()));
        if !matches {
            return self.fail(format!("expected '{}'", lit));
        }
        self.i = end;
        Ok(())
    }

    fn parse_object(&mut self) -> JsonResult<JsonValue> {
        self.i += 1; // '{'
        let mut members = Vec::new();
        self.skip_ws();
        if self.peek_is('}') {
            self.i += 1;
            return Ok(JsonValue::Object(members));
        }
        loop {
            self.skip_ws();
            if !self.peek_is('"') {
                return self.fail("expected a string member name");
            }
            let key = self.parse_string()?;
            self.skip_ws();
            if !self.peek_is(':') {
                return self.fail("expected ':'");
            }
            self.i += 1;
            let value = self.parse_value()?;
            members.push((key, value));
            self.skip_ws();
            if self.peek_is(',') {
                self.i += 1;
                continue;
            }
            if self.peek_is('}') {
                self.i += 1;
                break;
            }
            return self.fail("expected ',' or '}'");
        }
        Ok(JsonValue::Object(members))
    }

    fn parse_array(&mut self) -> JsonResult<JsonValue> {
        self.i += 1; // '['
        let mut items = Vec::new();
        self.skip_ws();
        if self.peek_is(']') {
            self.i += 1;
            return Ok(JsonValue::Array(items));
        }
        loop {
            items.push(self.parse_value()?);
            self.skip_ws();
            if self.peek_is(',') {
                self.i += 1;
                continue;
            }
            if self.peek_is(']') {
                self.i += 1;
                break;
            }
            return self.fail("expected ',' or ']'");
        }
        Ok(JsonValue::Array(items))
    }

    fn parse_string(&mut self) -> JsonResult<String> {
        self.i += 1; // opening quote
        let mut out: Vec<u16> = Vec::new();
        loop {
            let Some(c) = self.peek() else {
                return self.fail("unterminated string");
            };
            if c == unit('"') {
                self.i += 1;
                break;
            }
            if c == unit('\\') {
                self.i += 1;
                let e = self.peek();
                match e.and_then(|e| char::from_u32(e as u32)) {
                    Some('"') => out.push(unit('"')),
                    Some('\\') => out.push(unit('\\')),
                    Some('/') => out.push(unit('/')),
                    Some('b') => out.push(0x08),
                    Some('f') => out.push(0x0c),
                    Some('n') => out.push(unit('\n')),
                    Some('r') => out.push(unit('\r')),
                    Some('t') => out.push(unit('\t')),
                    Some('u') => {
                        let hex = self.text.get(self.i + 1..self.i + 5).and_then(|h| {
                            h.iter().try_fold(0u16, |acc, &d| Some(acc * 16 + char::from_u32(d as u32)?.to_digit(16)? as u16))
                        });
                        let Some(code_unit) = hex else {
                            return self.fail("invalid unicode escape");
                        };
                        out.push(code_unit);
                        self.i += 4;
                    }
                    _ => {
                        // The reference interpolates the offending character,
                        // which is the literal text `undefined` at end of input.
                        let shown = e.map_or("undefined".to_string(), |e| String::from_utf16_lossy(&[e]));
                        return self.fail(format!("invalid escape '\\{}'", shown));
                    }
                }
                self.i += 1;
            } else if c < 0x20 {
                return self.fail("unescaped control character in string");
            } else {
                out.push(c);
                self.i += 1;
            }
        }
        Ok(String::from_utf16_lossy(&out))
    }

    fn parse_number(&mut self) -> JsonResult<JsonValue> {
        let start = self.i;
        if self.peek_is('-') {
            self.i += 1;
        }
        if self.peek_is('0') {
            self.i += 1;
        } else {
            if !is_digit(self.peek()) {
                return self.fail("invalid number");
            }
            self.skip_digits();
        }
        if self.peek_is('.') {
            self.i += 1;
            if !is_digit(self.peek()) {
                return self.fail("invalid number");
            }
            self.skip_digits();
        }
        if self.peek_is('e') || self.peek_is('E') {
            self.i += 1;
            if self.peek_is('+') || self.peek_is('-') {
                self.i += 1;
            }
            if !is_digit(self.peek()) {
                return self.fail("invalid number");
            }
            self.skip_digits();
        }
        // The slice is ASCII by construction; an out-of-range literal parses to
        // ±infinity, as the reference's `Number(...)` does.
        let literal = String::from_utf16_lossy(&self.text[start..self.i]);
        Ok(JsonValue::Number(literal.parse::<f64>().unwrap_or(f64::NAN)))
    }

    fn skip_digits(&mut self) {
        while is_digit(self.peek()) {
            self.i += 1;
        }
    }
}

/// Parse exactly one JSON value spanning the whole text, or say why not.
fn parse_json_document(text: &str) -> JsonResult<JsonValue> {
    let mut reader = JsonReader { text: text.encode_utf16().collect(), i: 0, depth: 0 };
    let value = reader.parse_value()?;
    reader.skip_ws();
    if reader.i != reader.text.len() {
        return reader.fail("trailing content after the JSON value");
    }
    Ok(value)
}

/// The reference's lenient `JSON.parse`: `Some(value)` when the text is one JSON
/// value, `None` when it is not JSON at all. Duplicate members are still present
/// in the tree; use [`lenient_get`] to read one the way `JSON.parse` would.
pub(crate) fn parse_json_lenient(text: &str) -> Option<JsonValue> {
    parse_json_document(text).ok()
}

/// Member lookup with `JSON.parse`'s semantics: the LAST occurrence of a repeated
/// name wins. Never used by the strict parser, which only reads a member after
/// duplicates have been rejected.
pub(crate) fn lenient_get<'a>(members: &'a [(String, JsonValue)], key: &str) -> Option<&'a JsonValue> {
    members.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v)
}

fn has_duplicate_keys(members: &[(String, JsonValue)]) -> bool {
    let mut seen = std::collections::BTreeSet::new();
    members.iter().any(|(key, _)| !seen.insert(key.as_str()))
}

fn object_get<'a>(members: &'a [(String, JsonValue)], key: &str) -> Option<&'a JsonValue> {
    members.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

fn as_string(value: Option<&JsonValue>) -> Option<&str> {
    match value {
        Some(JsonValue::String(s)) => Some(s),
        _ => None,
    }
}

// ── base64 (hand-rolled: this crate takes no base64 dependency) ─────────────

const BASE64_ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Forgiving base64 decoding with the reference runtime's semantics (Node's
/// `Buffer.from(s, "base64")`), which the LEGACY profile's lenient key and
/// signature decoding has always had: decoding stops at the first `=`, the
/// URL-safe alphabet is accepted, any other character is skipped, and leftover
/// bits that do not fill a byte are dropped. It never fails. Strictness is
/// [`is_canonical_base64`]'s job, not this function's.
pub fn base64_decode(s: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(s.len() * 3 / 4);
    let mut acc: u32 = 0;
    let mut nbits = 0;
    for c in s.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            b'=' => break,
            _ => continue,
        };
        acc = (acc << 6) | v as u32;
        nbits += 6;
        if nbits >= 8 {
            nbits -= 8;
            out.push((acc >> nbits) as u8);
        }
    }
    out
}

/// Standard base64 with padding (RFC 4648 §4).
pub fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16 | (*chunk.get(1).unwrap_or(&0) as u32) << 8 | *chunk.get(2).unwrap_or(&0) as u32;
        out.push(BASE64_ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(BASE64_ALPHABET[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { BASE64_ALPHABET[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { BASE64_ALPHABET[n as usize & 63] as char } else { '=' });
    }
    out
}

/// RFC-0032 §3.3 rule 7's own test, applied verbatim: decode, re-encode, and
/// require byte-for-byte identity with the original string. This rejects
/// whitespace, the URL-safe alphabet, missing padding, non-zero trailing bits and
/// trailing garbage without needing a separate alphabet check.
pub fn is_canonical_base64(s: &str) -> bool {
    base64_encode(&base64_decode(s)) == s
}

// ── the envelope shape ──────────────────────────────────────────────────────

/// One element of `additional_signatures`, already shape-checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AdditionalSignatureEntry {
    pub key_id: String,
    pub algorithm: String,
    pub public_key: String,
    pub signature: String,
}

/// A strict-valid envelope. `additional_signatures` is always a list: absent and
/// empty-array are both "no additional signatures" (RFC-0032 §6.2's closing
/// sentence).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedEnvelope {
    pub key_id: String,
    pub algorithm: String,
    pub public_key: String,
    pub signature: String,
    pub additional_signatures: Vec<AdditionalSignatureEntry>,
}

const MAX_ENVELOPE_BYTES: usize = 65536;

fn fail<T>(reason: impl Into<String>) -> Result<T, String> {
    Err(reason.into())
}

/// Strict parse of a `<manifest>.sig` file's raw bytes (RFC-0032 §3.3, §6.2).
/// Never panics: every violation comes back as `Err(reason)`, where `reason`
/// names the violated rule in the exact words the reference uses (detail strings
/// are contract in this repo).
pub fn parse_envelope_strict(bytes: &[u8]) -> Result<ParsedEnvelope, String> {
    if bytes.len() > MAX_ENVELOPE_BYTES {
        return fail(format!("RFC-0032 §3.3 rule 1: envelope is {} bytes, larger than {}", bytes.len(), MAX_ENVELOPE_BYTES));
    }
    // A Rust `&str` is its UTF-8 bytes, so this one check also covers the
    // reference's second, post-decode test for a leading U+FEFF.
    if bytes.starts_with(&[0xef, 0xbb, 0xbf]) {
        return fail("RFC-0032 §3.3 rule 2: starts with a UTF-8 byte order mark");
    }
    let Ok(text) = std::str::from_utf8(bytes) else {
        return fail("RFC-0032 §3.3 rule 2: not valid UTF-8");
    };

    let root = match parse_json_document(text) {
        Ok(v) => v,
        Err(msg) => return fail(format!("RFC-0032 §3.3 rule 3: not exactly one JSON value ({})", msg)),
    };
    let JsonValue::Object(root) = root else {
        return fail("RFC-0032 §3.3 rule 4: the JSON value is not an object");
    };
    if has_duplicate_keys(&root) {
        return fail("RFC-0032 §3.3 rule 5: a member name appears twice");
    }

    let key_id = match as_string(object_get(&root, "key_id")) {
        Some(s) if !s.is_empty() => s,
        _ => return fail("RFC-0032 §3.3 rule 6: key_id is absent, not a string, or empty"),
    };
    let Some(algorithm) = as_string(object_get(&root, "algorithm")) else {
        return fail("RFC-0032 §3.3 rule 6: algorithm is absent or not a string");
    };
    let Some(public_key) = as_string(object_get(&root, "public_key")) else {
        return fail("RFC-0032 §3.3 rule 6: public_key is absent or not a string");
    };
    let Some(signature) = as_string(object_get(&root, "signature")) else {
        return fail("RFC-0032 §3.3 rule 6: signature is absent or not a string");
    };
    if !is_canonical_base64(public_key) {
        return fail("RFC-0032 §3.3 rule 7: public_key is not canonical base64");
    }
    if !is_canonical_base64(signature) {
        return fail("RFC-0032 §3.3 rule 7: signature is not canonical base64");
    }

    let mut additional = Vec::new();
    if let Some(additional_v) = object_get(&root, "additional_signatures") {
        // RFC-0032 §6.2, closing sentence: "An empty array is permitted and is
        // the same as an absent member" — so an empty array skips every §6.2
        // shape rule, including rule 1's top-level-algorithm restriction.
        let is_empty_array = matches!(additional_v, JsonValue::Array(items) if items.is_empty());
        if !is_empty_array {
            if algorithm != "EdDSA" {
                return fail("RFC-0032 §6.2 rule 1: additional_signatures present under a non-EdDSA top-level algorithm");
            }
            let JsonValue::Array(items) = additional_v else {
                return fail("RFC-0032 §6.2 rule 2: additional_signatures is not an array");
            };
            if items.len() > 4 {
                return fail("RFC-0032 §6.2 rule 2: additional_signatures has more than 4 elements");
            }
            const ALLOWED: [&str; 4] = ["key_id", "algorithm", "public_key", "signature"];
            for item in items {
                let JsonValue::Object(members) = item else {
                    return fail("RFC-0032 §6.2 rule 3: an additional_signatures element is not a JSON object");
                };
                if has_duplicate_keys(members) {
                    return fail("RFC-0032 §6.2 rule 5: an additional_signatures element has a duplicate member name");
                }
                if let Some((unknown, _)) = members.iter().find(|(k, _)| !ALLOWED.contains(&k.as_str())) {
                    return fail(format!(
                        "RFC-0032 §6.2 rule 4: an additional_signatures element has a member other than key_id/algorithm/public_key/signature ('{}')",
                        unknown
                    ));
                }
                let (Some(e_key_id), Some(e_algorithm), Some(e_public_key), Some(e_signature)) = (
                    object_get(members, "key_id"),
                    object_get(members, "algorithm"),
                    object_get(members, "public_key"),
                    object_get(members, "signature"),
                ) else {
                    return fail("RFC-0032 §6.2 rule 4: an additional_signatures element is missing a required member");
                };
                let (JsonValue::String(e_key_id), JsonValue::String(e_algorithm), JsonValue::String(e_public_key), JsonValue::String(e_signature)) =
                    (e_key_id, e_algorithm, e_public_key, e_signature)
                else {
                    return fail("RFC-0032 §6.2 rule 4: an additional_signatures element member is not a string");
                };
                if e_key_id.is_empty() {
                    return fail("RFC-0032 §6.2 rule 5: an additional_signatures element has an empty key_id");
                }
                if !is_canonical_base64(e_public_key) {
                    return fail("RFC-0032 §6.2 rule 5: an additional_signatures element's public_key is not canonical base64");
                }
                if !is_canonical_base64(e_signature) {
                    return fail("RFC-0032 §6.2 rule 5: an additional_signatures element's signature is not canonical base64");
                }
                additional.push(AdditionalSignatureEntry {
                    key_id: e_key_id.clone(),
                    algorithm: e_algorithm.clone(),
                    public_key: e_public_key.clone(),
                    signature: e_signature.clone(),
                });
            }
        }
    }

    Ok(ParsedEnvelope {
        key_id: key_id.to_string(),
        algorithm: algorithm.to_string(),
        public_key: public_key.to_string(),
        signature: signature.to_string(),
        additional_signatures: additional,
    })
}

// ── LEGACY vs REGISTRY routing (design-v1.md §1.2, Decision D1) ────────────

/// Which of the two verification profiles governs a signature file.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnvelopeProfile {
    Legacy,
    Registry,
}

/// `/^(ed25519|eddsa)$/i` — ASCII-only case folding, as the reference's
/// non-Unicode regular expression has.
pub(crate) fn is_legacy_algorithm_name(name: &str) -> bool {
    name.eq_ignore_ascii_case("ed25519") || name.eq_ignore_ascii_case("eddsa")
}

/// Decide which profile governs a signature file's raw text, per design-v1.md
/// §1.2, exactly as the TypeScript reference and the Java port do:
///
/// ```text
///   not a JSON object                                     -> LEGACY
///   JSON object, `additional_signatures` member present   -> REGISTRY
///   JSON object, algorithm absent or /^(ed25519|eddsa)$/i -> LEGACY
///   JSON object, algorithm present and a registered name  -> REGISTRY
///   anything else (an unregistered, non-legacy algorithm) -> LEGACY
/// ```
///
/// This uses the lenient parse — the same "is this even JSON" test LEGACY has
/// always applied, with last-occurrence-wins member lookup — never
/// [`parse_envelope_strict`], so the decision is made before deciding whether the
/// envelope is well-formed.
///
/// The last line is the reference's deliberate refinement of the design
/// document's literal pseudocode: an envelope naming an algorithm no row has ever
/// heard of stays on LEGACY, so `vectors/verify/unsupported-envelope-algorithm-
/// is-unverifiable.json` (placeholder, non-base64 fields) keeps its frozen
/// `unverifiable` result instead of failing strict parsing. For a well-formed
/// envelope both profiles produce the same output for that case.
///
/// GRACE PERIOD (design-v1.md "grace period" decision, 2026-12-09): the third
/// line matches the registered name `EdDSA` too, so an ordinary single-signature
/// `algorithm: "EdDSA"` envelope is still LEGACY and its `status`/`detail` never
/// move. `verify.rs`'s LEGACY profile additionally runs such an envelope through
/// the strict rules for information only; see [`grace_period_warnings_for`].
pub fn classify_profile(raw_signature_text: &str) -> EnvelopeProfile {
    let Some(JsonValue::Object(members)) = parse_json_lenient(raw_signature_text) else {
        return EnvelopeProfile::Legacy; // not a JSON object -> raw signature file
    };
    if lenient_get(&members, "additional_signatures").is_some() {
        return EnvelopeProfile::Registry;
    }
    let Some(JsonValue::String(algorithm)) = lenient_get(&members, "algorithm") else {
        return EnvelopeProfile::Legacy; // absent, JSON null, or a non-string value
    };
    if is_legacy_algorithm_name(algorithm) {
        return EnvelopeProfile::Legacy;
    }
    if find_row(REGISTRY, algorithm).is_some() {
        return EnvelopeProfile::Registry;
    }
    EnvelopeProfile::Legacy
}

// ── RFC-0032 §3.3 grace period (design-v1.md "grace period" decision,
//    2026-12-09) ─────────────────────────────────────────────────────────

/// The kcp-agent version at which the grace period ends and a strict-rule
/// violation on an ordinary EdDSA envelope starts reporting `invalid` instead of
/// `verified` with a warning.
///
/// TODO(release planning): set this to the actual version this grace period ends
/// in. No version has been decided yet — this is a placeholder marking that a
/// decision is pending, not a committed target, and it is the same placeholder
/// text the TypeScript reference and the Java port carry (it is part of the
/// frozen warning strings in `vectors/verify/`). Whoever sets a real value here
/// should also make [`grace_period_active`] compare it against the running
/// version instead of returning `true` unconditionally.
pub const GRACE_PERIOD_ENDS_IN_VERSION: &str = "a future kcp-agent version (target not yet decided)";

/// The grace-period gate: `true` for as long as the grace period is active.
/// There is no real version to compare against yet, so this is unconditionally
/// `true`. Kept as its own function so the future change is one line and easy to
/// find.
pub fn grace_period_active() -> bool {
    true
}

/// Evaluate RFC-0032 §3.3/§6.2 strict parsing against an envelope that
/// [`classify_profile`] still routes to LEGACY, for the grace-period warning only
/// — never for classification or for LEGACY's own status/detail.
///
/// Returns `None` when there is nothing to warn about: the text is not a JSON
/// object at all (a raw signature file has no envelope to evaluate), the envelope
/// is strict-clean, or the gate is off. Otherwise returns exactly one warning,
/// naming the first rule [`parse_envelope_strict`] finds violated and
/// [`GRACE_PERIOD_ENDS_IN_VERSION`]. The caller decides whether it reaches the
/// result at all (today: only attached to a cryptographically `verified` one).
pub fn grace_period_warnings_for(raw_signature_text: &str) -> Option<Vec<String>> {
    if !grace_period_active() {
        return None;
    }
    let Some(JsonValue::Object(_)) = parse_json_lenient(raw_signature_text) else {
        return None;
    };
    let reason = parse_envelope_strict(raw_signature_text.as_bytes()).err()?;
    Some(vec![format!("{} — will be rejected as malformed starting {}", reason, GRACE_PERIOD_ENDS_IN_VERSION)])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reader_reports_reference_messages_and_utf16_positions() {
        let err = |s: &str| parse_json_document(s).unwrap_err();
        assert_eq!(err(""), "unexpected end of input at position 0");
        assert_eq!(err("{\"a\":1,}"), "expected a string member name at position 7");
        assert_eq!(err("{\"a\" 1}"), "expected ':' at position 5");
        assert_eq!(err("[1 2]"), "expected ',' or ']' at position 3");
        assert_eq!(err("{} x"), "trailing content after the JSON value at position 3");
        assert_eq!(err("\"\\x\""), "invalid escape '\\x' at position 2");
        assert_eq!(err("\"\\"), "invalid escape '\\undefined' at position 2");
        assert_eq!(err("\"\\u12\""), "invalid unicode escape at position 2");
        assert_eq!(err("tru"), "expected 'true' at position 0");
        assert_eq!(err("01"), "trailing content after the JSON value at position 1");
        assert_eq!(err("-"), "invalid number at position 1");
        assert_eq!(err("\"a\tb\""), "unescaped control character in string at position 2");
        // U+1F600 is two UTF-16 code units, so the stray `x` is at position 5.
        assert_eq!(err("\"\u{1F600}\" x"), "trailing content after the JSON value at position 5");
    }

    #[test]
    fn reader_accepts_what_json_parse_accepts() {
        assert_eq!(parse_json_document(" [1e999, -0, \"\\ud83d\\ude00\\u0041\"] ").unwrap(), JsonValue::Array(vec![
            JsonValue::Number(f64::INFINITY),
            JsonValue::Number(-0.0),
            JsonValue::String("\u{1F600}A".to_string()),
        ]));
        let JsonValue::Object(members) = parse_json_document("{\"a\":1,\"a\":2}").unwrap() else { panic!("object") };
        assert_eq!(members.len(), 2, "duplicates are preserved");
        assert_eq!(lenient_get(&members, "a"), Some(&JsonValue::Number(2.0)), "last occurrence wins");
        assert_eq!(object_get(&members, "a"), Some(&JsonValue::Number(1.0)));
    }

    #[test]
    fn reader_refuses_pathological_nesting_instead_of_overflowing_the_stack() {
        let deep = format!("{}{}", "[".repeat(100_000), "]".repeat(100_000));
        assert!(parse_json_document(&deep).unwrap_err().starts_with("nesting too deep"));
        assert_eq!(classify_profile(&deep), EnvelopeProfile::Legacy);
        let ok = format!("{}{}", "[".repeat(MAX_JSON_DEPTH), "]".repeat(MAX_JSON_DEPTH));
        assert!(parse_json_document(&ok).is_ok());
    }

    #[test]
    fn base64_matches_the_reference_runtime() {
        assert_eq!(base64_decode("QUJD=REVG"), b"ABC");
        assert_eq!(base64_decode("QUJD!REVG"), b"ABCDEF");
        assert_eq!(base64_decode("QUJD-_8="), [0x41, 0x42, 0x43, 0xfb, 0xff]);
        assert_eq!(base64_decode("Q"), b"");
        assert_eq!(base64_decode("=QUJD"), b"");
        for bytes in [&b""[..], b"A", b"AB", b"ABC", b"ABCD"] {
            assert_eq!(base64_decode(&base64_encode(bytes)), bytes);
        }
        assert!(is_canonical_base64(""));
        assert!(is_canonical_base64("QQ=="));
        for bad in ["QR==", "QQ", "QUJD=", "QU JD", "QUJD-_8=", "QUJD\n"] {
            assert!(!is_canonical_base64(bad), "{:?} must not be canonical", bad);
        }
    }

    #[test]
    fn classification_follows_the_design_table() {
        assert_eq!(classify_profile("not json"), EnvelopeProfile::Legacy);
        assert_eq!(classify_profile("[]"), EnvelopeProfile::Legacy);
        assert_eq!(classify_profile("{}"), EnvelopeProfile::Legacy);
        assert_eq!(classify_profile("{\"algorithm\":\"eDdSa\"}"), EnvelopeProfile::Legacy);
        assert_eq!(classify_profile("{\"algorithm\":null}"), EnvelopeProfile::Legacy);
        assert_eq!(classify_profile("{\"algorithm\":\"rsa-4096\"}"), EnvelopeProfile::Legacy);
        assert_eq!(classify_profile("{\"algorithm\":\"ML-DSA-65-Ed25519\"}"), EnvelopeProfile::Registry);
        assert_eq!(classify_profile("{\"algorithm\":\"ml-dsa-65-ed25519\"}"), EnvelopeProfile::Legacy);
        assert_eq!(classify_profile("{\"algorithm\":\"EdDSA\",\"additional_signatures\":null}"), EnvelopeProfile::Registry);
        // Last occurrence wins, as JSON.parse would have it.
        assert_eq!(classify_profile("{\"algorithm\":\"ML-DSA-65-Ed25519\",\"algorithm\":\"EdDSA\"}"), EnvelopeProfile::Legacy);
    }
}
