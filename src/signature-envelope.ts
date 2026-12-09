// Strict signature envelope parsing — Port 2 of the design in
// .claude/pqc-design/design-v1.md (§1.2, §1.6). This is the REGISTRY
// profile's own parser: RFC-0032 §3.3 (strict parsing of the top-level
// envelope) and §6.2 (shape rules for `additional_signatures`). It is a pure
// function of raw bytes to a well-typed envelope or a precise reason the
// bytes are malformed — no I/O, no cryptography, no registry lookups beyond
// what `classifyProfile` needs to decide routing.
//
// LEGACY's own parsing (today's `JSON.parse`-then-fall-back-to-raw-bytes
// logic in src/verify.ts) is untouched and does not call anything here.
//
// Why this needs its own recursive-descent reader instead of `JSON.parse`:
// RFC-0032 §3.3 rule 5 requires rejecting a JSON object that repeats a
// member name, and rule 3 requires rejecting trailing content after the
// value — `JSON.parse` silently takes the last occurrence of a repeated key
// (RFC-0032 §11 notes this exact gap) and, while it does reject *some*
// trailing content, it gives no way to distinguish "repeated member" from
// "fine". This reader preserves every member occurrence (in an ordered list,
// not a de-duplicating object) so duplicate detection is a simple scan, and
// enforces the RFC 8259 grammar directly rather than relying on V8's error
// messages.

import { REGISTRY, findRow, type SignatureAlgorithmRow } from "./signature-registry.js";

// ── a minimal JSON value tree that preserves duplicate object members ──────

type JsonValue =
  | { kind: "object"; members: { key: string; value: JsonValue }[] }
  | { kind: "array"; items: JsonValue[] }
  | { kind: "string"; value: string }
  | { kind: "number"; value: number }
  | { kind: "boolean"; value: boolean }
  | { kind: "null" };

class JsonSyntaxError extends Error {}

/** RFC 8259 grammar, by hand: duplicate object members are preserved (not
 *  merged) so the caller can detect them; whitespace is exactly RFC 8259's
 *  four characters; no comments, no trailing commas, no bare top-level
 *  scalars-with-garbage-after. Throws `JsonSyntaxError` on any violation. */
function parseJsonDocument(text: string): JsonValue {
  let i = 0;
  const n = text.length;

  const isWs = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r";
  const skipWs = () => {
    while (i < n && isWs(text[i])) i++;
  };
  const fail = (msg: string): never => {
    throw new JsonSyntaxError(`${msg} at position ${i}`);
  };

  function parseValue(): JsonValue {
    skipWs();
    if (i >= n) fail("unexpected end of input");
    const c = text[i];
    if (c === "{") return parseObject();
    if (c === "[") return parseArray();
    if (c === '"') return { kind: "string", value: parseString() };
    if (c === "t") {
      expectLiteral("true");
      return { kind: "boolean", value: true };
    }
    if (c === "f") {
      expectLiteral("false");
      return { kind: "boolean", value: false };
    }
    if (c === "n") {
      expectLiteral("null");
      return { kind: "null" };
    }
    if (c === "-" || (c >= "0" && c <= "9")) return parseNumber();
    return fail(`unexpected character '${c}'`);
  }

  function expectLiteral(lit: string): void {
    if (text.slice(i, i + lit.length) !== lit) fail(`expected '${lit}'`);
    i += lit.length;
  }

  function parseObject(): JsonValue {
    i++; // '{'
    const members: { key: string; value: JsonValue }[] = [];
    skipWs();
    if (text[i] === "}") {
      i++;
      return { kind: "object", members };
    }
    for (;;) {
      skipWs();
      if (text[i] !== '"') fail("expected a string member name");
      const key = parseString();
      skipWs();
      if (text[i] !== ":") fail("expected ':'");
      i++;
      const value = parseValue();
      members.push({ key, value });
      skipWs();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "}") {
        i++;
        break;
      }
      fail("expected ',' or '}'");
    }
    return { kind: "object", members };
  }

  function parseArray(): JsonValue {
    i++; // '['
    const items: JsonValue[] = [];
    skipWs();
    if (text[i] === "]") {
      i++;
      return { kind: "array", items };
    }
    for (;;) {
      items.push(parseValue());
      skipWs();
      if (text[i] === ",") {
        i++;
        continue;
      }
      if (text[i] === "]") {
        i++;
        break;
      }
      fail("expected ',' or ']'");
    }
    return { kind: "array", items };
  }

  function parseString(): string {
    i++; // opening quote
    let out = "";
    for (;;) {
      if (i >= n) fail("unterminated string");
      const c = text[i];
      if (c === '"') {
        i++;
        break;
      }
      if (c === "\\") {
        i++;
        const e = text[i];
        if (e === '"') out += '"';
        else if (e === "\\") out += "\\";
        else if (e === "/") out += "/";
        else if (e === "b") out += "\b";
        else if (e === "f") out += "\f";
        else if (e === "n") out += "\n";
        else if (e === "r") out += "\r";
        else if (e === "t") out += "\t";
        else if (e === "u") {
          const hex = text.slice(i + 1, i + 5);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail("invalid unicode escape");
          out += String.fromCharCode(parseInt(hex, 16));
          i += 4;
        } else fail(`invalid escape '\\${e}'`);
        i++;
      } else if (c.charCodeAt(0) < 0x20) {
        fail("unescaped control character in string");
      } else {
        out += c;
        i++;
      }
    }
    return out;
  }

  function parseNumber(): JsonValue {
    const start = i;
    if (text[i] === "-") i++;
    if (text[i] === "0") {
      i++;
    } else {
      if (!(text[i] >= "1" && text[i] <= "9")) fail("invalid number");
      while (i < n && text[i] >= "0" && text[i] <= "9") i++;
    }
    if (text[i] === ".") {
      i++;
      if (!(text[i] >= "0" && text[i] <= "9")) fail("invalid number");
      while (i < n && text[i] >= "0" && text[i] <= "9") i++;
    }
    if (text[i] === "e" || text[i] === "E") {
      i++;
      if (text[i] === "+" || text[i] === "-") i++;
      if (!(text[i] >= "0" && text[i] <= "9")) fail("invalid number");
      while (i < n && text[i] >= "0" && text[i] <= "9") i++;
    }
    return { kind: "number", value: Number(text.slice(start, i)) };
  }

  const value = parseValue();
  skipWs();
  if (i !== n) fail("trailing content after the JSON value");
  return value;
}

function hasDuplicateKeys(obj: { kind: "object"; members: { key: string; value: JsonValue }[] }): boolean {
  const seen = new Set<string>();
  for (const m of obj.members) {
    if (seen.has(m.key)) return true;
    seen.add(m.key);
  }
  return false;
}

function objectGet(
  obj: { kind: "object"; members: { key: string; value: JsonValue }[] },
  key: string
): JsonValue | undefined {
  return obj.members.find((m) => m.key === key)?.value;
}

/** RFC-0032 §3.3 rule 7's own test, applied verbatim: decode, re-encode, and
 *  require byte-for-byte identity with the original string. This rejects
 *  whitespace, URL-safe alphabet, missing padding, and trailing garbage
 *  without needing a separate alphabet regex. */
export function isCanonicalBase64(s: string): boolean {
  try {
    return Buffer.from(s, "base64").toString("base64") === s;
  } catch {
    return false;
  }
}

// ── the envelope shape ──────────────────────────────────────────────────────

export interface AdditionalSignatureEntry {
  key_id: string;
  algorithm: string;
  public_key: string;
  signature: string;
}

export interface ParsedEnvelope {
  key_id: string;
  algorithm: string;
  public_key: string;
  signature: string;
  /** Always an array (never undefined): absent and empty-array are both
   *  "no additional signatures" per RFC-0032 §6.2's closing sentence. */
  additional_signatures: AdditionalSignatureEntry[];
}

export type EnvelopeParseResult = { ok: true; envelope: ParsedEnvelope } | { ok: false; reason: string };

const MAX_ENVELOPE_BYTES = 65536;

function fail(reason: string): { ok: false; reason: string } {
  return { ok: false, reason };
}

/** Strict parse of a `<manifest>.sig` file's raw bytes (RFC-0032 §3.3, §6.2).
 *  Never throws: every violation is returned as `{ ok: false, reason }`. */
export function parseEnvelopeStrict(bytes: Uint8Array): EnvelopeParseResult {
  if (bytes.length > MAX_ENVELOPE_BYTES) {
    return fail(`RFC-0032 §3.3 rule 1: envelope is ${bytes.length} bytes, larger than ${MAX_ENVELOPE_BYTES}`);
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return fail("RFC-0032 §3.3 rule 2: starts with a UTF-8 byte order mark");
  }

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return fail("RFC-0032 §3.3 rule 2: not valid UTF-8");
  }
  // Defensive, in addition to the byte-level check above: a BOM that reaches
  // here as a decoded code point (e.g. if the caller already decoded the
  // bytes to a string before calling us — see src/verify.ts's module doc for
  // why that is sometimes unavoidable) is still rejected.
  if (text.codePointAt(0) === 0xfeff) {
    return fail("RFC-0032 §3.3 rule 2: starts with a UTF-8 byte order mark");
  }

  let root: JsonValue;
  try {
    root = parseJsonDocument(text);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(`RFC-0032 §3.3 rule 3: not exactly one JSON value (${msg})`);
  }
  if (root.kind !== "object") {
    return fail("RFC-0032 §3.3 rule 4: the JSON value is not an object");
  }
  if (hasDuplicateKeys(root)) {
    return fail("RFC-0032 §3.3 rule 5: a member name appears twice");
  }

  const keyIdV = objectGet(root, "key_id");
  const algorithmV = objectGet(root, "algorithm");
  const publicKeyV = objectGet(root, "public_key");
  const signatureV = objectGet(root, "signature");

  if (!keyIdV || keyIdV.kind !== "string" || keyIdV.value === "") {
    return fail("RFC-0032 §3.3 rule 6: key_id is absent, not a string, or empty");
  }
  if (!algorithmV || algorithmV.kind !== "string") {
    return fail("RFC-0032 §3.3 rule 6: algorithm is absent or not a string");
  }
  if (!publicKeyV || publicKeyV.kind !== "string") {
    return fail("RFC-0032 §3.3 rule 6: public_key is absent or not a string");
  }
  if (!signatureV || signatureV.kind !== "string") {
    return fail("RFC-0032 §3.3 rule 6: signature is absent or not a string");
  }
  if (!isCanonicalBase64(publicKeyV.value)) {
    return fail("RFC-0032 §3.3 rule 7: public_key is not canonical base64");
  }
  if (!isCanonicalBase64(signatureV.value)) {
    return fail("RFC-0032 §3.3 rule 7: signature is not canonical base64");
  }

  let additional: AdditionalSignatureEntry[] = [];
  const additionalV = objectGet(root, "additional_signatures");
  if (additionalV) {
    // RFC-0032 §6.2, closing sentence: "An empty array is permitted and is
    // the same as an absent member" — so an empty array skips every §6.2
    // shape rule, including rule 1's top-level-algorithm restriction.
    const isEmptyArray = additionalV.kind === "array" && additionalV.items.length === 0;
    if (!isEmptyArray) {
      if (algorithmV.value !== "EdDSA") {
        return fail("RFC-0032 §6.2 rule 1: additional_signatures present under a non-EdDSA top-level algorithm");
      }
      if (additionalV.kind !== "array") {
        return fail("RFC-0032 §6.2 rule 2: additional_signatures is not an array");
      }
      if (additionalV.items.length > 4) {
        return fail("RFC-0032 §6.2 rule 2: additional_signatures has more than 4 elements");
      }
      const allowed = new Set(["key_id", "algorithm", "public_key", "signature"]);
      for (const item of additionalV.items) {
        if (item.kind !== "object") {
          return fail("RFC-0032 §6.2 rule 3: an additional_signatures element is not a JSON object");
        }
        if (hasDuplicateKeys(item)) {
          return fail("RFC-0032 §6.2 rule 5: an additional_signatures element has a duplicate member name");
        }
        for (const m of item.members) {
          if (!allowed.has(m.key)) {
            return fail(
              `RFC-0032 §6.2 rule 4: an additional_signatures element has a member other than key_id/algorithm/public_key/signature ('${m.key}')`
            );
          }
        }
        const eKeyId = objectGet(item, "key_id");
        const eAlgorithm = objectGet(item, "algorithm");
        const ePublicKey = objectGet(item, "public_key");
        const eSignature = objectGet(item, "signature");
        if (!eKeyId || !eAlgorithm || !ePublicKey || !eSignature) {
          return fail("RFC-0032 §6.2 rule 4: an additional_signatures element is missing a required member");
        }
        if (
          eKeyId.kind !== "string" ||
          eAlgorithm.kind !== "string" ||
          ePublicKey.kind !== "string" ||
          eSignature.kind !== "string"
        ) {
          return fail("RFC-0032 §6.2 rule 4: an additional_signatures element member is not a string");
        }
        if (eKeyId.value === "") {
          return fail("RFC-0032 §6.2 rule 5: an additional_signatures element has an empty key_id");
        }
        if (!isCanonicalBase64(ePublicKey.value)) {
          return fail("RFC-0032 §6.2 rule 5: an additional_signatures element's public_key is not canonical base64");
        }
        if (!isCanonicalBase64(eSignature.value)) {
          return fail("RFC-0032 §6.2 rule 5: an additional_signatures element's signature is not canonical base64");
        }
        additional.push({
          key_id: eKeyId.value,
          algorithm: eAlgorithm.value,
          public_key: ePublicKey.value,
          signature: eSignature.value,
        });
      }
    }
  }

  return {
    ok: true,
    envelope: {
      key_id: keyIdV.value,
      algorithm: algorithmV.value,
      public_key: publicKeyV.value,
      signature: signatureV.value,
      additional_signatures: additional,
    },
  };
}

// ── LEGACY vs REGISTRY routing (design-v1.md §1.2, Decision D1) ────────────

export type EnvelopeProfile = "LEGACY" | "REGISTRY";

const LEGACY_ALGORITHM_PATTERN = /^(ed25519|eddsa)$/i;

/**
 * Decide which profile governs a signature file's raw text, per
 * design-v1.md §1.2:
 *
 *   not a JSON object                                   -> LEGACY
 *   JSON object, `additional_signatures` member present  -> REGISTRY
 *   JSON object, algorithm absent or /^(ed25519|eddsa)$/i -> LEGACY
 *   JSON object, algorithm present and a registered name  -> REGISTRY
 *   anything else (an unregistered, non-legacy algorithm) -> LEGACY
 *
 * This uses a lenient `JSON.parse` — the same "is this even JSON" test
 * LEGACY has always applied — never the strict parser above, so the
 * decision can be made before deciding whether the envelope is well-formed.
 *
 * The last line is a deliberate refinement over design-v1.md §1.2's literal
 * pseudocode ("algorithm absent or /^(ed25519|eddsa)$/i -> LEGACY; anything
 * else -> REGISTRY"), flagged in this PR's report rather than silently
 * applied: routing *every* non-legacy algorithm name to REGISTRY — including
 * one no row in this runtime's REGISTRY has ever heard of — sends
 * `vectors/verify/unsupported-envelope-algorithm-is-unverifiable.json` (a
 * frozen Port 0-T vector, algorithm `"rsa-4096"`, placeholder non-base64
 * `public_key`/`signature`) through strict parsing instead of LEGACY. That
 * envelope fails RFC-0032 §3.3 rule 7 (its placeholder fields are not
 * canonical base64) and would flip from its frozen `unverifiable` result to
 * `invalid` (malformed) — exactly the "LEGACY must not change" invariant
 * this PR exists to uphold. For a WELL-FORMED envelope naming an
 * unregistered algorithm, both profiles already produce byte-identical
 * output (design-v1.md §1.3's mapping table deliberately reuses "today's
 * exact string" for this case), so this refinement changes no
 * REGISTRY-reachable behaviour — it only keeps a LEGACY placeholder that was
 * never written to satisfy strict parsing out of strict parsing.
 *
 * GRACE PERIOD (design-v1.md "grace period" decision, 2026-12-09 — this
 * paragraph replaces the "known gap, unresolved" framing this comment used
 * to carry in Port 2): the second line above (`algorithm absent or
 * /^(ed25519|eddsa)$/i -> LEGACY`) matches the one and only registered name,
 * `EdDSA`, case-insensitively — not just the pre-RFC-0032 lowercase
 * spellings it was written for. So an ordinary, single-signature envelope
 * with `algorithm: "EdDSA"` (today's exact, common shape — every file
 * `kcp sign` produces) and no `additional_signatures` is still routed to
 * LEGACY by THIS function, and `parseEnvelopeStrict` still never runs as
 * part of classification or of LEGACY's own status/detail logic: that part
 * of Port 2's design is unchanged, and remains the reason none of the
 * frozen `vectors/verify/*.json` vectors' `status`/`detail` move.
 *
 * What the grace period adds (src/verify.ts's `verifyLegacyProfile`, not
 * this function): every envelope LEGACY accepts this way is now ALSO run
 * through RFC-0032 §3.3's strict rules, via `gracePeriodWarningsFor` below
 * — which calls `parseEnvelopeStrict`, the same strict parser REGISTRY uses,
 * never a second copy of its rules. A violation never changes the result
 * while `gracePeriodActive()` is true (today, unconditionally): a
 * cryptographically-valid envelope still reports `verified` with the exact
 * `detail` string it always has. Instead, the violated rule is surfaced as
 * an additive `SignatureResult.warnings` entry (src/verify.ts), naming the
 * rule and `GRACE_PERIOD_ENDS_IN_VERSION` below. A genuinely malformed
 * envelope (unparseable, or whose cryptographic signature is simply wrong)
 * is untouched by any of this and still reports `invalid`/`unverifiable`
 * exactly as before — the grace period only softens the *new* strict-parsing
 * rules this series introduces, never real malformed- or crypto-failure
 * detection.
 *
 * Why not just enforce §3.3 outright instead of a grace period: more than a
 * dozen pre-existing, frozen `vectors/verify/*.json` vectors (e.g.
 * `envelope-algorithm-case-insensitive-eddsa`, `pem-wrapped-key`,
 * `raw-32-byte-key-base64`, `trailing-newline-tolerated`, ...) declare
 * `algorithm: "EdDSA"`/`"eddsa"` with NO `key_id` member at all and expect
 * LEGACY's lenient, pre-RFC-0032 `verified` result — exactly the shape
 * RFC-0032 §3.3 rule 6 would reject as malformed. Flipping those straight to
 * `invalid` would silently break every manifest signed before this change
 * shipped, with zero warning. The grace period evaluates the real rule kcp-
 * agent will someday enforce, lets a caller that reads `warnings` fix its
 * signing pipeline ahead of time, and changes no `status`/`detail` until a
 * maintainer sets a real target version and ships the enforcing change —
 * per the design doc's own change-control rule (§6.1: "Detail strings are
 * contract").
 */
export function classifyProfile(rawSignatureText: string): EnvelopeProfile {
  let value: unknown;
  try {
    value = JSON.parse(rawSignatureText);
  } catch {
    return "LEGACY"; // not a JSON object -> raw signature file
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "LEGACY";
  }
  const obj = value as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(obj, "additional_signatures")) {
    return "REGISTRY";
  }
  const alg = obj["algorithm"];
  if (alg === undefined) return "LEGACY";
  if (typeof alg === "string" && LEGACY_ALGORITHM_PATTERN.test(alg)) return "LEGACY";
  if (typeof alg === "string" && findRow(REGISTRY, alg)) return "REGISTRY";
  return "LEGACY";
}

// ── RFC-0032 §3.3 grace period (design-v1.md "grace period" decision,
//    2026-12-09) ─────────────────────────────────────────────────────────
//
// See classifyProfile's doc comment above for what problem this solves and
// why it is a grace period rather than outright enforcement.

/**
 * The kcp-agent version at which the grace period ends and a strict-rule
 * violation on an ordinary EdDSA envelope starts reporting `invalid`
 * instead of `verified` with a warning.
 *
 * TODO(release planning): set this to the actual version this grace period
 * ends in. No version has been decided yet — this is a placeholder marking
 * that a decision is pending, not a committed target. Whoever sets a real
 * value here should also make `gracePeriodActive` below compare it against
 * the running version instead of returning `true` unconditionally.
 */
export const GRACE_PERIOD_ENDS_IN_VERSION = "a future kcp-agent version (target not yet decided)";

/**
 * The grace-period gate: `true` for as long as the grace period is active.
 * `GRACE_PERIOD_ENDS_IN_VERSION` is a placeholder, not a real version, so
 * there is no real version to compare the running build against yet — this
 * stays unconditionally `true` until a maintainer sets a real target and
 * updates this function to do that comparison for real. Kept as its own
 * function (rather than inlining `true` at each call site) so that future
 * change is one-line and easy to find.
 */
export function gracePeriodActive(): boolean {
  return true;
}

/**
 * Evaluate RFC-0032 §3.3/§6.2 strict parsing against an envelope that
 * `classifyProfile` still routes to LEGACY, for the grace-period warning
 * only — never for classification or for LEGACY's own status/detail, both
 * of which stay exactly as they were before this function existed.
 *
 * Returns `undefined` when there is nothing to warn about: the text is not
 * a JSON object at all (a raw signature file — RFC-0032's envelope rules
 * have no envelope to apply to), the envelope is strict-clean, or the grace
 * period's gate (`gracePeriodActive`) is off. Otherwise returns exactly one
 * warning string, naming the first rule `parseEnvelopeStrict` finds
 * violated (it stops at the first violation, so does this) and
 * `GRACE_PERIOD_ENDS_IN_VERSION`.
 *
 * Callers (src/verify.ts's `verifyLegacyProfile`) decide whether this ever
 * reaches the result at all — today only when the envelope's cryptographic
 * signature verifies, i.e. attached only to a `verified` result.
 */
export function gracePeriodWarningsFor(rawSignatureText: string): string[] | undefined {
  if (!gracePeriodActive()) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(rawSignatureText);
  } catch {
    return undefined; // not JSON at all -> a raw signature file, no envelope to evaluate
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const result = parseEnvelopeStrict(new TextEncoder().encode(rawSignatureText));
  if (result.ok) return undefined;
  return [`${result.reason} — will be rejected as malformed starting ${GRACE_PERIOD_ENDS_IN_VERSION}`];
}

export type { SignatureAlgorithmRow };
