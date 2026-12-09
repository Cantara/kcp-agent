#!/usr/bin/env node
// Scheduled sync check for the vendored signature conformance corpus
// (.claude/pqc-design/design-v1.md §2, Decision D4 "Controls that make A
// safe"). Runs in a scheduled workflow, NEVER in PR CI, so an upstream
// change surfaces as a notification instead of breaking an unrelated PR.
//
// Two independent checks, both against vectors/signature/PROVENANCE.json:
//
//   1. Does the PINNED TAG still produce the exact bytes we vendored?
//      Requires network (clones the tag). Tags should never move, so this
//      failing means either a corrupted/hand-edited local copy (which
//      test/signature-corpus-provenance.test.ts already catches with no
//      network) or something wrong upstream — either way, a loud failure.
//   2. Has upstream `main` moved PAST the pinned tag? (new rows / files we
//      don't have yet.) Requires network (one `git ls-remote`, no clone).
//      Informational only — never fails the check on its own.
//
// Usage: node scripts/sync-signature-corpus.mjs --check

import { execFileSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROVENANCE_PATH = path.join(ROOT, "vectors", "signature", "PROVENANCE.json");

function sha256(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function main() {
  if (!process.argv.includes("--check")) {
    console.error("usage: node scripts/sync-signature-corpus.mjs --check");
    process.exit(2);
  }

  /** @type {{upstream_repo: string, upstream_tag: string, upstream_commit: string, files: Record<string, {source: string, sha256: string}>}} */
  const provenance = JSON.parse(readFileSync(PROVENANCE_PATH, "utf8"));
  const scratch = mkdtempSync(path.join(tmpdir(), "kcp-signature-sync-"));
  const failures = [];

  try {
    execFileSync(
      "git",
      ["clone", "--quiet", "--depth", "1", "--branch", provenance.upstream_tag, provenance.upstream_repo, scratch],
      { stdio: "inherit" }
    );

    // Check 1: the pinned tag still produces the bytes we vendored, and our
    // local copy still matches both.
    for (const [vendoredRelPath, entry] of Object.entries(provenance.files)) {
      const upstreamPath = path.join(scratch, entry.source);
      const vendoredPath = path.join(ROOT, "vectors", "signature", vendoredRelPath);
      const upstreamHash = sha256(upstreamPath);
      const vendoredHash = sha256(vendoredPath);
      if (upstreamHash !== entry.sha256) {
        failures.push(
          `pinned tag ${provenance.upstream_tag}'s ${entry.source} now hashes to ${upstreamHash}, ` +
            `not the recorded ${entry.sha256} — a tag should never move; investigate before trusting ` +
            `anything else here`
        );
      }
      if (vendoredHash !== entry.sha256) {
        failures.push(
          `vectors/signature/${vendoredRelPath} hashes to ${vendoredHash}, not PROVENANCE.json's recorded ` +
            `${entry.sha256} (upstream tag hashes to ${upstreamHash}) — the local copy was edited by hand`
        );
      }
    }

    // Check 2: informational only. Has upstream main moved past the pin?
    const lsRemote = execFileSync("git", ["ls-remote", provenance.upstream_repo, "refs/heads/main"], {
      encoding: "utf8",
    });
    const mainHead = lsRemote.split(/\s+/)[0];
    if (mainHead && mainHead !== provenance.upstream_commit) {
      console.log(
        `notice: upstream main (${mainHead}) has moved past the pinned tag ${provenance.upstream_tag} ` +
          `(${provenance.upstream_commit}) — review conformance/registry/signature-algorithms.json for new ` +
          `rows before the next port`
      );
    } else {
      console.log(`upstream main is unchanged since ${provenance.upstream_tag}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  if (failures.length > 0) {
    console.error("signature corpus sync check FAILED:");
    for (const f of failures) console.error(`  - ${f}`);
    process.exit(1);
  }
  console.log("signature corpus sync check passed: vendored files match the pinned upstream tag byte-for-byte.");
}

main();
