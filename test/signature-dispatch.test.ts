// Dispatch test (RFC-0032 §10, §4.6), against the vendored
// vectors/signature/dispatch-synthetic-row.json. Proves `verifyCandidate`
// dispatches on the algorithm NAME via a passed-in table (never the baked-in
// production `REGISTRY` only) and actually enforces a row's declared byte
// lengths rather than hardcoding them. The synthetic `X-KCP-TEST` row never
// appears in `REGISTRY` and must not verify under it.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REGISTRY, verifyCandidate, type SignatureAlgorithmRow } from "../src/signature-registry.js";

const VECTOR_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "vectors",
  "signature",
  "dispatch-synthetic-row.json"
);

interface DispatchFixture {
  test_only_registry_row: SignatureAlgorithmRow;
  candidate: { key_id: string; algorithm: string; public_key: string; signature: string };
  message_b64: string;
  cases: Array<{ name: string; table: string; expect: "valid" | "invalid"; note: string }>;
}

const fixture: DispatchFixture = JSON.parse(readFileSync(VECTOR_PATH, "utf8"));
const message = Buffer.from(fixture.message_b64, "base64");
const candidate = {
  algorithm: fixture.candidate.algorithm,
  publicKey: Buffer.from(fixture.candidate.public_key, "base64"),
  signature: Buffer.from(fixture.candidate.signature, "base64"),
};

describe("verifyCandidate() dispatch — vectors/signature/dispatch-synthetic-row.json", () => {
  it("never lets the synthetic row name leak into the production table", () => {
    expect(REGISTRY.some((r) => r.name === fixture.test_only_registry_row.name)).toBe(false);
  });

  for (const c of fixture.cases) {
    it(`${c.name}: ${c.note}`, async () => {
      let table: readonly SignatureAlgorithmRow[];
      if (c.table === "test_only_registry_row") {
        table = [fixture.test_only_registry_row];
      } else if (c.table === "production_registry_file") {
        table = REGISTRY;
      } else if (c.table.startsWith("test_only_registry_row with signature_len changed")) {
        table = [{ ...fixture.test_only_registry_row, signature_len: 63 }];
      } else {
        throw new Error(`unrecognized table reference: ${c.table}`);
      }
      const verified = await verifyCandidate(table, candidate, message);
      expect(verified).toBe(c.expect === "valid");
    });
  }
});
