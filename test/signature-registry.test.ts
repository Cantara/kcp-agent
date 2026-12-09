// Registry conformance (RFC-0032 §4.5, pqc-design/design-v1.md §1.6/§2):
// every row src/signature-registry.ts's `REGISTRY` claims must equal, field
// for field, the matching row in the vendored
// vectors/signature/registry/signature-algorithms.json, and `EdDSA` must
// always be present. Port 1 claimed only `EdDSA`; Port 3 claims the vendored
// file's second row too (`ML-DSA-65-Ed25519`), now that
// src/signature-registry.ts implements its `rfc10073-mldsa-ed25519`
// construction and real self-test.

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

  it("claims both vendored rows as of Port 3 (EdDSA from Port 1, ML-DSA-65-Ed25519 from Port 3)", () => {
    expect(REGISTRY.map((r) => r.name)).toEqual(["EdDSA", "ML-DSA-65-Ed25519"]);
  });

  for (const claimed of REGISTRY) {
    it(`every field of claimed row '${claimed.name}' equals the vendored file's row`, () => {
      const vendored = vendoredRows.find((r) => r.name === claimed.name);
      expect(vendored, `'${claimed.name}' must exist in the vendored registry file`).toBeDefined();
      expect(claimed).toEqual(vendored);
    });
  }
});
