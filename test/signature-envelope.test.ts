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
import { parseEnvelopeStrict } from "../src/signature-envelope.js";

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
