// Function-level ML-DSA-65-Ed25519 ("rfc10073-mldsa-ed25519" construction)
// vectors (RFC-0033 §4.2-§4.4), against the vendored
// vectors/signature/ml-dsa-65-ed25519.json — Port 3 of the design in
// .claude/pqc-design/design-v1.md (§1.6, §1.8). Mirrors
// test/signature-eddsa-vectors.test.ts's shape for the EdDSA row, but calls
// `verifyRfc10073MldsaEd25519` directly with an explicit, per-vector
// `contextOverride` rather than going through `verifyCandidate(REGISTRY, ...)`:
// the production row fixes its application context to `KCP-MANIFEST-SIG-V1`,
// but many of these 26 vectors deliberately exercise OTHER contexts (empty,
// a different string, the primitive-vs-application-context confusion) to
// prove the construction's context handling is correct independent of what
// any one row happens to configure (design-v1.md §1.8: "the construction
// function under test takes the application context as a parameter while
// the production row fixes it").
//
// Skipped on a runtime where this construction's self-test fails (Node <
// 24.8): running these 26 real-cryptography vectors there would not test
// anything — `verifyCandidate`'s own capability gate (and
// test/verify-vectors.test.ts's `expect_if_unsupported` vectors) already
// cover "what happens when this row is unsupported" on exactly such a
// runtime. This file is about whether the construction is CORRECT when it
// does run.

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REGISTRY, findRow, isAlgorithmImplemented, verifyRfc10073MldsaEd25519 } from "../src/signature-registry.js";

const VECTOR_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "vectors",
  "signature",
  "ml-dsa-65-ed25519.json"
);

interface MldsaVector {
  name: string;
  algorithm: string;
  construction: string;
  context_b64: string;
  message_b64: string;
  public_key: string;
  signature: string;
  expect: "valid" | "invalid";
  source: string;
}

interface MldsaFixture {
  vectors: MldsaVector[];
}

const fixture: MldsaFixture = JSON.parse(readFileSync(VECTOR_PATH, "utf8"));
const row = findRow(REGISTRY, "ML-DSA-65-Ed25519");
const implemented = isAlgorithmImplemented("ML-DSA-65-Ed25519");

describe.skipIf(!implemented)(
  "ML-DSA-65-Ed25519 / rfc10073-mldsa-ed25519 construction vectors — vectors/signature/ml-dsa-65-ed25519.json",
  () => {
    it("the row is registered", () => {
      expect(row).toBeDefined();
    });

    it("ships the full 26-vector corpus", () => {
      expect(fixture.vectors.length).toBe(26);
    });

    for (const v of fixture.vectors) {
      it(`${v.name} (${v.expect}): ${v.source}`, () => {
        const publicKey = Buffer.from(v.public_key, "base64");
        const signature = Buffer.from(v.signature, "base64");
        const message = Buffer.from(v.message_b64, "base64");
        const context = Buffer.from(v.context_b64, "base64").toString("ascii");
        const verified = verifyRfc10073MldsaEd25519(row!, publicKey, signature, message, context);
        expect(verified).toBe(v.expect === "valid");
      });
    }

    // Task-level mutation testing, independent of (and in addition to) the
    // 26 vendored vectors above: flip one bit in ONLY the ML-DSA component
    // of a REAL, currently-valid composite signature and confirm it fails;
    // flip one bit in ONLY the Ed25519 component and confirm it fails;
    // confirm the unmutated signature verifies — proving AND, not OR,
    // independently of whether the vendored corpus happens to cover it.
    describe("AND-semantics mutation testing (component isolation, not just the vendored vectors)", () => {
      const valid = fixture.vectors.find((v) => v.name === "kcp-valid")!;
      const publicKey = Buffer.from(valid.public_key, "base64");
      const message = Buffer.from(valid.message_b64, "base64");
      const context = Buffer.from(valid.context_b64, "base64").toString("ascii");
      const signature = Buffer.from(valid.signature, "base64");
      const MLDSA_SIG_LEN = (row!.params as { mldsa_signature_len: number }).mldsa_signature_len; // 3309

      function flipBit(buf: Buffer, byteOffset: number): Buffer {
        const out = Buffer.from(buf);
        out[byteOffset] ^= 0x01;
        return out;
      }

      it("the unmutated signature verifies (control)", () => {
        expect(verifyRfc10073MldsaEd25519(row!, publicKey, signature, message, context)).toBe(true);
      });

      it("one flipped bit in ONLY the ML-DSA component (byte 0, well inside the first 3309 bytes) fails", () => {
        const mutated = flipBit(signature, 0);
        expect(mutated.subarray(MLDSA_SIG_LEN).equals(signature.subarray(MLDSA_SIG_LEN))).toBe(true); // Ed25519 half untouched
        expect(verifyRfc10073MldsaEd25519(row!, publicKey, mutated, message, context)).toBe(false);
      });

      it("one flipped bit in ONLY the Ed25519 component (the signature's last byte) fails", () => {
        const mutated = flipBit(signature, signature.length - 1);
        expect(mutated.subarray(0, MLDSA_SIG_LEN).equals(signature.subarray(0, MLDSA_SIG_LEN))).toBe(true); // ML-DSA half untouched
        expect(verifyRfc10073MldsaEd25519(row!, publicKey, mutated, message, context)).toBe(false);
      });
    });
  }
);

describe("ML-DSA-65-Ed25519 capability on this runtime", () => {
  it(`is reported as ${implemented ? "" : "NOT "}implemented (Node ${process.version})`, () => {
    // Documents, rather than asserts a fixed answer: this is the one fact
    // that genuinely varies by runtime (RFC-0033 §4.5; design-v1.md §3).
    // CI's two Node-version jobs each pin opposite values of `implemented`
    // by running on different runtimes, not by changing this assertion.
    expect(typeof implemented).toBe("boolean");
  });
});
