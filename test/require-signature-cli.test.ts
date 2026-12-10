// `--require-signature` and `--require-signature=quantum-safe` through the real
// CLI binary (pqc-design/design-v1.md §4, Port 6) — the wiring, not just the
// policy function (test/require-signature-vectors.test.ts covers that).
//
// The same four scenarios, on the same committed examples, are driven through
// the Rust binary in rust/kcp-planner/tests/cli_require_signature_conformance.rs:
//   (a) classical-only verified manifest + quantum-safe  -> refused, by name
//   (b) hybrid-verified manifest + quantum-safe          -> accepted
//   (c) bare --require-signature on both                 -> unchanged
//   (d) unsigned / invalid manifest + quantum-safe       -> refused as before

import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isAlgorithmImplemented } from "../src/signature-registry.js";
import { InvalidOptionValueError, parseArgs } from "../src/args.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const SEALED = path.join(ROOT, "examples", "sealed"); // EdDSA only
const SEALED_HYBRID = path.join(ROOT, "examples", "sealed-hybrid"); // EdDSA top level + ML-DSA-65-Ed25519 additional
const UNSIGNED = path.join(ROOT, "examples", "fjordwire");
const TAMPERED = path.join(ROOT, "examples", "governed-skills", "knowledge.tampered.yaml");
const HYBRID = isAlgorithmImplemented("ML-DSA-65-Ed25519"); // Node >= 24.8

/** The hybrid public key carried by the example's additional signature. */
function hybridKey(): string {
  const envelope = JSON.parse(readFileSync(path.join(SEALED_HYBRID, "knowledge.yaml.sig"), "utf8"));
  const additional = envelope.additional_signatures[0];
  expect(additional.algorithm).toBe("ML-DSA-65-Ed25519");
  return additional.public_key;
}

beforeAll(() => {
  if (!existsSync(CLI)) execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "inherit" });
}, 120_000);

function plan(manifest: string, ...extra: string[]) {
  return spawnSync("node", [CLI, "plan", "task", "--manifest", manifest, "--json", ...extra], { encoding: "utf8", cwd: ROOT });
}
const signature = (r: { stdout: string }) => JSON.parse(r.stdout).signature;

describe("(a) a classical-only verified manifest does not satisfy --require-signature=quantum-safe", () => {
  it("is refused with a message naming the algorithm it did verify with", () => {
    const r = plan(SEALED, "--require-signature=quantum-safe");
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("quantum-safe signature required but the manifest verified with EdDSA, which is not quantum-safe");
  });

  it("pinning the (correct) Ed25519 key does not change that", () => {
    const key = JSON.parse(readFileSync(path.join(SEALED, "knowledge.yaml.sig"), "utf8")).public_key;
    const r = plan(SEALED, "--trust-key", key, "--require-signature=quantum-safe");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("verified with EdDSA, which is not quantum-safe");
  });

  it("a dual-signed manifest WITHOUT a pinned hybrid key is refused too (RFC-0033 R3): its classical signature determines the result", () => {
    const r = plan(SEALED_HYBRID, "--require-signature=quantum-safe");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("verified with EdDSA, which is not quantum-safe");
  });
});

describe("(b) a hybrid-verified manifest satisfies --require-signature=quantum-safe", () => {
  it.runIf(HYBRID)("the dual-signed example with its hybrid key pinned is accepted and reported quantum-safe", () => {
    const r = plan(SEALED_HYBRID, "--trust-key", hybridKey(), "--require-signature=quantum-safe");
    expect(r.status, r.stderr).toBe(0);
    expect(signature(r)).toMatchObject({ status: "verified", algorithm: "ML-DSA-65-Ed25519", quantumSafe: true });
  });

  it.runIf(!HYBRID)("on a runtime without ML-DSA the same command fails closed (unverifiable), never open", () => {
    const r = plan(SEALED_HYBRID, "--trust-key", hybridKey(), "--require-signature=quantum-safe");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("quantum-safe signature required but unverifiable");
  });
});

describe("(c) the bare --require-signature is unchanged", () => {
  it("accepts a classical-only verified manifest", () => {
    const r = plan(SEALED, "--require-signature");
    expect(r.status, r.stderr).toBe(0);
    expect(signature(r).status).toBe("verified");
  });

  it("accepts the dual-signed manifest on its classical signature", () => {
    const r = plan(SEALED_HYBRID, "--require-signature");
    expect(r.status, r.stderr).toBe(0);
    expect(signature(r)).toMatchObject({ status: "verified", algorithm: "EdDSA", quantumSafe: false });
  });

  it.runIf(HYBRID)("accepts a hybrid-verified manifest", () => {
    const r = plan(SEALED_HYBRID, "--trust-key", hybridKey(), "--require-signature");
    expect(r.status, r.stderr).toBe(0);
    expect(signature(r)).toMatchObject({ status: "verified", quantumSafe: true });
  });

  it("refuses an unsigned manifest with the same message as before", () => {
    const r = plan(UNSIGNED, "--require-signature");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("signature required but unsigned: manifest declares no signature");
    expect(r.stderr).not.toContain("quantum-safe");
  });

  it("--require-signature=verified is the bare flag spelled out", () => {
    expect(plan(SEALED, "--require-signature=verified").status).toBe(0);
    expect(plan(UNSIGNED, "--require-signature=verified").stderr).toContain("signature required but unsigned");
    expect(parseArgs(["plan", "--require-signature=verified"]).requireSignature).toBe(true);
  });

  it("the bare flag still does not swallow the next argument", () => {
    const a = parseArgs(["plan", "--require-signature", "quantum-safe", "--manifest", "m"]);
    expect(a.requireSignature).toBe(true);
    expect(a.task).toBe("quantum-safe");
  });

  it("without any --require-signature nothing is required (an unsigned manifest still plans)", () => {
    expect(parseArgs(["plan"]).requireSignature).toBe(false);
    expect(plan(UNSIGNED).status).toBe(0);
  });
});

describe("(d) unsigned and invalid manifests fail --require-signature=quantum-safe as before", () => {
  it("unsigned", () => {
    const r = plan(UNSIGNED, "--require-signature=quantum-safe");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("quantum-safe signature required but unsigned: manifest declares no signature");
  });

  it("invalid (tampered bytes): the existing 'signature invalid' refusal, with or without the flag", () => {
    const without = plan(TAMPERED);
    const withFlag = plan(TAMPERED, "--require-signature=quantum-safe");
    expect(without.status).toBe(1);
    expect(withFlag.status).toBe(1);
    expect(withFlag.stderr).toContain("signature invalid:");
    expect(withFlag.stderr).toBe(without.stderr);
  });

  it("a wrong pinned key is still invalid, not merely 'not quantum-safe'", () => {
    const r = plan(SEALED, "--trust-key", "0boPh4gTKW/HJYdcKlUtvEP4IAl/XPhzMLsEAzxu2Og=", "--require-signature=quantum-safe");
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("signature invalid:");
  });
});

describe("the flag's value is validated", () => {
  it("an unknown level is a usage error (exit 2), never a silent fallback to a weaker requirement", () => {
    const r = plan(SEALED, "--require-signature=quantum");
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("Invalid option: --require-signature=quantum (expected one of: verified, quantum-safe)");
    expect(() => parseArgs(["plan", "--require-signature="])).toThrow(InvalidOptionValueError);
  });

  it("parses to the level", () => {
    expect(parseArgs(["plan", "--require-signature=quantum-safe"]).requireSignature).toBe("quantum-safe");
  });
});
