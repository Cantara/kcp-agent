// Strict envelope parsing vectors (RFC-0032 §3.3, §6.2), against the
// vendored vectors/signature/envelope/strict-parsing.json. This is the
// function-level test that corpus's own $schema_note calls for: feed the raw
// bytes (decoded from sig_file_base64, NOT re-encoded as UTF-8 text first —
// several vectors are deliberately not valid UTF-8 or carry a BOM) straight
// to parseEnvelopeStrict, below envelope classification and the rest of
// src/verify.ts's REGISTRY profile.
//
// Several of these vectors (notably the BOM case) can never be reached via
// the full verifyResolved()/classifyProfile() integration path: classifyProfile
// uses a lenient JSON.parse to decide routing, and JSON.parse itself already
// throws on a leading BOM, so a BOM-prefixed signature file is classified
// LEGACY (treated as a raw signature file) before REGISTRY's strict parser
// ever sees it — see classifyProfile's own doc comment. This test is the
// only place in the TS port that exercises that rule directly.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseEnvelopeStrict,
  gracePeriodActive,
  gracePeriodWarningsFor,
  GRACE_PERIOD_ENDS_IN_VERSION,
} from "../src/signature-envelope.js";

const VECTOR_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "vectors",
  "signature",
  "envelope",
  "strict-parsing.json"
);

interface StrictParsingVector {
  name: string;
  expect: "valid" | "malformed";
  rule: string | null;
  note: string;
  sig_file_base64: string;
}

interface StrictParsingFixture {
  vectors: StrictParsingVector[];
}

const fixture: StrictParsingFixture = JSON.parse(readFileSync(VECTOR_PATH, "utf8"));

describe("parseEnvelopeStrict() — vectors/signature/envelope/strict-parsing.json", () => {
  it("ships the full 25-vector corpus", () => {
    expect(fixture.vectors.length).toBe(25);
  });

  for (const v of fixture.vectors) {
    it(`${v.name} (${v.expect})${v.rule ? ` — ${v.rule}` : ""}`, () => {
      const bytes = Buffer.from(v.sig_file_base64, "base64");
      const result = parseEnvelopeStrict(bytes);
      expect(result.ok).toBe(v.expect === "valid");
    });
  }
});

function vectorText(name: string): string {
  const v = fixture.vectors.find((candidate) => candidate.name === name);
  if (!v) throw new Error(`no such vector: ${name}`);
  return Buffer.from(v.sig_file_base64, "base64").toString("utf8");
}

// Direct unit tests for the "grace period" (design-v1.md "grace period"
// decision, 2026-12-09) functions, in isolation from the vector corpus —
// the corpus only ever exercises the missing-key_id and duplicate-member
// rules via full verifyResolved() integration; these also cover the
// non-envelope and strict-clean paths gracePeriodWarningsFor itself branches
// on, directly.
describe("gracePeriodActive()", () => {
  it("is unconditionally true today (no real target version decided yet)", () => {
    expect(gracePeriodActive()).toBe(true);
  });
});

describe("gracePeriodWarningsFor()", () => {
  it("returns undefined for a raw signature file (not JSON at all)", () => {
    expect(gracePeriodWarningsFor("not json at all, a raw ed25519 signature file")).toBeUndefined();
  });

  it("returns undefined for JSON that is not an object (bare array)", () => {
    expect(gracePeriodWarningsFor("[]")).toBeUndefined();
  });

  it("returns undefined for JSON that is not an object (bare string)", () => {
    expect(gracePeriodWarningsFor('"hello"')).toBeUndefined();
  });

  it("returns undefined for JSON that is not an object (bare number)", () => {
    expect(gracePeriodWarningsFor("42")).toBeUndefined();
  });

  it("returns undefined for JSON null", () => {
    expect(gracePeriodWarningsFor("null")).toBeUndefined();
  });

  it("returns undefined for a strict-clean envelope (nothing to warn about)", () => {
    expect(gracePeriodWarningsFor(vectorText("valid-baseline"))).toBeUndefined();
  });

  it("returns exactly one warning naming the violated rule for a missing key_id", () => {
    const warnings = gracePeriodWarningsFor(vectorText("malformed-absent-key-id"));
    expect(warnings).toHaveLength(1);
    expect(warnings![0]).toContain("RFC-0032 §3.3 rule 6");
    expect(warnings![0]).toContain(GRACE_PERIOD_ENDS_IN_VERSION);
  });

  it("returns exactly one warning naming the violated rule for a duplicate member", () => {
    const warnings = gracePeriodWarningsFor(vectorText("malformed-duplicate-member"));
    expect(warnings).toHaveLength(1);
    expect(warnings![0]).toContain("RFC-0032 §3.3 rule 5");
    expect(warnings![0]).toContain(GRACE_PERIOD_ENDS_IN_VERSION);
  });
});
