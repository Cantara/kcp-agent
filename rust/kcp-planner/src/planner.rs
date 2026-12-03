//! The deterministic KCP planner — a Rust port of `src/planner.ts`.
//!
//! Given a task and a manifest, `plan()` produces an inspectable load plan:
//! which units to load and in what order, which to skip and exactly why, how
//! sub-manifests are selected, and what the whole thing costs. Pure — no I/O,
//! no model, no clock (the point-in-time is the injected `as_of`).

use crate::budget::{fmt_tokens, money, plan_budget, plan_context, plan_payment, unit_tokens};
use crate::model::{ActionScope, Count, Manifest, Unit};
use serde::Deserialize;

// ── inputs ───────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, serde::Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCapabilities {
    pub role: String,
    pub payment_methods: Vec<String>,
    pub credentials: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub attestation_provider: Option<String>,
}

impl Default for AgentCapabilities {
    fn default() -> Self {
        AgentCapabilities {
            role: "agent".to_string(),
            payment_methods: vec!["free".to_string()],
            credentials: vec![],
            attestation_provider: None,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilitiesInput {
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub payment_methods: Option<Vec<String>>,
    #[serde(default)]
    pub credentials: Option<Vec<String>>,
    #[serde(default)]
    pub attestation_provider: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetInput {
    pub amount: f64,
    #[serde(default)]
    pub currency: Option<String>,
    #[serde(default)]
    pub spent: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanOptions {
    #[serde(default)]
    pub capabilities: Option<CapabilitiesInput>,
    #[serde(default)]
    pub env: Option<String>,
    #[serde(default)]
    pub as_of: Option<String>,
    #[serde(default)]
    pub max_units: Option<i64>,
    #[serde(default)]
    pub strict: Option<bool>,
    #[serde(default)]
    pub budget: Option<BudgetInput>,
    #[serde(default)]
    pub context_budget: Option<i64>,
}

impl PlanOptions {
    pub fn caps(&self) -> AgentCapabilities {
        let d = AgentCapabilities::default();
        match &self.capabilities {
            None => d,
            Some(c) => AgentCapabilities {
                role: c.role.clone().unwrap_or(d.role),
                payment_methods: c.payment_methods.clone().unwrap_or(d.payment_methods),
                credentials: c.credentials.clone().unwrap_or(d.credentials),
                attestation_provider: c.attestation_provider.clone(),
            },
        }
    }
}

// ── outputs ──────────────────────────────────────────────────────────────────

#[derive(Debug, Clone)]
pub struct PaymentPlan {
    pub method: String,
    pub cost: Option<String>,
    pub price_per_request: Option<f64>,
    pub currency: Option<String>,
    pub affordable: bool,
}

#[derive(Debug, Clone)]
pub struct PlannedUnit {
    pub id: String,
    pub path: String,
    pub intent: String,
    pub score: i64,
    pub reasons: Vec<String>,
    /// Advisory negative-routing annotation (§4.20), e.g. `not_for match: 'end-user login'`.
    pub caution: Option<String>,
    pub payment: PaymentPlan,
    pub requires_attestation: bool,
    pub load_eligible: bool,
    /// The unit's declared action scope, echoed from the manifest (#100), or `None`.
    pub action_scope: Option<ActionScope>,
}

#[derive(Debug, Clone)]
pub struct SkippedUnit {
    pub id: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct FederationPlan {
    pub id: String,
    pub url: String,
    pub selected: bool,
    pub reason: String,
    pub credential_needed: Option<String>,
    pub docs_url: Option<String>,
    /// Relative path (to the declaring manifest) to a preferred local copy of `url` (#136).
    pub local_mirror: Option<String>,
}

#[derive(Debug, Clone)]
pub struct BudgetPlan {
    pub rate_tier: String,
    pub requests_per_minute: Option<Count>,
    pub per_request_costs: Vec<(String, String)>,
    pub ceiling: Option<f64>,
    pub currency: Option<String>,
    pub already_committed: Option<f64>,
    pub projected_spend: Option<f64>,
    pub remaining: Option<f64>,
    pub note: String,
}

#[derive(Debug, Clone)]
pub struct ContextPlan {
    pub ceiling: Option<i64>,
    pub projected_tokens: Option<i64>,
    pub remaining: Option<i64>,
    pub approximate: bool,
    pub unmeasured: i64,
    pub note: String,
}

#[derive(Debug, Clone)]
pub struct TrustInfo {
    pub requires_attestation: bool,
    pub agent_can_attest: bool,
    pub note: String,
}

#[derive(Debug, Clone)]
pub struct AgentPlan {
    pub task: String,
    pub manifest_project: String,
    pub manifest_version: String,
    pub trust: TrustInfo,
    pub environment: Option<String>,
    pub as_of: String,
    pub selected: Vec<PlannedUnit>,
    pub skipped: Vec<SkippedUnit>,
    pub federation: Vec<FederationPlan>,
    pub budget: BudgetPlan,
    pub context: ContextPlan,
    pub warnings: Vec<String>,
}

// ── scoring ──────────────────────────────────────────────────────────────────

const STOPWORDS: &[&str] = &[
    "the", "a", "an", "is", "are", "was", "were", "do", "does", "how", "what", "why", "when",
    "where", "which", "who", "to", "of", "in", "on", "for", "and", "or", "i", "we", "you", "it",
    "this", "that", "with", "my", "our", "can", "should", "will", "be", "get", "getting",
];

/// Tokenize task/metadata text into distinct matchable terms — lowercased, split on
/// any non-letter/digit boundary (Unicode-aware), ≤ 2-unit tokens and stopwords
/// dropped, de-duplicated (the first occurrence wins, so a repeated query word cannot
/// inflate a score). Shared with `validate` so lint and planning use the same tokens.
///
/// Token length is measured in UTF-16 code units, because the reference filters on
/// the JavaScript string `length`: a token of one supplementary-plane letter plus one
/// BMP letter has length 3 there (and is kept), while it is only 2 `char`s.
pub fn terms(task: &str) -> Vec<String> {
    let lower = task.to_lowercase();
    let mut out: Vec<String> = Vec::new();
    for token in lower.split(|c: char| !c.is_alphanumeric()) {
        if token.encode_utf16().count() > 2 && !STOPWORDS.contains(&token) && !out.iter().any(|seen| seen == token) {
            out.push(token.to_string());
        }
    }
    out
}

/// THE MATCHING RULE: does a query term match a metadata token? Today a term matches
/// only a complete, equal token — no stemming, no fuzzy matching, no substring
/// aliasing (an inflected form must be declared explicitly in `triggers`). Both sides
/// come out of [`terms`], so they are already lowercased. Every positive and negative
/// routing decision goes through this one predicate (via [`matching_terms`]); a change
/// of rule — e.g. whole tokens plus a suffix allow-list — belongs here and nowhere else.
fn term_matches_token(query_term: &str, text_token: &str) -> bool {
    query_term == text_token
}

/// The distinct query terms that match a token of `text`, in query order.
fn matching_terms(task_terms: &[String], text: &str) -> Vec<String> {
    let text_tokens = terms(text);
    let mut out: Vec<String> = Vec::new();
    for term in task_terms {
        let term = term.to_lowercase();
        if !out.contains(&term) && text_tokens.iter().any(|token| term_matches_token(&term, token)) {
            out.push(term);
        }
    }
    out
}

/// Which query terms matched which field — the attribution behind a score.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct ScoreAttribution {
    pub intent: Vec<String>,
    pub triggers: Vec<String>,
    pub id_path: Vec<String>,
}

/// A unit's positive score, the per-signal reasons, and the matched terms.
#[derive(Debug, Clone, PartialEq)]
pub struct ScoreResult {
    pub score: i64,
    pub reasons: Vec<String>,
    pub matches: ScoreAttribution,
}

/// The negative-routing (`not_for`) decision for a unit whose positive score is above 0.
#[derive(Debug, Clone, PartialEq)]
pub struct NegativeRoutingDecision {
    /// The first `not_for` entry (declaration order) that matched, verbatim.
    pub phrase: String,
    pub matched_terms: Vec<String>,
    /// True when `not_for_strict: true` turns the match into an exclusion.
    pub strict: bool,
    pub detail: String,
    /// Set on an advisory match only: `not_for match: '<phrase>'`.
    pub caution: Option<String>,
}

/// Positive + negative routing for one unit. `score`/`reasons` are the effective
/// values (demoted on an advisory `not_for` match); `base_*` are the positive ones.
#[derive(Debug, Clone, PartialEq)]
pub struct RoutingEvaluation {
    pub score: i64,
    pub reasons: Vec<String>,
    pub matches: ScoreAttribution,
    pub base_score: i64,
    pub base_reasons: Vec<String>,
    pub negative: Option<NegativeRoutingDecision>,
}

/// Score a unit against task terms using complete tokens — intent (+3 per distinct
/// term), triggers (+4, all triggers joined by a space), id + " " + path (+2). Each
/// reason names the contributing terms in query order, JSON-encoded.
pub fn score_unit(unit: &Unit, task_terms: &[String]) -> ScoreResult {
    let matches = ScoreAttribution {
        intent: matching_terms(task_terms, &unit.intent),
        triggers: matching_terms(task_terms, &unit.triggers.join(" ")),
        id_path: matching_terms(task_terms, &format!("{} {}", unit.id, unit.path)),
    };
    let score = (matches.intent.len() * 3 + matches.triggers.len() * 4 + matches.id_path.len() * 2) as i64;
    let mut reasons = Vec::new();
    if !matches.intent.is_empty() {
        reasons.push(format!("intent matches {} term(s): {}", matches.intent.len(), json_arr(&matches.intent)));
    }
    if !matches.triggers.is_empty() {
        reasons.push(format!("triggers match {} term(s): {}", matches.triggers.len(), json_arr(&matches.triggers)));
    }
    if !matches.id_path.is_empty() {
        reasons.push(format!("id/path matches {} term(s): {}", matches.id_path.len(), json_arr(&matches.id_path)));
    }
    ScoreResult { score, reasons, matches }
}

/// Canonical positive + negative routing evaluation, shared by `plan()` and `trace()`
/// so score, term attribution, demotion, and strict exclusion cannot drift (a port of
/// the reference's `evaluateRouting`). The first `not_for` entry in declaration order
/// with at least one matching query term wins. Negative routing applies only when the
/// positive score is above 0. An advisory match halves the score (floor, minimum 1)
/// and adds a final reason; `not_for_strict: true` makes the match an exclusion and
/// leaves the score at its base value.
pub fn evaluate_routing(unit: &Unit, task_terms: &[String]) -> RoutingEvaluation {
    let positive = score_unit(unit, task_terms);
    let hit = unit.not_for.iter().find_map(|entry| {
        let matched = matching_terms(task_terms, entry);
        if matched.is_empty() {
            None
        } else {
            Some((entry.clone(), matched))
        }
    });
    let base_score = positive.score;
    let base_reasons = positive.reasons.clone();
    let (phrase, matched_terms) = match hit {
        Some(h) if base_score > 0 => h,
        _ => {
            return RoutingEvaluation { score: base_score, reasons: positive.reasons, matches: positive.matches, base_score, base_reasons, negative: None };
        }
    };

    if unit.not_for_strict == Some(true) {
        let detail = format!("not_for declares it does not serve '{}'", phrase);
        return RoutingEvaluation {
            score: base_score,
            reasons: positive.reasons,
            matches: positive.matches,
            base_score,
            base_reasons,
            negative: Some(NegativeRoutingDecision { phrase, matched_terms, strict: true, detail, caution: None }),
        };
    }

    let score = (base_score / 2).max(1);
    let detail = format!(
        "not_for advisory match '{}' (matched term(s): {}); score demoted from {} to {}",
        phrase,
        json_arr(&matched_terms),
        base_score,
        score
    );
    let mut reasons = positive.reasons;
    reasons.push(detail.clone());
    let caution = Some(format!("not_for match: '{}'", phrase));
    RoutingEvaluation {
        score,
        reasons,
        matches: positive.matches,
        base_score,
        base_reasons,
        negative: Some(NegativeRoutingDecision { phrase, matched_terms, strict: false, detail, caution }),
    }
}

// ── temporal ─────────────────────────────────────────────────────────────────

#[derive(Debug, PartialEq)]
pub enum TemporalStatus {
    Active,
    Future,
    Expired,
}

pub fn temporal_status(unit: &Unit, as_of: &str) -> TemporalStatus {
    match &unit.temporal {
        None => TemporalStatus::Active,
        Some(t) => {
            if t.valid_from.as_deref().is_some_and(|v| v > as_of) {
                TemporalStatus::Future
            } else if t.valid_until.as_deref().is_some_and(|v| v < as_of) {
                TemporalStatus::Expired
            } else {
                TemporalStatus::Active
            }
        }
    }
}

/// Supersession precedence (spec §4.22): a unit whose declared successor is
/// itself selectable at `as_of` should not be selected.
pub fn selectable_successor(unit: &Unit, manifest: &Manifest, as_of: &str, role: &str) -> Option<String> {
    let succ_id = unit.temporal.as_ref()?.superseded_by.as_ref()?;
    let succ = manifest.units.iter().find(|u| &u.id == succ_id)?;
    if succ.deprecated == Some(true) {
        return None;
    }
    if temporal_status(succ, as_of) != TemporalStatus::Active {
        return None;
    }
    if !succ.audience.is_empty() && !succ.audience.contains(&role.to_string()) {
        return None;
    }
    Some(succ_id.clone())
}

/// Compact `["a","b"]` JSON — matches `JSON.stringify` of a string array (no spaces).
fn json_arr(v: &[String]) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "[]".to_string())
}

// ── the planner ──────────────────────────────────────────────────────────────

/// Produce a deterministic, inspectable plan. Pure — no I/O, no model.
pub fn plan(manifest: &Manifest, task: &str, options: &PlanOptions) -> AgentPlan {
    let caps = options.caps();
    let today = "1970-01-01".to_string(); // as_of is required by every vector; a real caller injects today.
    let as_of = options.as_of.clone().unwrap_or(today);
    let max_units = options.max_units.unwrap_or(5);
    let mut warnings: Vec<String> = Vec::new();
    let task_terms = terms(task);
    if task_terms.is_empty() {
        warnings.push("task produced no search terms after stopword removal".to_string());
    }

    let ar = manifest.trust.as_ref().and_then(|t| t.agent_requirements.as_ref());
    let requires_attestation = ar.and_then(|a| a.require_attestation).unwrap_or(false);
    let agent_can_attest = !requires_attestation
        || (caps.attestation_provider.is_some()
            && ar
                .map(|a| a.trusted_providers.contains(caps.attestation_provider.as_ref().unwrap()))
                .unwrap_or(false));

    let mut selected: Vec<PlannedUnit> = Vec::new();
    let mut skipped: Vec<SkippedUnit> = Vec::new();

    for unit in &manifest.units {
        // 1. audience
        if !unit.audience.is_empty() && !unit.audience.contains(&caps.role) {
            skipped.push(SkippedUnit {
                id: unit.id.clone(),
                reason: format!("audience {} excludes role '{}'", json_arr(&unit.audience), caps.role),
            });
            continue;
        }
        // 2. relevance, 3. not_for — score first, then apply negative routing before
        // the temporal gates. evaluate_routing is also the trace's sole source for
        // these decisions, so plan and trace cannot drift.
        let routing = evaluate_routing(unit, &task_terms);
        if routing.base_score == 0 {
            skipped.push(SkippedUnit { id: unit.id.clone(), reason: "no task-relevance match".to_string() });
            continue;
        }
        if let Some(negative) = routing.negative.as_ref().filter(|n| n.strict) {
            skipped.push(SkippedUnit { id: unit.id.clone(), reason: negative.detail.clone() });
            continue;
        }
        let caution = routing.negative.as_ref().and_then(|n| n.caution.clone());
        let score = routing.score;
        let mut reasons = routing.reasons;
        // 4. temporal
        match temporal_status(unit, &as_of) {
            TemporalStatus::Future => {
                skipped.push(SkippedUnit {
                    id: unit.id.clone(),
                    reason: format!("not active until {}", unit.temporal.as_ref().and_then(|t| t.valid_from.as_deref()).unwrap_or("")),
                });
                continue;
            }
            TemporalStatus::Expired => {
                let succ = unit
                    .temporal
                    .as_ref()
                    .and_then(|t| t.superseded_by.as_deref())
                    .map(|s| format!(" (superseded by {})", s))
                    .unwrap_or_default();
                skipped.push(SkippedUnit {
                    id: unit.id.clone(),
                    reason: format!("expired {}{}", unit.temporal.as_ref().and_then(|t| t.valid_until.as_deref()).unwrap_or(""), succ),
                });
                continue;
            }
            TemporalStatus::Active => {}
        }
        // 5. deprecated
        if unit.deprecated == Some(true) {
            skipped.push(SkippedUnit { id: unit.id.clone(), reason: "deprecated".to_string() });
            continue;
        }
        // 6. supersession precedence
        if let Some(successor) = selectable_successor(unit, manifest, &as_of, &caps.role) {
            skipped.push(SkippedUnit {
                id: unit.id.clone(),
                reason: format!("superseded by {} (successor active)", successor),
            });
            continue;
        }
        // 7. skill_eligibility — a governed procedure/skill (kind: skill) fails
        // closed: load/invoke-eligible only with an explicit load_eligible grant.
        let mut load_eligible = true;
        if unit.kind.as_deref() == Some("skill") && unit.load_eligible != Some(true) {
            load_eligible = false;
            reasons.push("kind: skill not invoke-eligible: no explicit eligibility grant".to_string());
        }
        // 8. attestation
        let unit_requires_attestation = requires_attestation && unit.access.as_deref() == Some("restricted");
        if unit_requires_attestation && !agent_can_attest {
            load_eligible = false;
            reasons.push("restricted: requires attestation the agent cannot present".to_string());
        }
        // 9. payment
        let payment = plan_payment(unit.payment.as_ref().or(manifest.payment.as_ref()), &caps);
        if !payment.affordable {
            load_eligible = false;
            reasons.push(format!("unaffordable: {}", payment.method));
        }
        // 10. access is the auth axis
        let access = unit.access.as_deref();
        if (access == Some("authenticated") || access == Some("restricted")) && caps.credentials.is_empty() {
            reasons.push(format!("access '{}': agent holds no credentials", access.unwrap()));
            if access == Some("restricted") {
                load_eligible = false;
            }
            if payment.method == "x402" {
                reasons.push(format!(
                    "hint: '{}' + x402 — if this unit is anonymous-paid the manifest should mark it public (spec §4.11, v0.25.1)",
                    access.unwrap()
                ));
            }
        }
        // 11. strict
        if options.strict == Some(true) && !load_eligible {
            let reason = reasons.last().cloned().unwrap_or_else(|| "not load-eligible".to_string());
            skipped.push(SkippedUnit { id: unit.id.clone(), reason });
            continue;
        }
        selected.push(PlannedUnit {
            id: unit.id.clone(),
            path: unit.path.clone(),
            intent: unit.intent.clone(),
            score,
            reasons,
            caution,
            payment,
            requires_attestation: unit_requires_attestation,
            load_eligible,
            action_scope: unit.action_scope.clone(),
        });
    }

    // sort by score desc, then id asc (total, deterministic tie-break)
    selected.sort_by(|a, b| b.score.cmp(&a.score).then_with(|| a.id.cmp(&b.id)));

    // greedy selection: maxUnits, then money budget, then context budget
    let budget = options.budget.as_ref();
    let budget_currency = budget.and_then(|b| b.currency.clone()).unwrap_or_else(|| "USDC".to_string());
    let upstream_spent = budget.and_then(|b| b.spent).unwrap_or(0.0);
    let context_budget = options.context_budget;
    let mut spend = 0.0f64;
    let mut used_tokens = 0i64;
    let mut saw_unmeasured = 0i64;
    let mut beyond_max = 0i64;
    let mut capped: Vec<PlannedUnit> = Vec::new();

    for u in selected.into_iter() {
        if (capped.len() as i64) >= max_units {
            beyond_max += 1;
            continue;
        }
        let price = u.payment.price_per_request;
        if let Some(b) = budget {
            if u.load_eligible {
                if let Some(p) = price {
                    if p > 0.0 {
                        if u.payment.currency.as_deref() != Some(budget_currency.as_str()) {
                            skipped.push(SkippedUnit {
                                id: u.id.clone(),
                                reason: format!(
                                    "over budget: costs {}, budget is in {}",
                                    u.payment.cost.clone().unwrap_or_default(),
                                    budget_currency
                                ),
                            });
                            continue;
                        }
                        if upstream_spent + spend + p > b.amount + 1e-9 {
                            skipped.push(SkippedUnit {
                                id: u.id.clone(),
                                reason: format!(
                                    "over budget: {} would exceed remaining {} of {} {}",
                                    fmt_num(p),
                                    fmt_num(money(b.amount - upstream_spent - spend)),
                                    fmt_num(b.amount),
                                    budget_currency
                                ),
                            });
                            continue;
                        }
                        spend += p;
                    }
                }
            }
        }
        if let Some(cb) = context_budget {
            if u.load_eligible {
                let info = manifest.units.iter().find(|mu| mu.id == u.id).map(unit_tokens);
                match info {
                    Some(ti) if !ti.measured => {
                        if options.strict == Some(true) {
                            skipped.push(SkippedUnit {
                                id: u.id.clone(),
                                reason: "size undeclared — excluded under strict (declare size_tokens or bytes)".to_string(),
                            });
                            continue;
                        }
                        saw_unmeasured += 1;
                    }
                    Some(ti) => {
                        let tokens = ti.tokens.unwrap_or(0);
                        if used_tokens + tokens > cb {
                            skipped.push(SkippedUnit {
                                id: u.id.clone(),
                                reason: format!(
                                    "over context budget: {} tokens would exceed remaining {} of {}",
                                    fmt_tokens(tokens),
                                    fmt_tokens(cb - used_tokens),
                                    fmt_tokens(cb)
                                ),
                            });
                            continue;
                        }
                        used_tokens += tokens;
                    }
                    None => {}
                }
            }
        }
        capped.push(u);
    }

    if beyond_max > 0 {
        warnings.push(format!("{} relevant unit(s) beyond maxUnits={} not selected", beyond_max, max_units));
    }
    if context_budget.is_some() && saw_unmeasured > 0 {
        warnings.push(format!(
            "{} selected unit(s) declare no size — the context projection is a lower bound (unmeasured)",
            saw_unmeasured
        ));
    }

    // federation
    let federation: Vec<FederationPlan> = manifest
        .manifests
        .iter()
        .map(|r| {
            let in_env = r.context.is_none()
                || (options.env.is_some() && r.context.as_ref().unwrap().contains(options.env.as_ref().unwrap()));
            let ai = r.agent_identity.as_ref();
            let credential_needed = ai.and_then(|a| {
                if a.required == Some(true) {
                    if let Some(hint) = &a.credential_hint {
                        if !caps.credentials.contains(hint) {
                            return Some(hint.clone());
                        }
                    }
                }
                None
            });
            let reason = if !in_env {
                match &options.env {
                    Some(env) => format!("context {} excludes env '{}'", json_arr(r.context.as_ref().unwrap()), env),
                    None => format!(
                        "context {} requires a declared env; none given (fail-closed)",
                        json_arr(r.context.as_ref().unwrap())
                    ),
                }
            } else if let Some(cn) = &credential_needed {
                format!("needs {} before fetch", cn)
            } else {
                "eligible".to_string()
            };
            FederationPlan {
                id: r.id.clone(),
                url: r.url.clone(),
                selected: in_env,
                reason,
                credential_needed,
                docs_url: ai.and_then(|a| a.docs_url.clone()),
                local_mirror: r.local_mirror.clone(),
            }
        })
        .collect();

    let budget_plan = plan_budget(manifest, &caps, &capped, budget);
    let context_plan = plan_context(manifest, &capped, context_budget);

    let trust_note = if requires_attestation {
        if agent_can_attest {
            "manifest requires attestation; the agent can present it"
        } else {
            "manifest requires attestation; the agent CANNOT — restricted units are gated"
        }
    } else {
        "no manifest-level attestation requirement"
    }
    .to_string();

    AgentPlan {
        task: task.to_string(),
        manifest_project: manifest.project.clone(),
        manifest_version: manifest.version.clone(),
        trust: TrustInfo { requires_attestation, agent_can_attest, note: trust_note },
        environment: options.env.clone(),
        as_of,
        selected: capped,
        skipped,
        federation,
        budget: budget_plan,
        context: context_plan,
        warnings,
    }
}

/// Format an f64 the way JS `${n}` does for the clean decimals used in budgets
/// (shortest round-trip, no trailing zeros): 0.0 → "0", 0.05 → "0.05".
pub fn fmt_num(n: f64) -> String {
    // JS `String(-0)` is "0"; Rust's `{}` prints "-0". Normalize so numbers
    // interpolated into notes/labels match the TS reference byte-for-byte.
    if n == 0.0 {
        return "0".to_string();
    }
    format!("{}", n)
}
