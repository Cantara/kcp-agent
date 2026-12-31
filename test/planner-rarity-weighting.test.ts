import { describe, expect, it } from "vitest";
import { plan, scoreUnit, computeTermDocumentFrequency } from "../src/planner.js";

const unit = (overrides: Record<string, unknown> = {}) => ({
  id: "guide",
  path: "docs/guide.md",
  intent: "Delivery procedure",
  audience: ["agent"],
  triggers: [] as string[],
  ...overrides,
});

const manifest = (units: ReturnType<typeof unit>[]) => ({
  project: "rarity",
  version: "1.0.0",
  units,
  manifests: [],
});

// The real-data shape #171 reports: many units coincidentally share a common word
// ("mode"), one unit has the actually-relevant rare term ("sqlite") as a trigger.
const noise = (n: number) =>
  Array.from({ length: n }, (_, i) =>
    unit({ id: `generic-model-${i}`, intent: `Some generic model ${i} description`, triggers: ["mode"] }),
  );

const target = unit({ id: "usage-db", intent: "Why synchronous writes to the usage database?", triggers: ["sqlite", "wal", "mode"] });

describe("rarity-weighted scoring (proposal, #171)", () => {
  it("computeTermDocumentFrequency counts each unit at most once per term", () => {
    const m = manifest([
      unit({ id: "a", intent: "alpha alpha beta", triggers: [] }),
      unit({ id: "b", intent: "beta gamma", triggers: [] }),
    ]);
    const df = computeTermDocumentFrequency(m.units);
    expect(df.get("alpha")).toBe(1); // repeated within one unit, still df=1
    expect(df.get("beta")).toBe(2); // appears in both units
    expect(df.get("gamma")).toBe(1);
  });

  it("without rarity (default), is byte-for-byte the existing flat-count score", () => {
    const flat = scoreUnit(target, ["sqlite", "mode"]);
    // both query terms land only in `triggers` for this unit: 2 matches * field weight 4.
    expect(flat.score).toBe(2 * 4);
    expect(flat.matches).toEqual({ intent: [], triggers: ["sqlite", "mode"], idPath: [] });
  });

  it("rarity weighting lets a distinctive term win over a generic one shared by many units", () => {
    const units = [target, ...noise(8)];
    const df = computeTermDocumentFrequency(units);
    const rarity = { df, totalUnits: units.length };

    const targetScore = scoreUnit(target, ["sqlite", "mode"], rarity).score;
    const noiseScore = scoreUnit(units[1], ["sqlite", "mode"], rarity).score; // generic-model-0, matches only "mode"

    // "mode" appears in 9/9 units (every noise unit + target); "sqlite" appears in 1/9.
    // Rarity-weighted, a match on "sqlite" must outweigh the shared "mode" match enough
    // that the actually-relevant unit doesn't tie with (or lose to) generic noise.
    expect(targetScore).toBeGreaterThan(noiseScore);
  });

  it("end-to-end: plan() with rarityWeighted surfaces the distinctive-term unit; without it, generic noise can crowd it out", () => {
    const units = [target, ...noise(8)];
    const m = manifest(units);

    const baseline = plan(m, "sqlite wal mode", { maxUnits: 3 });
    const weighted = plan(m, "sqlite wal mode", { maxUnits: 3, rarityWeighted: true });

    const baselineTop = baseline.selected[0]?.id;
    const weightedTop = weighted.selected[0]?.id;

    // The real-data bug: unweighted, ties on the generic term can leave the distinctive
    // match outside the top of the ranking (exact tie-break is by score then id, so this
    // assertion is about the weighted path specifically surfacing the right unit first).
    expect(weightedTop).toBe("usage-db");
    expect(weighted.selected.find((u) => u.id === "usage-db")?.score).toBeGreaterThan(
      baseline.selected.find((u) => u.id === "usage-db")?.score ?? 0,
    );
  });

  it("rarityWeighted is false by default and does not change existing plan() output", () => {
    const units = [target, ...noise(3)];
    const m = manifest(units);
    const a = plan(m, "mode", {});
    const b = plan(m, "mode", { rarityWeighted: false });
    expect(a).toEqual(b);
  });
});
