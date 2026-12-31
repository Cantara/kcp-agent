import { describe, expect, it } from "vitest";
import { plan, scoreUnit } from "../src/planner.js";

const unit = (overrides: Record<string, unknown> = {}) => ({
  id: "guide",
  path: "docs/guide.md",
  intent: "Delivery procedure",
  audience: ["agent"],
  triggers: [] as string[],
  ...overrides,
});

const manifest = (units: ReturnType<typeof unit>[]) => ({
  project: "coordination",
  version: "1.0.0",
  units,
  manifests: [],
});

const target = unit({ id: "usage-db", intent: "Why synchronous writes to the usage database?", triggers: ["sqlite", "wal", "mode"] });
const noise = (n: number) =>
  Array.from({ length: n }, (_, i) => unit({ id: `generic-model-${i}`, intent: `Some generic model ${i}`, triggers: ["mode"] }));

describe("coordination-match (proposal, #171)", () => {
  it("without coordination (default), a single-term match is scored, not excluded", () => {
    const flat = scoreUnit(noise(1)[0], ["sqlite", "wal", "mode"]);
    expect(flat.score).toBeGreaterThan(0);
  });

  it("with coordination, a unit matching only 1 of 3 query terms is excluded outright", () => {
    const n = noise(1)[0];
    const scored = scoreUnit(n, ["sqlite", "wal", "mode"], undefined, true);
    expect(scored.score).toBe(0);
    expect(scored.reasons.some((r) => r.includes("coordination") && r.includes("excluded"))).toBe(true);
  });

  it("a unit matching all distinct query terms keeps its full score (coordination factor 1.0)", () => {
    const scored = scoreUnit(target, ["sqlite", "wal", "mode"], undefined, true);
    const flat = scoreUnit(target, ["sqlite", "wal", "mode"]);
    expect(scored.score).toBe(flat.score); // 3/3 matched -> factor 1.0, no change
  });

  it("a <=2-term query requires ALL terms matched (no partial credit)", () => {
    const partial = unit({ id: "partial", intent: "irrelevant", triggers: ["sqlite"] }); // matches 1 of 2
    const scored = scoreUnit(partial, ["sqlite", "wal"], undefined, true);
    expect(scored.score).toBe(0);
  });

  it("end-to-end: plan() with coordinationMatch excludes the 'mode'-only noise units entirely", () => {
    const units = [target, ...noise(8)];
    const m = manifest(units);
    const weighted = plan(m, "sqlite wal mode", { maxUnits: 10, coordinationMatch: true });
    const ids = weighted.selected.map((u) => u.id);
    expect(ids).toEqual(["usage-db"]); // all 8 noise units excluded outright, not just down-ranked
  });

  it("coordinationMatch is false by default and does not change existing plan() output", () => {
    const units = [target, ...noise(3)];
    const m = manifest(units);
    const a = plan(m, "mode", {});
    const b = plan(m, "mode", { coordinationMatch: false });
    expect(a).toEqual(b);
  });

  it("composes with rarityWeighted (both opt-in flags can be set together)", () => {
    const units = [target, ...noise(8)];
    const m = manifest(units);
    const combined = plan(m, "sqlite wal mode", { maxUnits: 10, coordinationMatch: true, rarityWeighted: true });
    expect(combined.selected.map((u) => u.id)).toEqual(["usage-db"]);
  });
});
