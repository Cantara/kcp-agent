// Registry conformance (RFC-0032 §4.5, pqc-design/design-v1.md §1.6/§2):
// every row src/signature-registry.ts's `REGISTRY` claims must equal, field
// for field, the matching row in the vendored
// vectors/signature/registry/signature-algorithms.json, and `EdDSA` must
// always be present. Port 1 claims only `EdDSA` — the vendored file's second
// row (`ML-DSA-65-Ed25519`) is deliberately not claimed yet, and this test
// does not require it to be.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REGISTRY, type SignatureAlgorithmRow } from "../src/signature-registry.js";

const VENDORED_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "vectors",
  "signature",
  "registry",
  "signature-algorithms.json"
);

const vendoredRows: SignatureAlgorithmRow[] = JSON.parse(readFileSync(VENDORED_PATH, "utf8"));

describe("src/signature-registry.ts REGISTRY matches the vendored registry file", () => {
  it("always includes EdDSA", () => {
    expect(REGISTRY.some((r) => r.name === "EdDSA")).toBe(true);
  });

  it("claims only EdDSA in Port 1 (ML-DSA-65-Ed25519 is vendored for later ports, not claimed yet)", () => {
    expect(REGISTRY.map((r) => r.name)).toEqual(["EdDSA"]);
  });

  for (const claimed of REGISTRY) {
    it(`every field of claimed row '${claimed.name}' equals the vendored file's row`, () => {
      const vendored = vendoredRows.find((r) => r.name === claimed.name);
      expect(vendored, `'${claimed.name}' must exist in the vendored registry file`).toBeDefined();
      expect(claimed).toEqual(vendored);
    });
  }
});
