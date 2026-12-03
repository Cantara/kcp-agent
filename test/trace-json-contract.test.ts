// The `plan --trace --json` consumer contract, driven through the shipping CLI with no
// mocks. Downstream tools parse this output mechanically, so the shape is pinned here
// rather than inferred from trace(): stdout is exactly one JSON object; `units` is an
// array of `{ id: string, path: string, gates: [{ gate: string, passed: boolean,
// detail?: string }] }`; warnings travel inside `plan.warnings`; errors go to stderr
// with a non-zero exit and nothing on stdout.
//
// It also pins the term attribution #153 shares between plan and trace: the trace's
// relevance / not_for gate details carry the same exact terms as the embedded plan's
// reasons. The vector projection (`expect`) cannot express that — it has no reasons.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "dist", "cli.js");
const VECTOR = JSON.parse(readFileSync(path.join(ROOT, "vectors", "not-for-advisory-vs-strict.json"), "utf8"));

let dir: string;
let manifest: string;

beforeAll(() => {
  if (!existsSync(CLI)) {
    execFileSync("npm", ["run", "build"], { cwd: ROOT, stdio: "inherit" });
  }
  dir = mkdtempSync(path.join(os.tmpdir(), "kcp-trace-json-"));
  manifest = path.join(dir, "knowledge.yaml");
  writeFileSync(manifest, VECTOR.manifest);
}, 120_000);

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function traceJson(...extra: string[]) {
  return spawnSync(
    "node",
    [CLI, "plan", VECTOR.task, "--manifest", manifest, "--trace", "--json", "--as-of", VECTOR.options.asOf, ...extra],
    { encoding: "utf8", cwd: ROOT },
  );
}

describe("plan --trace --json — the consumer contract", () => {
  it("writes exactly one JSON object to stdout, nothing to stderr, and exits 0", () => {
    const r = traceJson();
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe("");
    const t = JSON.parse(r.stdout); // throws if anything but one JSON value is on stdout
    expect(t !== null && typeof t === "object" && !Array.isArray(t)).toBe(true);
    expect(t.kind).toBe("trace");
    expect(t.schemaVersion).toBe(1);
  });

  it("every unit has a string id and path, and gates of { gate: string, passed: boolean, detail?: string }", () => {
    const t = JSON.parse(traceJson().stdout);
    expect(Array.isArray(t.units)).toBe(true);
    expect(t.units.map((u: { id: string }) => u.id)).toEqual(["clean-policy", "advisory-policy", "strict-policy"]);
    for (const u of t.units) {
      expect(typeof u.id).toBe("string");
      expect(typeof u.path).toBe("string");
      expect(Array.isArray(u.gates)).toBe(true);
      expect(u.gates.length).toBeGreaterThan(0);
      for (const g of u.gates) {
        expect(g !== null && typeof g === "object" && !Array.isArray(g)).toBe(true);
        expect(typeof g.gate).toBe("string");
        expect(typeof g.passed).toBe("boolean");
        if ("detail" in g) expect(typeof g.detail).toBe("string");
      }
    }
  });

  it("carries warnings inside plan.warnings, not on stdout or stderr", () => {
    const r = traceJson("--max-units", "1");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).toBe("");
    const t = JSON.parse(r.stdout);
    expect(t.plan.warnings).toEqual(["1 relevant unit(s) beyond maxUnits=1 not selected"]);
    expect("warnings" in t).toBe(false);
  });

  it("reports an error on stderr with a non-zero exit and an empty stdout", () => {
    const r = spawnSync(
      "node",
      [CLI, "plan", VECTOR.task, "--manifest", path.join(dir, "missing.yaml"), "--trace", "--json"],
      { encoding: "utf8", cwd: ROOT },
    );
    expect(r.status).not.toBe(0);
    expect(r.stdout).toBe("");
    expect(r.stderr).toMatch(/^kcp-agent: /);
  });

  it("exposes the same exact-term attribution in the trace gates and the embedded plan (#153)", () => {
    const t = JSON.parse(traceJson().stdout);
    const unit = (id: string) => t.units.find((u: { id: string }) => u.id === id);
    const gate = (id: string, name: string) => unit(id).gates.find((g: { gate: string }) => g.gate === name);
    const planned = (id: string) => t.plan.selected.find((u: { id: string }) => u.id === id);

    const attribution = 'intent matches 1 term(s): ["gdpr"]; triggers match 1 term(s): ["gdpr"]';
    const demotion = `not_for advisory match 'medical advice' (matched term(s): ["medical","advice"]); score demoted from 7 to 3`;

    // clean unit: the relevance detail is the plan's reasons, joined
    expect(planned("clean-policy").reasons.join("; ")).toBe(attribution);
    expect(gate("clean-policy", "relevance")).toEqual({ gate: "relevance", passed: true, detail: `score 7: ${attribution}` });
    expect(gate("clean-policy", "not_for")).toEqual({ gate: "not_for", passed: true, detail: "no not_for declarations" });
    expect("caution" in unit("clean-policy")).toBe(false);

    // advisory unit: relevance shows the positive score, not_for the demotion — the plan's last reason
    expect(planned("advisory-policy").reasons).toEqual([...attribution.split("; "), demotion]);
    expect(gate("advisory-policy", "relevance").detail).toBe(`score 7: ${attribution}`);
    expect(gate("advisory-policy", "not_for")).toEqual({ gate: "not_for", passed: true, detail: demotion });
    expect(unit("advisory-policy").score).toBe(3);
    expect(planned("advisory-policy").score).toBe(3);
    expect(unit("advisory-policy").caution).toBe("not_for match: 'medical advice'");
    expect(planned("advisory-policy").caution).toBe("not_for match: 'medical advice'");

    // strict unit: scored, then rejected by not_for with the plan's skip sentence
    const strict = unit("strict-policy");
    expect(strict.gates.map((g: { gate: string }) => g.gate)).toEqual(["audience", "relevance", "not_for"]);
    expect(strict.rejectedBy).toBe("not_for");
    expect(gate("strict-policy", "relevance").detail).toBe(`score 7: ${attribution}`);
    expect(gate("strict-policy", "not_for")).toEqual({
      gate: "not_for",
      passed: false,
      detail: "not_for declares it does not serve 'medical advice'",
    });
    expect(t.plan.skipped).toEqual([{ id: "strict-policy", reason: "not_for declares it does not serve 'medical advice'" }]);
  });
});
