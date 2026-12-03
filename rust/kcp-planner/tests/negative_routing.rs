//! Term matching and negative routing (#153) — hand-authored, mirroring the
//! reference's `terms` / `scoreUnit` / `evaluateRouting` and the plan/trace wiring
//! around them.
//!
//! The shared vectors pin the `not_for` outcomes (demotion, strict exclusion, gate
//! order). This file checks what a `VectorOutcome` does not carry: the reason and
//! gate-detail strings, the `caution` field and where it sits in the JSON, the
//! tokenizer rules, and the `validate` lint wording.
//!
//! The matching rule itself (complete, equal tokens) is under discussion upstream.
//! The tests that depend on it are grouped under "matching rule" below, so a change
//! of rule touches one function in `planner.rs` and that group here.

use kcp_planner::planner::PlanOptions;
use kcp_planner::{evaluate_routing, parse_manifest, plan, plan_to_value, score_unit, terms, trace, trace_to_json, validate_manifest, GateName, GATE_ORDER};

fn strs(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

fn options() -> PlanOptions {
    PlanOptions { as_of: Some("2026-07-06".to_string()), ..Default::default() }
}

const CLINIC: &str = r#"
kcp_version: "0.25"
project: clinic
version: 1.0.0
units:
  - id: clean
    path: docs/clean.md
    intent: "Clinic opening hours and booking"
    triggers: [clinic, booking, advice]
  - id: advisory
    path: docs/advisory.md
    intent: "Clinic booking guidance"
    triggers: [clinic, booking, advice]
    not_for: [billing disputes, Medical Advice, legal advice]
  - id: strict
    path: docs/strict.md
    intent: "Clinic booking rules"
    triggers: [clinic, booking, advice]
    not_for: [billing disputes, Medical Advice, legal advice]
    not_for_strict: true
  - id: irrelevant
    path: docs/other.md
    intent: "Parking permits"
    triggers: [parking]
    not_for: [medical advice]
    not_for_strict: true
"#;

const TASK: &str = "clinic booking medical advice";

// ── tokenizer ────────────────────────────────────────────────────────────────

#[test]
fn terms_are_lowercased_split_on_non_alphanumerics_and_filtered() {
    assert_eq!(terms("How do I deploy the API-gateway to prod?"), strs(&["deploy", "api", "gateway", "prod"]));
    // "strømnett" is one term, not two fragments; ≤ 2-unit tokens are dropped.
    assert_eq!(terms("Strømnett på nett"), strs(&["strømnett", "nett"]));
}

#[test]
fn terms_are_de_duplicated_first_occurrence_wins() {
    assert_eq!(terms("deploy Deploy release DEPLOY release rollback"), strs(&["deploy", "release", "rollback"]));
}

#[test]
fn term_length_is_measured_in_utf16_code_units_like_the_reference() {
    // U+10437 lowercases to itself and is two UTF-16 code units, so "𐐷a" has JS
    // length 3 and is kept although it is only two chars; "𐐷" alone (length 2) is not.
    assert_eq!(terms("𐐷a"), strs(&["𐐷a"]));
    assert_eq!(terms("𐐷"), Vec::<String>::new());
    assert_eq!(terms("ab"), Vec::<String>::new());
}

// ── matching rule (complete, equal tokens) ───────────────────────────────────

#[test]
fn matching_is_by_whole_token_never_by_substring() {
    let manifest = parse_manifest(
        r#"
project: p
version: 1.0.0
units:
  - id: deployment-guide
    path: docs/deployments.md
    intent: "Redeploying services"
    triggers: [deployment, "deploy pipeline"]
"#,
        Some("test"),
    )
    .expect("parse");
    let unit = &manifest.units[0];
    // "deploy" is a substring of intent, id and path tokens, but a whole token only
    // inside the multi-word trigger.
    let r = score_unit(unit, &terms("deploy"));
    assert_eq!(r.score, 4);
    assert_eq!(r.reasons, strs(&[r#"triggers match 1 term(s): ["deploy"]"#]));
    // The reverse direction is no alias either: a longer query word does not match a
    // shorter trigger it contains.
    assert_eq!(score_unit(unit, &terms("deployments-team")).score, 2); // "deployments" from the path only
    assert_eq!(score_unit(unit, &terms("redeploy")).score, 0);
}

#[test]
fn score_counts_distinct_terms_per_field_and_names_them_in_query_order() {
    let manifest = parse_manifest(CLINIC, Some("test")).expect("parse");
    let clean = &manifest.units[0];
    let r = score_unit(clean, &terms("advice booking clinic booking clean"));
    assert_eq!(r.matches.intent, strs(&["booking", "clinic"]));
    assert_eq!(r.matches.triggers, strs(&["advice", "booking", "clinic"]));
    assert_eq!(r.matches.id_path, strs(&["clean"]));
    assert_eq!(r.score, 2 * 3 + 3 * 4 + 2);
    assert_eq!(
        r.reasons,
        strs(&[
            r#"intent matches 2 term(s): ["booking","clinic"]"#,
            r#"triggers match 3 term(s): ["advice","booking","clinic"]"#,
            r#"id/path matches 1 term(s): ["clean"]"#,
        ])
    );
}

// ── negative routing ─────────────────────────────────────────────────────────

#[test]
fn parses_not_for_strict_defaulting_to_absent() {
    let manifest = parse_manifest(CLINIC, Some("test")).expect("parse");
    assert_eq!(manifest.units[0].not_for_strict, None);
    assert_eq!(manifest.units[1].not_for_strict, None);
    assert_eq!(manifest.units[2].not_for_strict, Some(true));
}

#[test]
fn advisory_match_halves_the_score_and_names_the_first_matching_entry_verbatim() {
    let manifest = parse_manifest(CLINIC, Some("test")).expect("parse");
    let r = evaluate_routing(&manifest.units[1], &terms(TASK));
    // intent: clinic, booking (6) + triggers: clinic, booking, advice (12)
    assert_eq!(r.base_score, 18);
    assert_eq!(r.score, 9);
    let negative = r.negative.as_ref().expect("negative routing decision");
    assert!(!negative.strict);
    // "billing disputes" is declared first but does not match; "Medical Advice" does,
    // case-insensitively, and is reported as written.
    assert_eq!(negative.phrase, "Medical Advice");
    assert_eq!(negative.matched_terms, strs(&["medical", "advice"]));
    assert_eq!(negative.caution.as_deref(), Some("not_for match: 'Medical Advice'"));
    let detail = r#"not_for advisory match 'Medical Advice' (matched term(s): ["medical","advice"]); score demoted from 18 to 9"#;
    assert_eq!(negative.detail, detail);
    assert_eq!(r.reasons.last().map(String::as_str), Some(detail));
    assert_eq!(r.base_reasons.len() + 1, r.reasons.len());
}

#[test]
fn advisory_demotion_floors_and_never_goes_below_one() {
    // 2 is the smallest positive score (one id/path term), so 1 is the floor in practice.
    let manifest = parse_manifest(
        r#"
project: p
version: 1.0.0
units:
  - id: one
    path: docs/x.md
    intent: "Other"
    triggers: [other]
    not_for: [one]
  - id: odd
    path: docs/y.md
    intent: "Advice"
    triggers: [advice]
    not_for: [advice]
"#,
        Some("test"),
    )
    .expect("parse");
    let one = evaluate_routing(&manifest.units[0], &terms("one"));
    assert_eq!((one.base_score, one.score), (2, 1));
    let odd = evaluate_routing(&manifest.units[1], &terms("advice"));
    assert_eq!((odd.base_score, odd.score), (7, 3));
}

#[test]
fn strict_match_keeps_the_base_score_and_carries_no_caution() {
    let manifest = parse_manifest(CLINIC, Some("test")).expect("parse");
    let r = evaluate_routing(&manifest.units[2], &terms(TASK));
    assert_eq!((r.base_score, r.score), (18, 18));
    assert_eq!(r.reasons, r.base_reasons);
    let negative = r.negative.as_ref().expect("negative routing decision");
    assert!(negative.strict);
    assert_eq!(negative.caution, None);
    assert_eq!(negative.detail, "not_for declares it does not serve 'Medical Advice'");
}

#[test]
fn negative_routing_applies_only_to_a_relevant_unit() {
    let manifest = parse_manifest(CLINIC, Some("test")).expect("parse");
    let r = evaluate_routing(&manifest.units[3], &terms(TASK));
    assert_eq!(r.base_score, 0);
    assert!(r.negative.is_none());
}

#[test]
fn not_for_matches_whole_tokens_only() {
    let manifest = parse_manifest(CLINIC, Some("test")).expect("parse");
    // "bill" and "disputed" are not tokens of "billing disputes".
    let r = evaluate_routing(&manifest.units[1], &terms("clinic bill disputed"));
    assert!(r.negative.is_none());
    assert_eq!(r.score, r.base_score);
}

// ── plan ─────────────────────────────────────────────────────────────────────

#[test]
fn plan_demotes_the_advisory_unit_and_excludes_the_strict_one() {
    let manifest = parse_manifest(CLINIC, Some("test")).expect("parse");
    let p = plan(&manifest, TASK, &options());

    let ids: Vec<(&str, i64)> = p.selected.iter().map(|u| (u.id.as_str(), u.score)).collect();
    assert_eq!(ids, vec![("clean", 18), ("advisory", 9)]);
    assert_eq!(p.selected[0].caution, None);
    assert_eq!(p.selected[1].caution.as_deref(), Some("not_for match: 'Medical Advice'"));
    assert!(p.selected[1].reasons.last().unwrap().starts_with("not_for advisory match 'Medical Advice'"));

    let skipped: Vec<(&str, &str)> = p.skipped.iter().map(|s| (s.id.as_str(), s.reason.as_str())).collect();
    assert_eq!(
        skipped,
        vec![("strict", "not_for declares it does not serve 'Medical Advice'"), ("irrelevant", "no task-relevance match")]
    );
}

#[test]
fn relevance_and_not_for_are_judged_before_the_temporal_gates() {
    let manifest = parse_manifest(
        r#"
project: p
version: 1.0.0
units:
  - id: expired-irrelevant
    path: docs/a.md
    intent: "Parking permits"
    triggers: [parking]
    temporal: { valid_until: "2026-01-01" }
  - id: deprecated-irrelevant
    path: docs/b.md
    intent: "Parking permits"
    triggers: [parking]
    deprecated: true
  - id: expired-strict
    path: docs/c.md
    intent: "Clinic booking"
    triggers: [clinic]
    not_for: [medical advice]
    not_for_strict: true
    temporal: { valid_until: "2026-01-01" }
  - id: expired-advisory
    path: docs/d.md
    intent: "Clinic booking"
    triggers: [clinic]
    not_for: [medical advice]
    temporal: { valid_until: "2026-01-01" }
"#,
        Some("test"),
    )
    .expect("parse");
    let p = plan(&manifest, "clinic medical advice", &options());
    assert!(p.selected.is_empty());
    let skipped: Vec<(&str, &str)> = p.skipped.iter().map(|s| (s.id.as_str(), s.reason.as_str())).collect();
    assert_eq!(
        skipped,
        vec![
            ("expired-irrelevant", "no task-relevance match"),
            ("deprecated-irrelevant", "no task-relevance match"),
            ("expired-strict", "not_for declares it does not serve 'medical advice'"),
            ("expired-advisory", "expired 2026-01-01"),
        ]
    );
}

#[test]
fn plan_json_places_caution_between_reasons_and_payment() {
    let manifest = parse_manifest(CLINIC, Some("test")).expect("parse");
    let opts = options();
    let p = plan(&manifest, TASK, &opts);
    let v = plan_to_value(&p, manifest.kcp_version.as_deref(), &opts, "test", None, None);

    let keys = |i: usize| -> Vec<String> { v["selected"][i].as_object().unwrap().keys().cloned().collect() };
    assert_eq!(keys(0), strs(&["id", "path", "intent", "score", "reasons", "payment", "requiresAttestation", "loadEligible"]));
    assert_eq!(keys(1), strs(&["id", "path", "intent", "score", "reasons", "caution", "payment", "requiresAttestation", "loadEligible"]));
    assert_eq!(v["selected"][1]["caution"].as_str(), Some("not_for match: 'Medical Advice'"));
}

// ── trace ────────────────────────────────────────────────────────────────────

#[test]
fn gate_order_matches_the_reference() {
    use GateName::*;
    assert_eq!(
        GATE_ORDER.to_vec(),
        vec![Audience, Relevance, NotFor, Temporal, Deprecated, Supersession, SkillEligibility, Attestation, Payment, Access, Strict, MaxUnits, MoneyBudget, ContextBudget]
    );
}

#[test]
fn trace_attributes_the_base_score_to_relevance_and_the_demotion_to_not_for() {
    let manifest = parse_manifest(CLINIC, Some("test")).expect("parse");
    let t = trace(&manifest, TASK, &options());
    let unit = |id: &str| t.units.iter().find(|u| u.id == id).unwrap_or_else(|| panic!("{} traced", id));
    let gate = |id: &str, g: GateName| unit(id).gates.iter().find(|v| v.gate == g).unwrap_or_else(|| panic!("{} has gate", id)).clone();

    // clean: declares no not_for.
    assert_eq!(gate("clean", GateName::NotFor).detail, "no not_for declarations");
    assert_eq!(unit("clean").caution, None);

    // advisory: relevance shows the base score and only the positive reasons; the
    // not_for gate passes with the advisory sentence; the unit's score is the demoted one.
    let a = unit("advisory");
    assert_eq!(a.outcome, "selected");
    assert_eq!(a.score, Some(9));
    assert_eq!(a.caution.as_deref(), Some("not_for match: 'Medical Advice'"));
    assert_eq!(a.gates[1].gate, GateName::Relevance);
    assert_eq!(
        a.gates[1].detail,
        r#"score 18: intent matches 2 term(s): ["clinic","booking"]; triggers match 3 term(s): ["clinic","booking","advice"]"#
    );
    let nf = gate("advisory", GateName::NotFor);
    assert!(nf.passed);
    assert_eq!(nf.detail, r#"not_for advisory match 'Medical Advice' (matched term(s): ["medical","advice"]); score demoted from 18 to 9"#);

    // strict: rejected by not_for, keeps its base score, no caution, cascade stops there.
    let s = unit("strict");
    assert_eq!(s.outcome, "skipped");
    assert_eq!(s.rejected_by, Some(GateName::NotFor));
    assert_eq!(s.score, Some(18));
    assert_eq!(s.caution, None);
    let last = s.gates.last().unwrap();
    assert_eq!((last.gate, last.passed, last.detail.as_str()), (GateName::NotFor, false, "not_for declares it does not serve 'Medical Advice'"));

    // irrelevant: rejected by relevance before its (matching, strict) not_for is consulted.
    let i = unit("irrelevant");
    assert_eq!(i.rejected_by, Some(GateName::Relevance));
    assert_eq!(i.score, None);
    assert_eq!(i.gates.last().unwrap().detail, "no task-relevance match");
    assert!(!i.gates.iter().any(|v| v.gate == GateName::NotFor));

    // a declared not_for that does not match lists the declarations.
    let t2 = trace(&manifest, "clinic booking", &options());
    let nf2 = t2.units.iter().find(|u| u.id == "advisory").unwrap().gates.iter().find(|v| v.gate == GateName::NotFor).unwrap().clone();
    assert!(nf2.passed);
    assert_eq!(nf2.detail, r#"task terms do not match ["billing disputes","Medical Advice","legal advice"]"#);
}

#[test]
fn trace_json_places_caution_after_score_tokens_and_cost() {
    let manifest = parse_manifest(CLINIC, Some("test")).expect("parse");
    let opts = options();
    let t = trace(&manifest, TASK, &opts);
    let v = trace_to_json(&t, &manifest, &opts, "test");
    let unit = v["units"].as_array().unwrap().iter().find(|u| u["id"] == "advisory").expect("advisory unit");
    let keys: Vec<String> = unit.as_object().unwrap().keys().cloned().collect();
    assert_eq!(keys, strs(&["id", "path", "intent", "outcome", "gates", "score", "tokens", "caution"]));
    // The embedded plan carries the same caution — one evaluation feeds both.
    assert_eq!(v["plan"]["selected"][1]["caution"], unit["caution"]);
}

// ── validate lint ────────────────────────────────────────────────────────────

#[test]
fn validate_lint_compares_whole_tokens_and_says_demote_or_exclude() {
    let manifest = parse_manifest(
        r#"
project: p
version: 1.0.0
units:
  - id: advisory
    path: a.md
    intent: "Billing invoices guide"
    audience: [agent]
    triggers: [billing]
    not_for: [billing disputes, rebilling]
  - id: strict
    path: b.md
    intent: "Billing invoices guide"
    audience: [agent]
    triggers: [billing]
    not_for: [billing disputes]
    not_for_strict: true
"#,
        Some("test"),
    )
    .expect("parse");
    let messages: Vec<String> = validate_manifest(&manifest, None, "2026-07-06").into_iter().filter(|f| f.message.starts_with("not_for ")).map(|f| f.message).collect();
    // "rebilling" contains "billing" only as a substring — no finding for it.
    assert_eq!(messages.len(), 2, "{:?}", messages);
    assert!(messages[0].starts_with("not_for 'billing disputes' contains the unit's own vocabulary (billing) — term matching will demote this unit"), "{}", messages[0]);
    assert!(messages[1].starts_with("not_for 'billing disputes' contains the unit's own vocabulary (billing) — term matching will exclude this unit"), "{}", messages[1]);
}
