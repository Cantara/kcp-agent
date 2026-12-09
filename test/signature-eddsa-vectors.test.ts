// Function-level EdDSA / ed25519-pure construction vectors (RFC-0032 §4.3,
// §4.4), against the vendored vectors/signature/eddsa.json. These exercise
// `verifyCandidate` directly with the production `REGISTRY`, at the
// candidate level — below and independent of src/verify.ts's envelope
// parsing, key-selection, and trailing-newline-retry logic (which
// test/verify-vectors.test.ts already pins separately).

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REGISTRY, verifyCandidate } from "../src/signature-registry.js";

const VECTOR_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "vectors",
  "signature",
  "eddsa.json"
);

interface EddsaVector {
  name: string;
  algorithm: string;
  construction: string;
  message_b64: string;
  public_key: string;
  signature: string;
  expect: "valid" | "invalid";
  source: string;
}

interface EddsaFixture {
  vectors: EddsaVector[];
}

const fixture: EddsaFixture = JSON.parse(readFileSync(VECTOR_PATH, "utf8"));

describe("EdDSA / ed25519-pure construction vectors — vectors/signature/eddsa.json", () => {
  it("ships the full 5-vector corpus", () => {
    expect(fixture.vectors.length).toBe(5);
  });

  for (const v of fixture.vectors) {
    it(`${v.name} (${v.expect}): ${v.source}`, async () => {
      const candidate = {
        algorithm: v.algorithm,
        publicKey: Buffer.from(v.public_key, "base64"),
        signature: Buffer.from(v.signature, "base64"),
      };
      const message = Buffer.from(v.message_b64, "base64");
      const verified = await verifyCandidate(REGISTRY, candidate, message);
      expect(verified).toBe(v.expect === "valid");
    });
  }
});
