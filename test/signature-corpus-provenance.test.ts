// Local (no network) proof that vectors/signature/ has not been hand-edited
// since it was vendored (pqc-design/design-v1.md §2, Decision D4 "Controls
// that make A safe"). The network-requiring half of that control — whether
// the pinned upstream tag has moved, or upstream `main` has new rows — is
// scripts/sync-signature-corpus.mjs --check, run on a schedule, never in PR
// CI (so an upstream change surfaces as a notification instead of breaking
// an unrelated PR).

import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(ROOT, "vectors", "signature");

function sha256(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

interface Provenance {
  upstream_repo: string;
  upstream_tag: string;
  upstream_commit: string;
  files: Record<string, { source: string; sha256: string }>;
}

const provenance: Provenance = JSON.parse(readFileSync(path.join(DIR, "PROVENANCE.json"), "utf8"));

describe("vectors/signature/ matches PROVENANCE.json byte-for-byte", () => {
  it("records at least the five files Port 1 vendors", () => {
    expect(Object.keys(provenance.files).length).toBeGreaterThanOrEqual(5);
  });

  it("names a real upstream tag and a 40-character commit SHA", () => {
    expect(provenance.upstream_tag).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(provenance.upstream_commit).toMatch(/^[0-9a-f]{40}$/);
  });

  for (const [relPath, entry] of Object.entries(provenance.files)) {
    it(`${relPath} hashes to its recorded SHA-256 (not hand-edited)`, () => {
      const hash = sha256(path.join(DIR, relPath));
      expect(hash).toBe(entry.sha256);
    });
  }
});
