# kcp-planner (Java)

The deterministic KCP planner for the JVM — a Java port of the [kcp-agent](../../)
reference core, validated against the shared conformance vectors.

> *"The planner as a dependency, not a sidecar."*

Given a `knowledge.yaml` manifest and a task, `KcpPlanner.plan` produces an
inspectable **load plan**: which units to load and in what order, which to skip and
exactly why, how sub-manifests are selected across the federation, and what the whole
thing costs. No LLM, no I/O in the core — pure, auditable computation. It is the same
deterministic planner as the TypeScript reference and the [Rust port](../../rust/kcp-planner),
proven identical by reproducing every vector in [`vectors/`](../../vectors).

## Coordinates

```xml
<dependency>
  <groupId>no.cantara.kcp</groupId>
  <artifactId>kcp-planner</artifactId>
  <version>0.16.0</version>
</dependency>
```

Java 17+. One runtime dependency (SnakeYAML Engine, YAML 1.2). JPMS module
`no.cantara.kcp.planner`.

## Usage

```java
import no.cantara.kcp.planner.*;
import no.cantara.kcp.planner.model.Manifest;

Manifest manifest = ManifestParser.parse(yamlText, "knowledge.yaml");

// Simplest form — default capabilities (role "agent", free payment).
AgentPlan plan = KcpPlanner.plan(manifest, "how do I deploy to production?");

// With options.
AgentPlan plan = KcpPlanner.plan(manifest, "setup CI", PlanOptions.builder()
    .role("developer")
    .maxUnits(10)
    .strict(true)
    .budget(0.05, "USDC")
    .contextBudget(4000)
    .build());

for (PlannedUnit u : plan.selected()) {
    System.out.println(u.id() + "  score=" + u.score() + "  " + u.reasons());
}
for (SkippedUnit s : plan.skipped()) {
    System.out.println("skip " + s.id() + ": " + s.reason());
}
```

`AgentPlan` is a pure data record — the auditable artifact you can read *before* any
content is loaded or any request is paid for.

## The gate cascade

Each unit runs the same 13 gates, in order; the first that fails skips the unit with a
verbatim, human-readable reason (the "every decision is a sentence" contract):

1. `audience` — role-based filtering
2. `relevance` — exact whole-token term scoring (intent ×3, triggers ×4, id/path ×2 per
   distinct task term; no stemming or substring matching — the reasons name the terms)
3. `not_for` — negative routing, also by exact token. Advisory by default: the unit stays
   selected with its score halved (floor, minimum 1) and a `caution`; with
   `not_for_strict: true` it is skipped
4. `temporal` — `valid_from` / `valid_until` date gating
5. `deprecated`
6. `supersession` — `superseded_by` with an active-successor check (spec §4.22)
7. `attestation` — trust-layer gating
8. `payment` — economic affordability
9. `access` — credential requirements
10. `strict` — fail-closed mode
11. `max_units` — greedy cap
12. `money_budget` — spend ceiling
13. `context_budget` — token ceiling

Currency arithmetic uses `BigDecimal`; token arithmetic is integer.

## Trace & diff

`KcpPlanner.trace` makes the reasoning transparent — it produces the canonical plan
and then annotates every unit with a structured verdict for each gate it was
evaluated against (the trace is a read, not a fork):

```java
DecisionTrace t = KcpPlanner.trace(manifest, "deploy to production");
for (UnitTrace u : t.units()) {
    System.out.println(u.id() + " → " + u.outcome()
        + (u.rejectedBy() != null ? " (rejected by " + u.rejectedBy().wire() + ")" : ""));
}
t.gateSummary().forEach(g ->
    System.out.println(g.gate().wire() + ": " + g.passed() + " passed, " + g.failed() + " failed"));
```

`KcpPlanner.diffPlans` compares two plan artifacts and reports what moved — units
that flipped selected/skipped, score changes, presence changes, budget/context
shifts, skip-reason changes, warning changes:

```java
PlanDiff d = KcpPlanner.diffPlans(planA, planB);
if (!d.identical()) {
    d.moves().forEach(m -> System.out.println(m.id() + ": " + m.direction()));
}
```

Both are pure. Because the planner is deterministic, every difference has a cause —
the diff names the symptoms; the trace explains them.

## MCP server

The planner is exposed to any MCP client (Claude Desktop, Claude Code, custom agents)
over stdio JSON-RPC 2.0 — newline-delimited framing, implemented directly, no SDK
dependency:

```bash
java -jar kcp-planner.jar          # reads JSON-RPC from stdin, writes to stdout
```

Five tools:

| Tool | What it does |
|---|---|
| `kcp_plan` | the inspectable load plan (with the manifest's SHA-256) |
| `kcp_trace` | the plan plus per-unit gate verdicts |
| `kcp_load` | the plan plus the *content* of load-eligible units (with `known`-unit session dedup) |
| `kcp_validate` | lint a knowledge.yaml — structural errors and navigation-weakening warnings |
| `kcp_replay` | cross-examine a saved plan artifact: re-fetch, compare sha256, re-plan, report drift |

`kcp_plan` and `kcp_trace` output is byte-for-byte identical to the TypeScript reference.
`McpServer.handleMessage` is a pure request → response function; the `initialize`
handshake, `tools/list`, and every `tools/call` are unit-tested.

## Network & signature verification

`ManifestClient` loads a manifest from a local path, a directory, or an `https://`
URL, computes the SHA-256 of the exact bytes, and can verify its Ed25519 signature:

```java
ManifestClient client = ManifestClient.builder()
    .timeout(Duration.ofSeconds(10))
    .build();                         // HTTPS-only to public hosts by default
LoadedManifest lm = client.load("https://example.com/knowledge.yaml", true /* verify */);
if (lm.signature() != null && !lm.signature().verified()) {
    throw new IllegalStateException("untrusted manifest: " + lm.signature().detail());
}
AgentPlan plan = KcpPlanner.plan(lm.manifest(), "how do I deploy?");
```

Every remote read funnels through an **SSRF guard** (`SsrfGuard`): cleartext `http://`
to remote hosts is refused, private / loopback / link-local / multicast addresses are
refused, and the host is resolved and every resolved address checked *before* the
connection — so a name that rebinds to `127.0.0.1` or `169.254.169.254` is refused.
Redirects are followed manually and re-checked at each hop; the response is bounded in
size and time. No external HTTP dependency — `java.net.http.HttpClient`.

`ManifestVerifier` verifies Ed25519 signatures (JDK-native) over the exact manifest
bytes, fail-closed: a present-but-wrong signature is always `invalid`; a signature that
can't be fetched is `unverifiable`, never silently downgraded to `unsigned`.

**Two known, deliberate differences from the TypeScript reference, one of them
Node-version-dependent.** There are fourteen byte encodings of the eight
small-order points on the Ed25519 curve. The JDK decodes public keys exactly
as RFC 8032 §5.1.3 requires, and so refuses six of the fourteen as
non-canonical: the four with `y >= p` (`y = p` and `y = p + 1`, with or
without the sign bit) and the two with `x = 0` and the sign bit set (`y = 1`
and `y = p - 1`). The other eight are canonical and decode fine, and a forged
(R small-order, S = 0) signature under any of them verifies under the JDK's
Ed25519, because the JDK applies no small-order-point check — on any Node
version, since it never asks Node anything. Rust's `ed25519-dalek` (non-strict
`verify`) applies no such check either, so it accepts all fourteen, a fixed
fact independent of Node.

What the TypeScript reference does with these fourteen depends on which Node
version built it:

- **Node < 24.19.0** applied no small-order check (OpenSSL's older EdDSA
  verification), so it accepted all fourteen — same as Rust, and same as Java
  for the eight canonical ones. The ORIGINAL version of this section (before
  this PR's final round) described exactly that Node, and so described a
  single six-key difference: Java rejects those six, the reference accepts
  all fourteen.
- **Node >= 24.19.0** ([nodejs/node#64026](https://github.com/nodejs/node/pull/64026),
  "crypto: reject small-order EdDSA points during verify", merged for Node
  v26.5.0 and backported to the v24.x LTS line) rejects ALL FOURTEEN at
  decode/validation time, canonical or not — a broader rule than RFC 8032
  §5.1.3's, independent of it. CI's `java-conformance` job's `actions/setup-node`
  step pins `node-version: 24`, which resolves to a current 24.x patch — every
  such patch released since mid-2026 is >= 24.19.0, so **the committed fixture
  is generated and live-replayed against the NEW behavior**, not the old one.
  This was found the hard way: the fixture committed earlier in this PR's
  review was generated on a developer machine running Node 24.14.1 (< 24.19.0)
  and recorded the OLD answer; CI's `actions/setup-node` installed 24.22.3 and
  the live-replay test (added specifically to catch exactly this kind of
  staleness) correctly flagged the mismatch. The fixture and this section were
  both corrected to the Node version CI actually runs.

So, on the Node version this fixture is pinned to, the picture is:

- The six non-canonical encodings: Java and the reference now **agree** —
  both `invalid`, byte for byte. The original difference has converged.
- The other eight canonical small-order encodings: a **new, opposite**
  difference. Java still reports `verified`; the reference now reports
  `invalid`. Java is now the lenient side here, not the reference — the
  reverse of the six-key case.

Neither is "fixed" toward the other on purpose. For the six: Java's outcome is
the fail-closed one, the affected encodings are never produced by a key
generator, each encodes a small-order point under which anyone can forge a
"valid" signature for any message, and there is no leniency switch on the JDK
primitive, so matching a lenient reference would mean replacing the JDK's
Ed25519 with hand-written curve arithmetic whose only job is to accept what
RFC 8032 says must be rejected. For the eight: closing the JDK's small-order
gap the way Node's own crypto now does is a real, separate question — it is
an actual weakness in the JDK's Ed25519 primitive relative to a current Node
+ OpenSSL — but it does not depend on matching any particular reference, and
this fix does not attempt it; it only corrects the test suite and this
section to state the current picture accurately.
`TypeScriptDifferentialTest` pins both differences to exactly those
encodings, and holds everything else — including the end-of-file newline
tolerance — to the reference's actual output.

### The differential test

`TypeScriptDifferentialTest` compares this verifier with what the TypeScript reference
actually returns, case by case, from a committed fixture
(`src/test/resources/drift/ts-differential.json`) that the built reference itself
produced through `src/test/drift/ts-differential.mjs`. Four things about it are worth
knowing before they surprise you:

- **It reads `src/verify.ts`, so a TypeScript-only change can fail the Java build.**
  The reference's end-of-file normalization is an inline expression, not an exported
  function, so the generator carries a copy of it — and the test fails when
  `src/verify.ts` no longer contains that exact expression at exactly two call sites
  (LEGACY and REGISTRY). Reformatting it, renaming the variable, or adding a third call
  site all trip it. That is deliberate: it is the only thing that stops the copy, and
  with it the Java port, from going stale silently. The failure message says what to
  update.
- **Regenerating the fixture** needs the built reference and Node >= 24.8 (ML-DSA), from
  the repository root:

  ```sh
  npm run build
  node java/kcp-planner/src/test/drift/ts-differential.mjs generate . \
    java/kcp-planner/src/test/resources/drift/ts-differential.json
  ```

  The keys are fixed test-only constants and existing ML-DSA signatures are reused
  (ML-DSA signing is randomized), so regenerating with nothing changed leaves the file
  byte-identical, and a real change shows up as a reviewable diff.
- **Regenerate with the SAME Node version CI runs, or the fixture will record the
  wrong answer for the degenerate-key cases** (see "Two known, deliberate
  differences" above). CI's `java-conformance` job pins `actions/setup-node`'s
  `node-version: 24`, which resolves to whatever current Node 24.x patch exists at
  the time the job runs — check the job log ("Found in cache @
  .../node/<version>/...") for the exact patch, and match it locally (`fnm install
  <version> && fnm use <version>`, or the equivalent with `nvm`) before running
  `generate`. Generating with an older Node — e.g. a long-lived local install from
  before 24.19.0 — silently produces a fixture that is internally consistent but
  does not match what CI's live-replay test will see, which is exactly how this
  fixture went stale once already.
- **The live runs.** Two tests spawn `node`: one compares the normalization on a few
  thousand random inputs, the other replays every fixture case through `dist/verify.js`
  to prove the fixture is still what the reference returns today. Locally they are
  skipped when there is no `node`, no Node >= 24.8, no `dist/`, or a `dist/` older than
  `src/` (run `npm run build`). CI's `java-conformance` job builds the reference first
  and sets `KCP_REQUIRE_LIVE_REFERENCE=true`, which turns each of those skips into a
  failure.

The end-of-file rule itself is also in the shared corpus (`vectors/verify/trailing-*`),
so the Rust port and any future port are held to it as well.

`FederationWalker` walks a federated manifest tree — planning the root, then following
each selected, un-credential-gated sub-manifest through the same guard — and propagates
the spend committed upstream so the money budget is enforced tree-wide.

## Conformance

The proof is the [`vectors/`](../../vectors) corpus: `(manifest, task, options) →
expected outcome`. `mvn test` runs every vector through the planner and deep-equals the
result against the expected outcome. The decision trace and plan diff are held to the
same standard by golden fixtures generated from the TypeScript reference (per-gate
verdicts and detail strings included). Two independent implementations that agree on
every decision validate the spec, not just the code.

```bash
mvn clean test
```

## Scope

This is the deterministic core — `plan`, `trace`, `diff`, `validate`, a manifest client
with SSRF guard and Ed25519 verification, unit-content loading, replay, and a five-tool
MCP server. A [Spring Boot starter](../kcp-planner-spring-boot-starter) auto-configures it
as an injectable bean; the core here has zero Spring dependency and also runs in Quarkus,
Micronaut, or plain Java. There is no LLM synthesis, episodic memory, or `ask` command;
those remain in the TypeScript agent.
