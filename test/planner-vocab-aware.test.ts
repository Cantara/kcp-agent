import { describe, expect, it } from "vitest";
import { plan, scoreUnit, computeIdentifierShapeFractions } from "../src/planner.js";

const unit = (overrides: Record<string, unknown> = {}) => ({
  id: "guide",
  path: "docs/guide.md",
  intent: "Delivery procedure",
  audience: ["agent"],
  triggers: [] as string[],
  ...overrides,
});

const manifest = (units: ReturnType<typeof unit>[]) => ({
  project: "vocab-aware",
  version: "1.0.0",
  units,
  manifests: [],
});

describe("vocab-aware identifier-shape dampening (proposal #171 follow-up)", () => {
  it("computeIdentifierShapeFractions: camelCase/PascalCase/snake_case score near 1, plain words near 0", () => {
    const units = [
      unit({ id: "a", intent: "Uses HttpTaskExecutor and daemon_runner internally", triggers: [] }),
      unit({ id: "b", intent: "A different HttpTaskExecutor mention and daemon_runner again", triggers: [] }),
      unit({ id: "c", intent: "Reads and writes to stdio directly", triggers: ["stdio"] }),
    ];
    const frac = computeIdentifierShapeFractions(units);
    expect(frac.get("httptaskexecutor")).toBe(1); // only ever occurs identifier-shaped
    expect(frac.get("daemon_runner")).toBe(1);
    expect(frac.get("stdio")).toBe(0); // never identifier-shaped
  });

  it("requires rarityWeighted to have any effect — vocabAware alone (without rarity) changes nothing", () => {
    const units = [
      unit({ id: "target", intent: "Reads stdio directly", triggers: ["stdio"] }),
      unit({ id: "noisy", intent: "Uses HttpTaskExecutor internally", triggers: ["httptaskexecutor"] }),
    ];
    const m = manifest(units);
    const a = plan(m, "stdio httptaskexecutor", { vocabAware: true }); // no rarityWeighted
    const b = plan(m, "stdio httptaskexecutor", {});
    expect(a).toEqual(b);
  });

  it("with rarity+vocabAware, an identifier-shaped term contributes less than a plain-word term of equal df", () => {
    const units = [
      unit({ id: "a", intent: "irrelevant one", triggers: ["HttpTaskExecutor"] }),
      unit({ id: "b", intent: "irrelevant two", triggers: ["HttpTaskExecutor"] }), // df=2 for the identifier
      unit({ id: "c", intent: "irrelevant three", triggers: ["stdio"] }),
      unit({ id: "d", intent: "irrelevant four", triggers: ["stdio"] }), // df=2 for stdio too — equal rarity
    ];
    const rarity = {
      df: new Map([["httptaskexecutor", 2], ["stdio", 2]]),
      totalUnits: 4,
      identifierShapeFraction: computeIdentifierShapeFractions(units),
    };
    const idScore = scoreUnit(units[0], ["httptaskexecutor"], rarity).score;
    const wordScore = scoreUnit(units[2], ["stdio"], rarity).score;
    expect(wordScore).toBeGreaterThan(idScore); // same df, but identifier-shaped is dampened
  });

  it("never excludes a candidate outright (unlike coordinationMatch) — dampening floors at 0.3x, never 0", () => {
    const units = [unit({ id: "all-identifier", intent: "ThisIsAllCamelCase_and_snake", triggers: ["camelcasetoken"] })];
    const rarity = {
      df: new Map([["camelcasetoken", 1]]),
      totalUnits: 1,
      identifierShapeFraction: new Map([["camelcasetoken", 1.0]]), // maximally identifier-shaped
    };
    const scored = scoreUnit(units[0], ["camelcasetoken"], rarity);
    expect(scored.score).toBeGreaterThan(0); // dampened heavily, but never zero/excluded
  });

  it("vocabAware is false by default and requires an explicit rarityWeighted+vocabAware combination to change anything", () => {
    const units = [unit({ id: "a", intent: "stdio access", triggers: ["stdio"] })];
    const m = manifest(units);
    const a = plan(m, "stdio", {});
    const b = plan(m, "stdio", { vocabAware: false });
    expect(a).toEqual(b);
  });
});
