# kcp-planner (Rust)

A Rust port of the deterministic core of [kcp-agent](https://github.com/Cantara/kcp-agent) — the
LLM-free KCP planner. Given a task and a `knowledge.yaml`, `plan()` produces an inspectable load
plan: which units to load and in what order, which to skip and exactly why, how sub-manifests are
selected across the federation, and what the whole thing costs. Pure — no I/O, no model, no clock
(the point-in-time is the injected `as_of`).

This is a *second implementation*. Its correctness is defined by the TypeScript reference and
pinned by the shared conformance vectors: two independent planners that agree on every vector
validate the **spec**, not just one codebase.

> Status: **Phases 1–4** of [epic #42](https://github.com/Cantara/kcp-agent/issues/42) — the
> core planner, the conformance runner, the decision trace, and the plan diff. The CLI, WASM,
> network/MCP, and the release pipeline are later phases.

## Use

```rust
use kcp_planner::{parse_manifest, plan, PlanOptions};

let manifest = parse_manifest(yaml, Some("knowledge.yaml"))?;
let agent_plan = plan(&manifest, "how do I deploy?", &PlanOptions::default());
for u in &agent_plan.selected {
    println!("{} (score {}) eligible={}", u.id, u.score, u.load_eligible);
}
```

## The gate cascade

Each unit runs an ordered cascade; it is skipped at the **first** gate it fails, with the exact
reason string the TypeScript reference emits (the "every decision is a sentence" contract is part
of the spec):

1. audience · 2. relevance (score 0) · 3. not_for · 4. temporal · 5. deprecated ·
6. supersession precedence · 7. skill eligibility · 8. attestation · 9. payment · 10. access ·
11. strict · then, greedily by score: 12. max_units · 13. money budget · 14. context budget.

Relevance is judged before negative routing and the temporal gates, so an irrelevant unit is
always skipped with `no task-relevance match`, whatever else is true of it.

### Term matching and `not_for`

`terms()` lowercases, splits on any non-letter/digit, drops tokens of length ≤ 2 (counted in
UTF-16 code units, like the reference's JS string `length`) and stopwords, and de-duplicates.
The task, a unit's `intent`, its `triggers` (joined by a space), `id` + `path`, and each `not_for`
entry all go through it, and a query term matches only a **complete, equal token** — no
substrings, no stemming. Score = 3 × intent terms + 4 × trigger terms + 2 × id/path terms, and
each reason names its terms: `triggers match 2 term(s): ["deploy","release"]`. The rule lives in
one function, `term_matches_token` in `src/planner.rs`.

A `not_for` entry that matches a relevant unit is **advisory** by default: the unit stays
selected, its score is halved (floor, minimum 1) — and that demoted score drives ranking, the
`maxUnits` cut and budget greed — with a final reason and a `caution: "not_for match: '<phrase>'"`
on the planned unit. With `not_for_strict: true` the unit is skipped instead
(`not_for declares it does not serve '<phrase>'`). The first matching entry in declaration order
is the one named, verbatim. `plan()` and `trace()` share one evaluation (`evaluate_routing`), so
they cannot disagree.

## Conformance

```bash
cargo test        # runs the conformance harness against ../../vectors/*.json
```

`tests/conformance.rs` loads every vector, runs it through the planner, and deep-equals the
outcome against `expect`. Every vector passes; a new vector added to the shared corpus fails here
until this implementation handles it. Skip reasons, scores, budget arithmetic (6-decimal
rounding to match `Number.toFixed(6)`), and federation decisions must all match exactly.

The **decision trace** (`trace()`) and **plan diff** (`diff_plans()`) are validated the same way:
`fixtures/trace/*.json` and `fixtures/diff/*.json` are golden outputs generated from the
TypeScript reference (`npm run gen:rust-fixtures`), and `tests/{trace,diff}_conformance.rs`
reproduce them byte-for-byte — including every per-gate detail string.

## Signature verification

The CLI (`src/bin/kcp-planner.rs`) verifies a manifest's `signing` block before planning,
fail-closed: an invalid signature is always an error, an unverifiable one (key unreachable) is a
warning unless `--require-signature`. The registry (`src/signature_registry.rs`) carries two
rows — plain Ed25519 (`ed25519-dalek`) and the quantum-safe **ML-DSA-65-Ed25519** hybrid
(`src/signature_mldsa.rs`, via the [`fips204`](https://crates.io/crates/fips204) crate, feature
`verify-mldsa`, on by default) — both proven against the shared conformance vectors
(`vectors/signature/`) alongside the TypeScript reference and the Java port.

`--require-signature` takes an optional level (`src/signature_requirement.rs`): the bare flag or
`=any` accepts any verified signature; `=quantum-safe` additionally requires that the verified
signature be a quantum-safe registry row. Without `--trust-key` either level is an integrity
check only (the manifest is checked against the key its own envelope supplies); pin a key for
`=quantum-safe` to also be an authenticity guarantee. `vectors/require-signature/` pins the
exact behavior, replayed identically by all three implementations.

## Design notes

- **Deterministic.** No clock, no randomness, no map-iteration-order dependence. `as_of` is the
  only source of "now"; the same `(manifest, task, options)` always yields the same plan.
- **Fail-closed.** Every gate defaults to deny; a unit is load-eligible only after passing all of
  them, and non-eligible units are surfaced (not silently dropped) unless `strict`.
- **Numbers.** Money uses 6-decimal rounding; token arithmetic is integer with thousands
  separators in the skip reasons, matching the reference's `toLocaleString("en-US")`.

Apache-2.0 · part of [Cantara/kcp-agent](https://github.com/Cantara/kcp-agent).
