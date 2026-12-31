// The deterministic KCP planner — the LLM-free heart of the agent.
//
// Given a task and a manifest, it produces an inspectable *load plan*: which
// units to load and in what order, which to skip and exactly why, how sub-
// manifests are selected across the federation, and what the whole thing costs.
// No model is involved — the plan is an auditable artifact you can read before
// any content is loaded or any request is paid for. This is the trusted-render
// principle ("audit before action") extended to the whole agent loop.

import type { Manifest, Unit, PaymentMethod } from "./model.js";
import type { SignatureResult } from "./verify.js";
import { checkServing, type ServingCheck } from "./serving.js";

export interface AgentCapabilities {
  /** Role the agent presents (default "agent"). Units target audiences. */
  role: string;
  /** Payment methods the agent can settle (e.g. ["free", "x402"]). */
  paymentMethods: string[];
  /** Credential kinds the agent holds (e.g. ["api_key", "oauth2"]). */
  credentials: string[];
  /** Attestation provider the agent can prove (matched against trusted_providers). */
  attestationProvider?: string;
}

export const DEFAULT_CAPABILITIES: AgentCapabilities = {
  role: "agent",
  paymentMethods: ["free"],
  credentials: [],
  attestationProvider: undefined,
};

/** A unit's declared action scope — the allowlist plus its optional `deny` sibling (§4.3a). */
export type ActionScope = NonNullable<Unit["action_scope"]>;

/**
 * §4.3a (v0.32.1 errata): match a path against an action_scope paths PATTERN.
 * Path entries are globs ("globs permitted", the `schema/secrets/**` carve-out):
 * `**` matches any sequence including `/` (crosses segment boundaries), `*` matches
 * within a single segment (no `/`), every other character matches literally.
 * Mirrors the reference validator's `pathGlobMatches` — exact-string comparison
 * never fires a pattern (no requested path is ever the literal `legal/hold/**`),
 * which left the paths dimension of every deny unenforced.
 */
export function pathGlobMatches(pattern: string, path: string): boolean {
  let re = "";
  for (let i = 0; i < pattern.length; ) {
    if (pattern.startsWith("**", i)) {
      re += ".*";
      i += 2;
    } else if (pattern[i] === "*") {
      re += "[^/]*";
      i += 1;
    } else {
      re += pattern[i]!.replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i += 1;
    }
  }
  return new RegExp("^" + re + "$").test(path);
}

/**
 * §4.3a (v0.31, RFC-0029): does a skill's `action_scope.deny` deny `token` on
 * `dimension`? Fail-closed override — a deny entry denies the token even when the
 * allowlist grants it. Paths are patterns (§4.3a, v0.32.1 errata): a requested path
 * is denied when any deny entry glob-matches it; tools/capabilities remain exact
 * tokens. Mirrors the reference validator's `deniesToken` so a runtime enforcer and
 * the spec's overlap lint share one adjudication rule.
 */
export function deniesToken(
  scope: ActionScope | undefined,
  dimension: "tools" | "paths" | "capabilities",
  token: string,
): boolean {
  const entries = scope?.deny?.[dimension];
  if (!entries) return false;
  if (dimension === "paths") {
    return entries.some((p) => p === token || pathGlobMatches(p, token));
  }
  return entries.includes(token);
}

/**
 * Adjudicate a requested `token` on `dimension` against an action_scope, applying
 * deny-overrides-allow (§4.3a): `deny` is checked FIRST and a match refuses the
 * token even when the allowlist grants it. A token absent from the allowlist is
 * refused too — a skill's action_scope authorizes nothing it does not list
 * (fail-closed, #100). Paths are patterns on the allow side as well (§4.3a,
 * v0.32.1 errata): a requested path is IN scope when any allowlist entry
 * glob-matches it, with the same matcher the deny side uses. This is the
 * canonical gate an enforcer evaluates an action against a scope with.
 */
export function scopeAllows(
  scope: ActionScope | undefined,
  dimension: "tools" | "paths" | "capabilities",
  token: string,
): boolean {
  if (deniesToken(scope, dimension, token)) return false; // deny-first, overrides allow
  const entries = scope?.[dimension];
  if (!entries) return false;
  if (dimension === "paths") {
    return entries.some((p) => p === token || pathGlobMatches(p, token));
  }
  return entries.includes(token);
}

/**
 * §4.3b (v0.32, RFC-0030): does the UNION of deny lists deny `token` on `dimension`?
 * The effective denylist for a playbook step is the union of the playbook's own
 * `action_scope.deny` and the used skill's — a match in either denies, overriding any
 * allow. Union is the only sound composition: adding a source can only refuse more,
 * never less (the scope-axis mirror of the §3.13 lowest-of rule). Mirrors the reference
 * validator's `effectiveDeniesToken` so runtime enforcers and the self-nullified-step
 * lint share one adjudication rule, the way `deniesToken` already does for §4.3a.
 */
export function effectiveDeniesToken(
  scopes: ReadonlyArray<ActionScope | undefined>,
  dimension: "tools" | "paths" | "capabilities",
  token: string,
): boolean {
  return scopes.some((scope) => deniesToken(scope, dimension, token));
}

export interface PlanOptions {
  capabilities?: Partial<AgentCapabilities>;
  /** Runtime environment for federation `context` selection (dev/test/staging/prod). */
  env?: string;
  /** Point-in-time for temporal evaluation (ISO date). Defaults to today (UTC). */
  asOf?: string;
  /** Max units to select. */
  maxUnits?: number;
  /** Fail-closed: gate any unit that is not load-eligible instead of listing it. */
  strict?: boolean;
  /**
   * Experimental, opt-in (proposal — see #171, related to #154's weighting discussion):
   * weight each matched term by how rare it is across the manifest's units (idf-style)
   * instead of counting every match equally. Found via a real A/B: a coincidental match
   * on a common word (shared by many units) currently scores the same as a match on a
   * term that appears nowhere else, which can crowd the actually-relevant unit out of
   * the top-K entirely. Off by default — identical scores/ordering to today when unset.
   */
  rarityWeighted?: boolean;
  /**
   * Experimental, opt-in (proposal — see #171, Lucene's historical `minimum_should_match`
   * + coordination factor): require a minimum fraction of distinct query terms to match
   * before a unit is considered relevant at all (all terms for a <=2-term query, ~75% of
   * terms otherwise), then multiply the score by matchedTerms/queryTerms. Complementary to
   * `rarityWeighted`, not an alternative — fixes the same "mode" tie-collision from a
   * different angle (exclusion rather than down-weighting) and composes with it cleanly.
   * Off by default — identical scores/ordering to today when unset.
   */
  coordinationMatch?: boolean;
  /**
   * Experimental, opt-in, requires `rarityWeighted` to also be set (a follow-up to #171,
   * NOT part of the measured #172 result — speculative, needs its own A/B before being
   * recommended): dampens idf weight for terms that look like code identifiers
   * (camelCase/PascalCase/snake_case) or occur in exactly one unit, aimed at the "stdio
   * buried among technical identifiers" failure that plain rarity-weighting alone doesn't
   * fix. Off by default.
   */
  vocabAware?: boolean;
  /**
   * Spend ceiling for pay-per-request units. Selection stays greedy by score;
   * units that would blow the ceiling are skipped with the arithmetic.
   * `spent` is what upstream manifests in a federated walk already committed —
   * the ceiling is tree-wide, not per manifest.
   */
  budget?: { amount: number; currency?: string; spent?: number };
  /**
   * Token ceiling for what a plan loads into the model's context window (#33).
   * Mirrors `budget`: greedy by score, a unit that would blow the ceiling is
   * skipped with the arithmetic. A unit's size is its declared `size_tokens`,
   * or `bytes/4` when only `bytes` is declared. A unit with neither is admitted
   * but counted `unmeasured` (the projection is a lower bound) — unless `strict`,
   * which excludes it fail-closed.
   */
  contextBudget?: number;
  /**
   * The enacting agent/tenant/task-type authority grant ceiling — §3.13. It is one source
   * of a playbook's effective authority: the effective level is the MINIMUM across this,
   * the playbook's declared `authority_level`, and each step's. A step demanding more than
   * the resolved ceiling makes the composition unenactable as written (fail-closed).
   * Absent means no external grant ceiling applies.
   */
  grantCeiling?: string;
  /**
   * §4.3a.1 — a spend the enacting agent proposes to make while enacting a governed
   * composition, checked against each governed step's declared `action_scope.spend`
   * ceiling. A step (or its `uses` target skill) whose declared `max_spend` the proposed
   * `amount` would exceed — or whose `allowed_vendors` excludes the named `vendor`, or
   * whose declared `currency` disagrees with the proposal's — makes the composition
   * unenactable as written (fail-closed). Absent (or neither `amount` nor `vendor` set)
   * means no spend is proposed, so no spend ceiling is evaluated and existing behavior
   * is preserved.
   */
  spend?: { amount?: number; vendor?: string; currency?: string };
  /**
   * §4.3b (v0.32, RFC-0030) — an action the enacting agent proposes to perform while
   * enacting a governed unit, checked against the effective denylist of every step: the
   * UNION of the playbook's own `action_scope.deny` (a blanket prohibition over every
   * step, inline steps included) and the used skill's `action_scope.deny` (§4.3a). A
   * token matching EITHER source is refused, overriding any allow, deny-first,
   * fail-closed — and the refusal is FINAL: a deny-hit raises a notify-only
   * prohibited-attempt marker, never a grant request. Absent (or no token set) means
   * no action is proposed, so no deny is evaluated and existing behavior is preserved.
   */
  action?: { tool?: string; path?: string; capability?: string };
}

export interface PaymentPlan {
  method: string; // the chosen method type, or "none"
  cost?: string; // e.g. "0.002 USDC/request"
  pricePerRequest?: number; // numeric cost for budget arithmetic
  currency?: string;
  affordable: boolean;
}

export interface PlannedUnit {
  id: string;
  path: string;
  intent: string;
  score: number;
  reasons: string[];
  /** Advisory negative-routing annotation (§4.20), e.g. `not_for match: 'end-user login'`. */
  caution?: string;
  payment: PaymentPlan;
  requiresAttestation: boolean;
  loadEligible: boolean;
  /**
   * Declared action scope, verbatim from the manifest (#100). A downstream
   * enforcer (e.g. a runtime spend gate) must be able to read this from the
   * plan itself — without it, the only way to recover a selected skill's
   * action_scope.spend is to re-fetch and re-parse the raw manifest, which
   * both duplicates parsing logic and can drift from what was actually
   * evaluated if the manifest changes between plan and invoke.
   */
  action_scope?: Unit["action_scope"];
  /**
   * Resolved authority ceiling for a governed composition (§3.13) — the effective level
   * and the source that bound it. Present on playbooks that declare, or run under, an
   * authority ceiling; a downstream enforcer reads it to keep enactment within the
   * level the plan was audited at.
   */
  authority?: AuthorityResolution;
  /**
   * The binding `action_scope.spend` ceiling that was evaluated against a proposed spend
   * (§4.3a.1). Present only when the agent proposed a spend and a governed step declares a
   * spend scope; a downstream enforcer reads it to keep enactment within the limit the plan
   * was audited at.
   */
  spend?: SpendResolution;
  /**
   * Escalation grants owed before this composition may be enacted (§3.14, RFC-0026) — one
   * per step whose declared triggers the deterministic planner cannot itself clear. The
   * planner never auto-approves: it surfaces the request so a human or an authority above
   * the agent grants it out of band.
   */
  grantRequests?: GrantRequest[];
  /**
   * Prohibited attempts (§4.3b, v0.32, RFC-0030) — the proposed action matched the
   * effective denylist of a step (playbook deny ∪ skill deny). Unlike `grantRequests`
   * this is a notify-only audit event, NOT a request for permission: no grant, approval,
   * or escalation outcome may enact the denied action. The only way past a deny is a new
   * manifest version that no longer declares it.
   */
  prohibitedAttempts?: ProhibitedAttempt[];
}

/**
 * The resolved authority ceiling for a governed composition (§3.13) — surfaced on the
 * plan so a reviewer can audit the effective level and which declared source set it,
 * without re-deriving the minimum from the raw manifest and the agent's grant.
 */
export interface AuthorityResolution {
  /** The effective authority ceiling — the minimum across every declared source. */
  ceiling: string;
  /** Which declared source set that ceiling ('playbook authority_level' | 'agent grant_ceiling'). */
  bindingSource: string;
}

export interface SkippedUnit {
  id: string;
  reason: string;
  /** Resolved authority ceiling, when an authority source gated or bounded this unit (§3.13). */
  authority?: AuthorityResolution;
  /** Binding spend ceiling, when a proposed spend gated or bounded this unit (§4.3a.1). */
  spend?: SpendResolution;
  /** Escalation grants owed before enactment, when a step declared triggers (§3.14). */
  grantRequests?: GrantRequest[];
  /** Notify-only prohibited-attempt events, when a proposed action hit a deny (§4.3b). */
  prohibitedAttempts?: ProhibitedAttempt[];
}

/**
 * The binding `action_scope.spend` ceiling that a proposed spend was evaluated against
 * (§4.3a.1) — surfaced on the plan so a reviewer can audit the max_spend / allowed_vendors
 * that bound (or would bind) enactment, and which step declared it.
 */
export interface SpendResolution {
  /** The binding `max_spend` ceiling, when the declaring step's scope sets one. */
  maxSpend?: number;
  /** The vendors the declaring step's scope permits, when it lists any. */
  allowedVendors?: string[];
  /** Currency the declared ceiling is denominated in. */
  currency?: string;
  /** Which step declared the binding scope (e.g. "step 'pay' action_scope.spend"). */
  bindingSource: string;
}

/**
 * A structured escalation marker (§3.14, RFC-0026): a step declares triggers
 * (`requires_approval | insufficient_authority_level | confidence_below_threshold`) the
 * deterministic planner cannot itself satisfy, so a grant is owed before the step may be
 * enacted. The planner emits this and never auto-approves.
 */
export interface GrantRequest {
  /** The step that owes a grant before enactment. */
  step: string;
  /** The declared triggers that fired and require an out-of-band grant. */
  triggers: string[];
  /** Human-readable statement of what must be granted. */
  note: string;
}

/**
 * A notify-only prohibited-attempt event (§4.3b, v0.32, RFC-0030): a proposed action
 * matched the effective denylist of a step — the union of the playbook's own
 * `action_scope.deny` and the used skill's. Deliberately a different shape from
 * `GrantRequest`, because it means the opposite thing: a grant request asks for a
 * permission that can be given; a prohibited attempt records a refusal that is FINAL.
 * Resolving it with a grant records acknowledgement and MUST NOT cause enactment —
 * repeated attempts to do forbidden things is a governance signal (misconfiguration,
 * compromise, or probing), and that signal is only trustworthy if the answer at the
 * gate is always no.
 */
export interface ProhibitedAttempt {
  /** The step whose effective deny the proposed action matched. */
  step: string;
  /** The action_scope dimension the token was refused on. */
  dimension: "tools" | "paths" | "capabilities";
  /** The refused token, verbatim from the proposal. */
  token: string;
  /**
   * The deny source(s) that matched — `"playbook action_scope.deny"`, the used
   * skill's (`"skill '<id>' action_scope.deny"`), or both, named in that order
   * (the same auditing shape as the §3.13 binding source).
   */
  bindingSource: string;
  /** Human-readable statement of the refusal — final, never grantable. */
  note: string;
}

export interface FederationPlan {
  id: string;
  url: string;
  selected: boolean;
  reason: string;
  credentialNeeded?: string;
  docsUrl?: string;
  /** Relative path (to the declaring manifest) to a preferred local copy of `url` (#136). */
  localMirror?: string;
}

export interface BudgetPlan {
  rateTier: string;
  requestsPerMinute?: number | "unlimited";
  perRequestCosts: { unit: string; cost: string }[];
  /** Spend ceiling, when the agent planned with one. */
  ceiling?: number;
  currency?: string;
  /** Spend already committed by upstream manifests in this federated walk (omitted when zero). */
  alreadyCommitted?: number;
  /** Total per-request cost of the selected units. */
  projectedSpend?: number;
  remaining?: number;
  note: string;
}

export interface ContextPlan {
  /** Token ceiling, when the agent planned with one. */
  ceiling?: number;
  /** Sum of the selected units' token cost (declared or estimated). */
  projectedTokens?: number;
  remaining?: number;
  /** True when any selected unit's size was estimated from bytes rather than declared. */
  approximate: boolean;
  /** Count of selected units with no declared size — the projection is a lower bound by this many. */
  unmeasured: number;
  note: string;
}

export interface AgentPlan {
  task: string;
  manifest: {
    project: string;
    version: string;
    kcpVersion?: string;
    source?: string;
    /** sha256 of the exact manifest text — attached by the loading layer, so a saved plan pins the bytes it was computed from. */
    sha256?: string;
  };
  trust: { requiresAttestation: boolean; agentCanAttest: boolean; note: string };
  environment?: string;
  asOf: string;
  /** The planner inputs echoed into the artifact — everything `kcp-agent replay` needs to recompute this plan. */
  options: { capabilities: AgentCapabilities; maxUnits: number; strict: boolean; budget?: { amount: number; currency?: string; spent?: number }; contextBudget?: number; grantCeiling?: string; spend?: { amount?: number; vendor?: string; currency?: string }; action?: { tool?: string; path?: string; capability?: string } };
  selected: PlannedUnit[];
  skipped: SkippedUnit[];
  federation: FederationPlan[];
  budget: BudgetPlan;
  context: ContextPlan;
  warnings: string[];
  /** Signature verification result — attached by the loading layer, never by the pure planner. */
  signature?: SignatureResult;
  /** Serving Endpoint Binding check (§3.12 / C22) — present when the manifest declares a serving block. */
  serving?: ServingCheck;
}

const STOPWORDS = new Set([
  "the", "a", "an", "is", "are", "was", "were", "do", "does", "how", "what", "why", "when",
  "where", "which", "who", "to", "of", "in", "on", "for", "and", "or", "i", "we", "you", "it",
  "this", "that", "with", "my", "our", "can", "should", "will", "be", "get", "getting",
]);

/**
 * Tokenize task/metadata text into distinct matchable terms. The first occurrence wins so
 * repeated query words cannot inflate a score. Shared with `validate` so lint and planning
 * use the same Unicode-aware token boundaries.
 */
export function terms(task: string): string[] {
  const tokens = task
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u) // any-script letters/digits — "strømnett" is one term, not two fragments
    .filter((t) => t.length > 2 && !STOPWORDS.has(t));
  return [...new Set(tokens)];
}

export interface ScoreAttribution {
  intent: string[];
  triggers: string[];
  idPath: string[];
}

export interface ScoreResult {
  score: number;
  reasons: string[];
  matches: ScoreAttribution;
}

export interface NegativeRoutingDecision {
  phrase: string;
  matchedTerms: string[];
  strict: boolean;
  detail: string;
  caution?: string;
}

export interface RoutingEvaluation extends ScoreResult {
  baseScore: number;
  baseReasons: string[];
  negative?: NegativeRoutingDecision;
}

/** Return distinct query terms that occur as complete metadata tokens, in query order. */
function matchingTerms(taskTerms: string[], text: string): string[] {
  const queryTerms = [...new Set(taskTerms.map((t) => t.toLowerCase()))];
  const textTerms = new Set(terms(text));
  return queryTerms.filter((t) => textTerms.has(t));
}

/**
 * Corpus-wide document frequency of every metadata term across a manifest's units — the
 * input to rarity weighting (proposal, #171). Each unit contributes a term at most once
 * (a term repeated across a unit's intent/triggers/id/path still counts as df=1 for that
 * unit), over the SAME field union rarity-weighting scores against: intent, triggers, id+path.
 * Pure and manifest-local, consistent with the planner's "no I/O" rule — no external corpus
 * or author-side precomputation needed.
 */
export function computeTermDocumentFrequency(units: readonly Unit[]): Map<string, number> {
  const df = new Map<string, number>();
  for (const unit of units) {
    const unitTerms = new Set<string>([
      ...terms(unit.intent),
      ...terms(unit.triggers.join(" ")),
      ...terms(`${unit.id} ${unit.path}`),
    ]);
    for (const t of unitTerms) df.set(t, (df.get(t) ?? 0) + 1);
  }
  return df;
}

/**
 * A term looks like a code identifier rather than searchable vocabulary: an interior
 * lowercase-to-uppercase transition (camelCase: `taskExecutor`, PascalCase when matched
 * mid-token: `HttpTaskExecutor`) or an underscore (`snake_case`). MUST run on the RAW,
 * pre-lowercase token — `terms()`/`matchingTerms()` lowercase immediately for matching
 * purposes, which is correct for matching but destroys the one signal this needs. This
 * deliberately does NOT catch all-lowercase technical words (`launchctl`, `launchd`) —
 * per real research, shape heuristics alone can't; that's a known, accepted gap, not a bug.
 */
const IDENTIFIER_SHAPE = /[a-z][A-Z]|^[A-Z][a-z]+[A-Z]|_/;
function isIdentifierShaped(rawToken: string): boolean {
  return IDENTIFIER_SHAPE.test(rawToken);
}

/** Same split as `terms()`, but case-preserved — the input `isIdentifierShaped` needs. */
function rawTerms(text: string): string[] {
  return (text ?? "")
    .split(/[^\p{L}\p{N}_]+/u)
    .filter((t) => t.length > 2 && !STOPWORDS.has(t.toLowerCase()));
}

/**
 * For each lowercased term, the fraction of units contributing it where at least one raw
 * occurrence was identifier-shaped (proposal #171 follow-up — the "stdio" case: raw
 * document frequency alone can't distinguish a real vocabulary word from a rare technical
 * identifier that happens to appear in exactly one file). A term that's ALWAYS
 * identifier-shaped wherever it occurs (near 1.0) is a code symbol; a term that's never
 * (near 0.0) is real vocabulary. Pure, manifest-local, same inputs as df.
 */
export function computeIdentifierShapeFractions(units: readonly Unit[]): Map<string, number> {
  const shapedUnitCount = new Map<string, number>();
  const totalUnitCount = new Map<string, number>();
  for (const unit of units) {
    const raw = [
      ...rawTerms(unit.intent),
      ...rawTerms(unit.triggers.join(" ")),
      ...rawTerms(`${unit.id} ${unit.path}`),
    ];
    const seen = new Set<string>();
    const seenShaped = new Set<string>();
    for (const tok of raw) {
      const lower = tok.toLowerCase();
      seen.add(lower);
      if (isIdentifierShaped(tok)) seenShaped.add(lower);
    }
    for (const lower of seen) {
      totalUnitCount.set(lower, (totalUnitCount.get(lower) ?? 0) + 1);
      if (seenShaped.has(lower)) shapedUnitCount.set(lower, (shapedUnitCount.get(lower) ?? 0) + 1);
    }
  }
  const fractions = new Map<string, number>();
  for (const [term, total] of totalUnitCount) fractions.set(term, (shapedUnitCount.get(term) ?? 0) / total);
  return fractions;
}

/**
 * Rarity context for scoreUnit's optional idf-weighted path (proposal, #171):
 * document frequency per term plus the unit count it was computed over.
 * `identifierShapeFraction`, when present (opt-in via `PlanOptions.vocabAware`, a
 * follow-up proposal, NOT part of the measured #172 result), DAMPENS — never excludes —
 * the idf weight of terms that look like code identifiers most of the time they occur,
 * plus a modest extra discount for hapax (df=1) terms, which are overwhelmingly file-
 * local identifiers rather than searchable vocabulary. Deliberately multiplicative and
 * bounded (never below a floor) rather than a hard filter — #171's coordination-match
 * experiment showed a hard exclusion rule catastrophically regresses real queries; this
 * stays a reweighting, the worst case is "no better than plain idf", never "zero results".
 */
export interface RarityContext {
  df: Map<string, number>;
  totalUnits: number;
  identifierShapeFraction?: Map<string, number>;
}

/**
 * idf-style weight for one matched term: rarer terms (low df) weight higher, terms that
 * appear in every unit floor at a small positive weight rather than hitting zero (a
 * universally-shared term still carries the field's base signal, just discounted).
 * `+1` smoothing on both sides avoids divide-by-zero and a log of a non-positive number.
 */
function idfWeight(term: string, rarity: RarityContext): number {
  const df = rarity.df.get(term) ?? 1;
  let w = Math.log((rarity.totalUnits + 1) / df + 1);
  if (rarity.identifierShapeFraction) {
    const shapeFrac = rarity.identifierShapeFraction.get(term) ?? 0;
    w *= Math.max(0.3, 1 - shapeFrac); // floor at 0.3 -- dampen, never zero out
    if (df === 1) w *= 0.6; // hapax extra discount: almost always a file-local identifier
  }
  return w;
}

/**
 * Score a unit using exact Unicode tokens. An inflected or other intended variant must be
 * declared explicitly in `triggers`; arbitrary character substrings are not aliases.
 *
 * `rarity`, when given (opt-in via `PlanOptions.rarityWeighted`, proposal #171), replaces
 * each field's flat `matchCount * fieldWeight` with `sum(idf(term) for term in matches) *
 * fieldWeight` — same field-importance ordering (triggers > intent > id/path), but a
 * coincidental match on a term shared by many units now contributes less than a match on
 * a term that appears almost nowhere else.
 *
 * `coordination`, when true (opt-in via `PlanOptions.coordinationMatch`, proposal #171,
 * Lucene's historical `minimum_should_match` + coordination factor): a unit must match a
 * minimum fraction of the query's distinct terms to be considered relevant at ALL (every
 * term for a <=2-term query, ~75% otherwise) — a unit matching only one of three query
 * terms is excluded outright, not merely down-ranked — then the surviving score is scaled
 * by matchedTerms/queryTerms. Complementary to `rarity`, not an alternative: it fixes the
 * same single-generic-word-tie failure by exclusion rather than down-weighting, and the
 * two compose (coordination scales whichever score — flat or rarity-weighted — it's given).
 *
 * Both omitted (the default): byte-for-byte the existing flat-count scoring — no behavior
 * change unless a caller opts in.
 */
export function scoreUnit(unit: Unit, taskTerms: string[], rarity?: RarityContext, coordination?: boolean): ScoreResult {
  const matches: ScoreAttribution = {
    intent: matchingTerms(taskTerms, unit.intent),
    triggers: matchingTerms(taskTerms, unit.triggers.join(" ")),
    idPath: matchingTerms(taskTerms, `${unit.id} ${unit.path}`),
  };
  const weight = (termsMatched: string[]): number =>
    rarity ? termsMatched.reduce((sum, t) => sum + idfWeight(t, rarity), 0) : termsMatched.length;
  let score = weight(matches.intent) * 3 + weight(matches.triggers) * 4 + weight(matches.idPath) * 2;
  const reasons: string[] = [];
  if (matches.intent.length) reasons.push(`intent matches ${matches.intent.length} term(s): ${JSON.stringify(matches.intent)}`);
  if (matches.triggers.length) reasons.push(`triggers match ${matches.triggers.length} term(s): ${JSON.stringify(matches.triggers)}`);
  if (matches.idPath.length) reasons.push(`id/path matches ${matches.idPath.length} term(s): ${JSON.stringify(matches.idPath)}`);

  if (coordination) {
    const queryTermCount = new Set(taskTerms.map((t) => t.toLowerCase())).size;
    if (queryTermCount > 0) {
      const distinctMatched = new Set([...matches.intent, ...matches.triggers, ...matches.idPath]).size;
      const minRequired = queryTermCount <= 2 ? queryTermCount : Math.ceil(queryTermCount * 0.75);
      if (distinctMatched < minRequired) {
        reasons.push(`coordination: ${distinctMatched}/${queryTermCount} distinct term(s) matched, below the minimum ${minRequired} — excluded`);
        return { score: 0, reasons, matches };
      }
      const coordFactor = distinctMatched / queryTermCount;
      score *= coordFactor;
      reasons.push(`coordination factor ${coordFactor.toFixed(2)} (${distinctMatched}/${queryTermCount} distinct terms matched)`);
    }
  }

  return { score, reasons, matches };
}

/**
 * Canonical positive + negative routing evaluation, shared by plan and trace so score,
 * term attribution, demotion, and strict exclusion cannot drift. Advisory `not_for`
 * deterministically halves the score (floor, minimum 1), matching the KCP query bridge.
 */
export function evaluateRouting(unit: Unit, taskTerms: string[], rarity?: RarityContext, coordination?: boolean): RoutingEvaluation {
  const positive = scoreUnit(unit, taskTerms, rarity, coordination);
  const queryTerms = [...new Set(taskTerms.map((t) => t.toLowerCase()))];
  let phrase: string | undefined;
  let matchedTerms: string[] = [];
  for (const entry of unit.not_for ?? []) {
    const hits = matchingTerms(queryTerms, entry);
    if (hits.length > 0) {
      phrase = entry;
      matchedTerms = hits;
      break;
    }
  }
  if (!phrase || positive.score === 0) {
    return { ...positive, baseScore: positive.score, baseReasons: positive.reasons };
  }

  const strict = unit.not_for_strict === true;
  const matched = JSON.stringify(matchedTerms);
  if (strict) {
    return {
      ...positive,
      baseScore: positive.score,
      baseReasons: positive.reasons,
      negative: {
        phrase,
        matchedTerms,
        strict: true,
        detail: `not_for declares it does not serve '${phrase}'`,
      },
    };
  }

  const score = Math.max(1, Math.floor(positive.score / 2));
  const detail = `not_for advisory match '${phrase}' (matched term(s): ${matched}); score demoted from ${positive.score} to ${score}`;
  return {
    ...positive,
    baseScore: positive.score,
    baseReasons: positive.reasons,
    score,
    reasons: [...positive.reasons, detail],
    negative: {
      phrase,
      matchedTerms,
      strict: false,
      detail,
      caution: `not_for match: '${phrase}'`,
    },
  };
}

/** UTC "today" as YYYY-MM-DD, without relying on locale. */
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/** @internal — exported for the trace module; not part of the public API contract. */
export function temporalStatus(unit: Unit, asOf: string): "active" | "future" | "expired" {
  const t = unit.temporal;
  if (!t) return "active";
  if (t.valid_from && t.valid_from > asOf) return "future";
  if (t.valid_until && t.valid_until < asOf) return "expired";
  return "active";
}

/**
 * Supersession precedence (spec §4.22, v0.25.1): validity windows may overlap
 * during transitions, and `superseded_by` disambiguates the overlap — a unit
 * whose declared successor is itself selectable SHOULD NOT be selected.
 * Returns the successor id when it is active as of `asOf` and audience-eligible.
 */
/** @internal — exported for the trace module; not part of the public API contract. */
export function selectableSuccessor(unit: Unit, manifest: Manifest, asOf: string, role: string): string | undefined {
  const succId = unit.temporal?.superseded_by;
  if (!succId) return undefined;
  const succ = manifest.units.find((u) => u.id === succId);
  if (!succ || succ.deprecated) return undefined;
  if (temporalStatus(succ, asOf) !== "active") return undefined;
  if (succ.audience.length > 0 && !succ.audience.includes(role)) return undefined;
  return succId;
}

/** Choose the first payment method the agent supports, from a unit/root payment block.
 *  @internal — exported for the trace module; not part of the public API contract. */
export function planPayment(payment: Unit["payment"], caps: AgentCapabilities): PaymentPlan {
  const methods = payment?.methods;
  if (!methods || methods.length === 0) {
    return { method: "free", cost: undefined, affordable: true }; // no payment declared = free
  }
  for (const m of methods) {
    if (!caps.paymentMethods.includes(m.type)) continue;
    if (m.type === "free") return { method: "free", affordable: true };
    if (m.type === "x402") {
      const price = Number(m.price_per_request);
      return {
        method: "x402",
        cost: `${m.price_per_request} ${m.currency}/request`,
        pricePerRequest: Number.isNaN(price) ? undefined : price,
        currency: m.currency,
        affordable: true,
      };
    }
    return { method: m.type, affordable: true };
  }
  const need = methods.map((m) => m.type).filter((t) => t !== "free");
  return { method: `needs ${need.join(" or ")}`, affordable: false };
}

/** Round away float noise in currency arithmetic. */
const money = (n: number): number => Number(n.toFixed(6));

/** Thousands-separated integer for readable token arithmetic (1240 → "1,240"). */
const fmtTokens = (n: number): string => Math.round(n).toLocaleString("en-US");

/**
 * The token cost the planner should weigh for a unit, computed from metadata
 * BEFORE any fetch (audit-before-action). Declared `size_tokens` is faithful;
 * `bytes/4` is a deterministic estimate; neither declared means unmeasured.
 */
export function unitTokens(unit: Unit): { tokens?: number; approximate: boolean; measured: boolean } {
  if (unit.size_tokens !== undefined) return { tokens: unit.size_tokens, approximate: false, measured: true };
  if (unit.bytes !== undefined) return { tokens: Math.ceil(unit.bytes / 4), approximate: true, measured: true };
  return { tokens: undefined, approximate: false, measured: false };
}

/**
 * §3.13 (v0.27) — the canonical authority ladder, ascending. A manifest MAY declare its
 * own `authority_level_scale`; absent, this is the scale every `authority_level` is ranked
 * against. observe < explain < suggest < prepare < commit.
 */
export const DEFAULT_AUTHORITY_SCALE: readonly string[] = ["observe", "explain", "suggest", "prepare", "commit"] as const;

/**
 * Resolve a `kind: playbook`'s effective authority ceiling and report the first step that
 * exceeds it — §3.13. The effective authority is the MINIMUM ('laveste av') across every
 * declared ceiling source: the playbook's own `authority_level` and the enacting
 * agent/tenant grant (`grantCeiling`). A source can only lower the ceiling, never raise it.
 *
 * Fail-closed: a level absent from the scale ranks below everything (rank -1), so an
 * unrecognised ceiling blocks every step and an unrecognised step level is refused against
 * any real ceiling. Returns `{}` when no source declares a ceiling, so a composition with
 * no authority declaration keeps its existing planning behavior.
 */
export function resolveAuthorityCeiling(
  unit: Unit,
  scale: readonly string[] = DEFAULT_AUTHORITY_SCALE,
  grantCeiling?: string,
): { ceiling?: AuthorityResolution; violation?: { step: string; required: string } } {
  const sources: { level: string; source: string }[] = [];
  if (unit.authority_level !== undefined) sources.push({ level: unit.authority_level, source: "playbook authority_level" });
  if (grantCeiling !== undefined) sources.push({ level: grantCeiling, source: "agent grant_ceiling" });
  if (sources.length === 0) return {}; // no ceiling declared — keep existing behavior
  const rankOf = (lvl: string): number => scale.indexOf(lvl);
  // The binding ceiling is the lowest-ranked source (the minimum).
  let bound = sources[0];
  for (const s of sources) if (rankOf(s.level) < rankOf(bound.level)) bound = s;
  const ceiling: AuthorityResolution = { ceiling: bound.level, bindingSource: bound.source };
  const ceilingRank = rankOf(bound.level);
  for (const step of unit.steps ?? []) {
    if (step.authority_level === undefined) continue; // step declares no level — not gated
    const reqRank = rankOf(step.authority_level);
    // Fail-closed: an unrecognised step level (reqRank -1) is refused against a real
    // ceiling, and a recognised level above the ceiling is refused.
    if (reqRank < 0 || reqRank > ceilingRank) {
      return { ceiling, violation: { step: step.id, required: step.authority_level } };
    }
  }
  return { ceiling };
}

/**
 * §4.3a.1 — resolve the binding `action_scope.spend` ceiling for a governed unit and report
 * the first step whose declared scope a proposed spend would exceed. For a `kind: playbook`
 * each step's ceiling is the `action_scope.spend` of the skill it `uses` (a step names the
 * unit it enacts, and that unit's scope is what actually spends); a bare governed unit is
 * checked against its own `action_scope.spend`. A step is refused when the proposed `amount`
 * exceeds `max_spend`, when the proposed `vendor` is outside a declared `allowed_vendors`, or
 * when the proposal's currency disagrees with the declared one (fail-closed: an unmatched
 * currency can't be compared, so it is refused rather than admitted).
 *
 * Returns `{}` when no spend is proposed or no governed step declares a spend scope, so a
 * composition with no spend declaration (or an agent proposing none) keeps existing behavior.
 */
export function resolveSpendScope(
  unit: Unit,
  manifest: Manifest,
  proposed?: { amount?: number; vendor?: string; currency?: string },
): { limit?: SpendResolution; violation?: { step: string; detail: string } } {
  if (!proposed || (proposed.amount === undefined && proposed.vendor === undefined)) return {};
  // The (step, declared-spend-scope) pairs this unit puts under a spend ceiling.
  const scopes: { step: string; spend: NonNullable<NonNullable<Unit["action_scope"]>["spend"]> }[] = [];
  if (unit.kind === "playbook" && unit.steps) {
    for (const step of unit.steps) {
      const target = step.uses ? manifest.units.find((u) => u.id === step.uses) : undefined;
      const spend = target?.action_scope?.spend ?? (step.uses ? undefined : unit.action_scope?.spend);
      if (spend) scopes.push({ step: step.id, spend });
    }
  } else if (unit.action_scope?.spend) {
    scopes.push({ step: unit.id, spend: unit.action_scope.spend });
  }
  if (scopes.length === 0) return {};

  const limitOf = (step: string, spend: (typeof scopes)[number]["spend"]): SpendResolution => ({
    ...(spend.max_spend !== undefined ? { maxSpend: spend.max_spend } : {}),
    ...(spend.allowed_vendors && spend.allowed_vendors.length > 0 ? { allowedVendors: spend.allowed_vendors } : {}),
    ...(spend.currency !== undefined ? { currency: spend.currency } : {}),
    bindingSource: `step '${step}' action_scope.spend`,
  });

  for (const { step, spend } of scopes) {
    // vendor: a proposal that names a vendor outside a declared allow-list is refused.
    if (proposed.vendor !== undefined && spend.allowed_vendors && spend.allowed_vendors.length > 0 &&
        !spend.allowed_vendors.includes(proposed.vendor)) {
      return { limit: limitOf(step, spend), violation: { step, detail: `names vendor '${proposed.vendor}', outside allowed_vendors ${JSON.stringify(spend.allowed_vendors)}` } };
    }
    if (proposed.amount !== undefined && spend.max_spend !== undefined) {
      // currency: an unmatched denomination can't be compared — fail closed.
      if (spend.currency !== undefined && proposed.currency !== undefined && spend.currency !== proposed.currency) {
        return { limit: limitOf(step, spend), violation: { step, detail: `proposed ${proposed.amount} ${proposed.currency} cannot be checked against a ${spend.currency} ceiling (currency mismatch)` } };
      }
      if (proposed.amount > spend.max_spend + 1e-9) {
        return { limit: limitOf(step, spend), violation: { step, detail: `proposed spend ${proposed.amount} exceeds max_spend ${spend.max_spend}` } };
      }
    }
  }
  // No violation — surface the most restrictive (lowest max_spend) scope as the binding limit.
  let bound = scopes[0];
  for (const s of scopes) {
    if ((s.spend.max_spend ?? Infinity) < (bound.spend.max_spend ?? Infinity)) bound = s;
  }
  return { limit: limitOf(bound.step, bound.spend) };
}

/**
 * §4.3b (v0.32, RFC-0030) — adjudicate a proposed action against the effective denylist of
 * every step of a governed unit and report the first prohibited attempt. For a `kind:
 * playbook` each step's effective deny is the UNION of the playbook's own
 * `action_scope.deny` — a blanket prohibition over every step, inline (`action`) steps
 * included, the first scope bound an inline step has ever had — and the `action_scope.deny`
 * of the skill the step `uses` (§4.3a). A token matching EITHER source is refused,
 * overriding any allow; the matching source(s) are named as the binding source, both when
 * both match. A bare governed unit is checked against its own deny (§4.3a, unchanged).
 *
 * Only the deny side is adjudicated here: the rest of the playbook's action_scope envelope
 * stays a declaration for review, not a grant — an enforced playbook-level allow could
 * widen a step beyond its skill's scope and is unsound when the steps' union is not
 * computable, while a deny only ever removes, so it needs no union to be sound.
 *
 * Returns `{}` when no action is proposed or no deny source matches, so a composition with
 * no prohibition (or an agent proposing nothing) keeps existing behavior.
 */
export function resolveDenyScope(
  unit: Unit,
  manifest: Manifest,
  proposed?: { tool?: string; path?: string; capability?: string },
): { prohibited?: ProhibitedAttempt } {
  if (!proposed) return {};
  const requests: { dimension: "tools" | "paths" | "capabilities"; token: string }[] = [];
  if (proposed.tool !== undefined) requests.push({ dimension: "tools", token: proposed.tool });
  if (proposed.path !== undefined) requests.push({ dimension: "paths", token: proposed.path });
  if (proposed.capability !== undefined) requests.push({ dimension: "capabilities", token: proposed.capability });
  if (requests.length === 0) return {};

  // The (step, deny-source) pairs this unit puts under a prohibition. The playbook's own
  // deny binds every step — including inline steps, which have no `uses` unit to attach
  // scope enforcement to (§4.3b enforces at the orchestration gate instead).
  const steps: { step: string; playbookScope?: NonNullable<Unit["action_scope"]>; skillScope?: NonNullable<Unit["action_scope"]>; skillId?: string }[] = [];
  if (unit.kind === "playbook" && unit.steps) {
    for (const step of unit.steps) {
      const target = step.uses ? manifest.units.find((u) => u.id === step.uses) : undefined;
      steps.push({ step: step.id, playbookScope: unit.action_scope, skillScope: target?.action_scope, skillId: step.uses });
    }
  } else {
    steps.push({ step: unit.id, skillScope: unit.action_scope, skillId: unit.id });
  }

  for (const s of steps) {
    for (const r of requests) {
      const byPlaybook = deniesToken(s.playbookScope, r.dimension, r.token);
      const bySkill = deniesToken(s.skillScope, r.dimension, r.token);
      if (!byPlaybook && !bySkill) continue;
      const sources: string[] = [];
      if (byPlaybook) sources.push("playbook action_scope.deny");
      if (bySkill) sources.push(`skill '${s.skillId}' action_scope.deny`);
      const bindingSource = sources.join(" and ");
      return {
        prohibited: {
          step: s.step,
          dimension: r.dimension,
          token: r.token,
          bindingSource,
          note:
            `prohibited attempt: '${r.token}' (${r.dimension}) matches ${bindingSource} — ` +
            `refused finally, not grantable; a grant against this event records acknowledgement ` +
            `and does not enact (§4.3b, RFC-0030)`,
        },
      };
    }
  }
  return {};
}

/**
 * §3.14 (RFC-0026) — evaluate a playbook's per-step escalation triggers during planning and
 * emit a grant_request for each step that owes an out-of-band grant. The triggers are
 * disjunctive; the deterministic planner can only *clear* `insufficient_authority_level`
 * (when the step's authority is within the resolved ceiling) — `requires_approval`,
 * `confidence_below_threshold`, and any other declared trigger it cannot satisfy fail
 * closed and require a grant. The planner never auto-approves.
 */
export function evaluateEscalation(
  unit: Unit,
  authorityViolationStep?: string,
): GrantRequest[] {
  const out: GrantRequest[] = [];
  for (const step of unit.steps ?? []) {
    const triggers = step.escalation;
    if (!triggers || triggers.length === 0) continue;
    const fired: string[] = [];
    for (const t of triggers) {
      // `insufficient_authority_level` fires only when the authority ceiling is actually
      // exceeded (the one trigger the planner can prove is satisfied when it isn't).
      if (t === "insufficient_authority_level") {
        if (authorityViolationStep === step.id) fired.push(t);
      } else {
        fired.push(t);
      }
    }
    if (fired.length > 0) {
      out.push({
        step: step.id,
        triggers: fired,
        note: `step '${step.id}' declares escalation ${JSON.stringify(fired)} — a grant is owed before enactment (not auto-approved) — §3.14`,
      });
    }
  }
  return out;
}

/** Build the ContextPlan from the finally-selected units and the token ceiling. */
function planContext(
  manifest: Manifest,
  selected: PlannedUnit[],
  ceiling: number | undefined,
): ContextPlan {
  const byId = new Map(manifest.units.map((u) => [u.id, u] as const));
  let projectedTokens = 0;
  let approximate = false;
  let unmeasured = 0;
  for (const s of selected) {
    if (!s.loadEligible) continue; // only units that will actually load consume the window
    const info = unitTokens(byId.get(s.id) ?? ({} as Unit));
    if (!info.measured) { unmeasured++; continue; }
    projectedTokens += info.tokens ?? 0;
    if (info.approximate) approximate = true;
  }
  if (ceiling === undefined) {
    return { approximate, unmeasured, note: "no context budget set." };
  }
  const remaining = ceiling - projectedTokens;
  const flags = [approximate ? "some sizes estimated" : "", unmeasured ? `${unmeasured} unmeasured` : ""].filter(Boolean);
  return {
    ceiling,
    projectedTokens,
    remaining,
    approximate,
    unmeasured,
    note: `projected ${fmtTokens(projectedTokens)} of ${fmtTokens(ceiling)} tokens; ${fmtTokens(remaining)} remaining${flags.length ? ` (${flags.join(", ")})` : ""}.`,
  };
}

/** Resolve the rate-limit tier the agent falls into, and its per-minute ceiling. */
function planBudget(
  manifest: Manifest,
  caps: AgentCapabilities,
  selected: PlannedUnit[],
  budget?: { amount: number; currency?: string; spent?: number }
): BudgetPlan {
  const rl = manifest.rate_limits;
  let tier = "default";
  if (caps.paymentMethods.includes("subscription") && rl?.premium) tier = "premium";
  else if (caps.credentials.length > 0 && rl?.authenticated) tier = "authenticated";
  const tierBlock = rl ? (rl as Record<string, { requests_per_minute?: number | "unlimited" }>)[tier] : undefined;
  // Budget concerns what will actually be loaded: only load-eligible units are
  // charged by the greedy selection, so cost projection matches it exactly.
  const loadable = selected.filter((u) => u.loadEligible);
  const perRequestCosts = loadable
    .filter((u) => u.payment.method === "x402" && u.payment.cost)
    .map((u) => ({ unit: u.id, cost: u.payment.cost as string }));
  const projectedSpend = money(
    loadable.reduce((sum, u) => sum + (u.payment.pricePerRequest ?? 0), 0)
  );
  const currency = budget?.currency ?? "USDC";
  const spent = money(budget?.spent ?? 0);
  const remaining = budget ? money(budget.amount - spent - projectedSpend) : undefined;
  return {
    rateTier: tier,
    requestsPerMinute: tierBlock?.requests_per_minute,
    perRequestCosts,
    ...(budget
      ? {
          ceiling: budget.amount,
          currency,
          ...(spent > 0 ? { alreadyCommitted: spent } : {}),
          projectedSpend,
          remaining,
        }
      : {}),
    note: budget
      ? `projected spend ${projectedSpend}${spent > 0 ? ` (+${spent} committed upstream)` : ""} of ${budget.amount} ${currency}; ${remaining} remaining.`
      : perRequestCosts.length > 0
        ? `${perRequestCosts.length} selected unit(s) are pay-per-request; budget before loading.`
        : "all selected units are free to load at the resolved tier.",
  };
}

/** Produce a deterministic, inspectable plan. Pure — no I/O, no model. */
export function plan(manifest: Manifest, task: string, options: PlanOptions = {}): AgentPlan {
  const caps: AgentCapabilities = { ...DEFAULT_CAPABILITIES, ...options.capabilities };
  const asOf = options.asOf ?? todayUtc();
  const maxUnits = options.maxUnits ?? 5;
  const warnings: string[] = [];
  const taskTerms = terms(task);
  if (taskTerms.length === 0) warnings.push("task produced no search terms after stopword removal");
  // Proposal #171: computed once per plan() call, not per unit — O(units) either way,
  // but no reason to redo the corpus-wide term scan for every unit scored against it.
  const rarity: RarityContext | undefined = options.rarityWeighted
    ? {
        df: computeTermDocumentFrequency(manifest.units),
        totalUnits: manifest.units.length,
        ...(options.vocabAware ? { identifierShapeFraction: computeIdentifierShapeFractions(manifest.units) } : {}),
      }
    : undefined;

  // Serving Endpoint Binding (§16.5 C22): the manifest's source is the final
  // post-redirect retrieval URL (set by the loading layer). If it is not in
  // the declared serving.manifest list, the plan must not tier above `known`
  // and must warn naming both the retrieval URL and the declared list. Pure —
  // both inputs are already on the manifest.
  const serving = checkServing(manifest.serving, manifest.source);
  if (serving?.status === "unbound") warnings.push(`serving binding: ${serving.detail}`);

  const ar = manifest.trust?.agent_requirements;
  const requiresAttestation = !!ar?.require_attestation;
  const agentCanAttest =
    !requiresAttestation ||
    (!!caps.attestationProvider && (ar?.trusted_providers ?? []).includes(caps.attestationProvider));

  const selected: PlannedUnit[] = [];
  const skipped: SkippedUnit[] = [];
  // Deterministic tie-break inputs (proposal #171/#172 follow-up) — NOT part of the
  // public PlannedUnit shape (the JSON contract stays exactly as it was), just a sort
  // key: more distinct matched terms, then a precision-field (id/path) hit, beats a
  // same-score unit that only matched on one generic shared word. fzf-style ordered
  // deterministic tie-breaks, same idea as its FuzzyMatchV2 scorer's fixed key order.
  const tieBreakInfo = new Map<string, { totalMatched: number; idPathHit: boolean }>();

  for (const unit of manifest.units) {
    // audience gate
    if (unit.audience.length > 0 && !unit.audience.includes(caps.role)) {
      skipped.push({ id: unit.id, reason: `audience ${JSON.stringify(unit.audience)} excludes role '${caps.role}'` });
      continue;
    }

    // score first, then apply negative routing before temporal/top-N filtering (§15.11).
    // evaluateRouting is also the trace's sole source for these decisions (#152).
    const routing = evaluateRouting(unit, taskTerms, rarity, options.coordinationMatch);
    if (routing.baseScore === 0) {
      skipped.push({ id: unit.id, reason: "no task-relevance match" });
      continue;
    }
    tieBreakInfo.set(unit.id, {
      totalMatched: routing.matches.intent.length + routing.matches.triggers.length + routing.matches.idPath.length,
      idPathHit: routing.matches.idPath.length > 0,
    });
    if (routing.negative?.strict) {
      skipped.push({ id: unit.id, reason: routing.negative.detail });
      continue;
    }
    const { score, reasons } = routing;

    // temporal
    const ts = temporalStatus(unit, asOf);
    if (ts === "future") { skipped.push({ id: unit.id, reason: `not active until ${unit.temporal?.valid_from}` }); continue; }
    if (ts === "expired") {
      const succ = unit.temporal?.superseded_by ? ` (superseded by ${unit.temporal.superseded_by})` : "";
      skipped.push({ id: unit.id, reason: `expired ${unit.temporal?.valid_until}${succ}` });
      continue;
    }
    if (unit.deprecated) { skipped.push({ id: unit.id, reason: "deprecated" }); continue; }

    // supersession precedence over temporal overlap (spec §4.22, v0.25.1)
    const successor = selectableSuccessor(unit, manifest, asOf, caps.role);
    if (successor) {
      skipped.push({ id: unit.id, reason: `superseded by ${successor} (successor active)` });
      continue;
    }

    // skill eligibility: a governed procedure (kind: skill, and kind: playbook since
    // v0.29) fails closed — load/invoke-eligible only with an explicit grant
    // (load_eligible: true). Ungoverned kinds and granted procedures pass. Soft-gate
    // so --trace shows the verdict; strict mode converts it to a skip below.
    //
    // This condition is duplicated in trace.ts, which reimplements the cascade to
    // produce per-gate verdicts. The two must agree or the trace stops explaining the
    // plan — and #118 is what divergence costs: the literal `kind === "skill"` test let
    // a playbook through both copies, so the planner refused a skill while offering the
    // playbook that invokes it at commit. Change one, change the other.
    let loadEligible = true;
    if ((unit.kind === "skill" || unit.kind === "playbook") && unit.load_eligible !== true) {
      loadEligible = false;
      reasons.push(`kind: ${unit.kind} not invoke-eligible: no explicit eligibility grant`);
    }

    // §4.3c (KCP v0.30, RFC-0028): eligibility does not compose. A grant on a playbook
    // does not reach the units its steps name, so a granted playbook whose step `uses`
    // an ungranted unit cannot be enacted as written — the v0.30 validator makes it a
    // manifest error, and offering it here hands an agent a procedure whose first step
    // invokes something it may not invoke (#123).
    //
    // Same failure class as #118 with the direction reversed: that was an ungranted
    // playbook being offered, this is a granted playbook whose parts are not.
    if (unit.kind === "playbook" && loadEligible && unit.steps) {
      for (const step of unit.steps) {
        if (!step.uses) continue;
        const target = manifest.units.find((u) => u.id === step.uses);
        if (target && target.load_eligible !== true) {
          loadEligible = false;
          reasons.push(
            `step '${step.id}' uses '${step.uses}', which is not invoke-eligible — a grant on a playbook does not compose to the units its steps name (§4.3c)`,
          );
          break;
        }
      }
    }

    // §3.13 authority ceiling: a step may not act above the effective authority ceiling —
    // the MINIMUM across the playbook's declared `authority_level` and the enacting
    // agent/tenant grant (options.grantCeiling). The parser read `authority_level` but the
    // planner never gated on it, so a granted, compose-clean playbook could carry a commit
    // step under a prepare ceiling and be selected with no authority check. Fail-closed: a
    // step demanding more than the ceiling makes the composition unenactable as written.
    // Mirrored in trace.ts (skill_eligibility gate) — change one, change the other.
    let authority: AuthorityResolution | undefined;
    let authorityViolationStep: string | undefined;
    if (unit.kind === "playbook" && loadEligible && unit.steps) {
      const res = resolveAuthorityCeiling(unit, manifest.authority_level_scale ?? DEFAULT_AUTHORITY_SCALE, options.grantCeiling);
      authority = res.ceiling;
      if (res.violation && res.ceiling) {
        loadEligible = false;
        authorityViolationStep = res.violation.step;
        reasons.push(
          `step '${res.violation.step}' requires '${res.violation.required}' authority, above the resolved ceiling '${res.ceiling.ceiling}' (bound by ${res.ceiling.bindingSource}) — §3.13`,
        );
      }
    }

    // §4.3a.1 action_scope.spend: a proposed spend threaded through planning may not exceed a
    // governed step's declared max_spend, nor name a vendor outside its allowed_vendors. The
    // parser read action_scope.spend and the plan already surfaces it, but nothing gated on
    // it — a proposed spend over a step's ceiling was selected with no check. Fail-closed: an
    // over-budget/forbidden-vendor step makes the composition unenactable as written.
    // Mirrored in trace.ts (skill_eligibility gate) — change one, change the other.
    let spend: SpendResolution | undefined;
    if (options.spend && (options.spend.amount !== undefined || options.spend.vendor !== undefined)) {
      const res = resolveSpendScope(unit, manifest, options.spend);
      spend = res.limit;
      if (res.violation && loadEligible) {
        loadEligible = false;
        reasons.push(`step '${res.violation.step}' ${res.violation.detail} — §4.3a.1`);
      }
    }

    // §4.3b (v0.32, RFC-0030) playbook-level prohibitions and deny finality: a proposed
    // action threaded through planning is checked against the effective denylist of every
    // step — the UNION of the playbook's own action_scope.deny (a blanket prohibition
    // over every step, inline steps included) and the used skill's (§4.3a). A match in
    // either refuses, overriding any allow, with the matching source(s) named as the
    // binding source. The refusal is FINAL: what the plan raises is a notify-only
    // prohibited-attempt marker, never a grant request — no approval or escalation
    // outcome may enact a denied action; the only way past a deny is a new, reviewed
    // manifest version that no longer declares it.
    // Mirrored in trace.ts (skill_eligibility gate) — change one, change the other.
    let prohibitedAttempts: ProhibitedAttempt[] | undefined;
    let prohibitedStep: string | undefined;
    if (options.action && (options.action.tool !== undefined || options.action.path !== undefined || options.action.capability !== undefined)) {
      const res = resolveDenyScope(unit, manifest, options.action);
      if (res.prohibited) {
        prohibitedAttempts = [res.prohibited];
        prohibitedStep = res.prohibited.step;
        loadEligible = false;
        reasons.push(
          `step '${res.prohibited.step}' attempts '${res.prohibited.token}' (${res.prohibited.dimension}), denied by ${res.prohibited.bindingSource} — refused finally, not grantable (§4.3b, RFC-0030)`,
        );
      }
    }

    // §3.14 escalation triggers: a step declaring `requires_approval` / a triggered
    // `insufficient_authority_level` / `confidence_below_threshold` owes an out-of-band grant
    // before enactment. Emitted as a structured marker on the plan entry (selected or
    // skipped); the planner never auto-approves, and — unlike the gates above — a mere
    // approval requirement does not by itself refuse the step. A step with a deny-hit
    // raises NO grant request: a deny is never grantable (§4.3b, RFC-0030), so there is
    // nothing to ask for — the prohibited-attempt marker above is the only event raised.
    let grantRequests: GrantRequest[] | undefined;
    if (unit.kind === "playbook" && unit.steps) {
      const gr = evaluateEscalation(unit, authorityViolationStep).filter((g) => g.step !== prohibitedStep);
      if (gr.length > 0) grantRequests = gr;
    }

    // trust: restricted units need attestation the agent can present
    const unitRequiresAttestation = requiresAttestation && unit.access === "restricted";
    if (unitRequiresAttestation && !agentCanAttest) {
      loadEligible = false;
      reasons.push("restricted: requires attestation the agent cannot present");
    }
    // economics
    const payment = planPayment(unit.payment ?? manifest.payment, caps);
    if (!payment.affordable) { loadEligible = false; reasons.push(`unaffordable: ${payment.method}`); }
    // access: authenticated/restricted needs a credential. Payment never
    // substitutes for identity — `access` declares the authentication axis
    // only (spec §4.11, v0.25.1), and a genuinely gated+paid unit requires
    // auth *before* payment (RFC-0005). An anonymous-paid unit is declared
    // `access: public` with a payment block, so it never reaches this gate.
    if ((unit.access === "authenticated" || unit.access === "restricted") && caps.credentials.length === 0) {
      reasons.push(`access '${unit.access}': agent holds no credentials`);
      if (unit.access === "restricted") loadEligible = false;
      if (payment.method === "x402") {
        reasons.push(
          `hint: '${unit.access}' + x402 — if this unit is anonymous-paid the manifest should mark it public (spec §4.11, v0.25.1)`
        );
      }
    }

    if (options.strict && !loadEligible) {
      skipped.push({
        id: unit.id, reason: reasons[reasons.length - 1] ?? "not load-eligible",
        ...(authority ? { authority } : {}),
        ...(spend ? { spend } : {}),
        ...(grantRequests ? { grantRequests } : {}),
        ...(prohibitedAttempts ? { prohibitedAttempts } : {}),
      });
      continue;
    }
    selected.push({
      id: unit.id, path: unit.path, intent: unit.intent, score, reasons,
      ...(routing.negative?.caution ? { caution: routing.negative.caution } : {}),
      payment, requiresAttestation: unitRequiresAttestation, loadEligible,
      action_scope: unit.action_scope,
      ...(authority ? { authority } : {}),
      ...(spend ? { spend } : {}),
      ...(grantRequests ? { grantRequests } : {}),
      ...(prohibitedAttempts ? { prohibitedAttempts } : {}),
    });
  }

  selected.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const tb = tieBreakInfo.get(b.id), ta = tieBreakInfo.get(a.id);
    if (tb && ta && tb.totalMatched !== ta.totalMatched) return tb.totalMatched - ta.totalMatched;
    if (tb && ta && tb.idPathHit !== ta.idPathHit) return Number(tb.idPathHit) - Number(ta.idPathHit);
    return a.id.localeCompare(b.id);
  });

  // Greedy selection by score: take each unit if it fits the remaining budget,
  // else skip it with the arithmetic and keep walking — a cheaper lower-scored
  // unit may still fit (deterministic, explainable; no knapsack cleverness).
  const budget = options.budget;
  const budgetCurrency = budget?.currency ?? "USDC";
  const upstreamSpent = budget?.spent ?? 0; // committed by earlier manifests in a federated walk — the ceiling is tree-wide
  const contextBudget = options.contextBudget;
  const unitById = new Map(manifest.units.map((mu) => [mu.id, mu] as const));
  let spend = 0;
  let usedTokens = 0;
  let sawUnmeasured = 0;
  let beyondMax = 0;
  const capped: PlannedUnit[] = [];
  for (const u of selected) {
    if (capped.length >= maxUnits) { beyondMax++; continue; }
    const price = u.payment.pricePerRequest;
    if (budget && u.loadEligible && price !== undefined && price > 0) {
      if (u.payment.currency !== budgetCurrency) {
        skipped.push({ id: u.id, reason: `over budget: costs ${u.payment.cost}, budget is in ${budgetCurrency}` });
        continue;
      }
      if (upstreamSpent + spend + price > budget.amount + 1e-9) {
        skipped.push({
          id: u.id,
          reason: `over budget: ${price} would exceed remaining ${money(budget.amount - upstreamSpent - spend)} of ${budget.amount} ${budgetCurrency}`,
        });
        continue;
      }
      spend += price;
    }
    // Context ceiling: only load-eligible units consume the window. A unit that
    // would blow it is skipped with the arithmetic; a smaller one still fits.
    if (contextBudget !== undefined && u.loadEligible) {
      const { tokens, measured } = unitTokens(unitById.get(u.id) ?? ({} as Unit));
      if (!measured) {
        if (options.strict) {
          skipped.push({ id: u.id, reason: "size undeclared — excluded under strict (declare size_tokens or bytes)" });
          continue;
        }
        sawUnmeasured++;
      } else if (usedTokens + (tokens ?? 0) > contextBudget + 1e-9) {
        skipped.push({
          id: u.id,
          reason: `over context budget: ${fmtTokens(tokens ?? 0)} tokens would exceed remaining ${fmtTokens(contextBudget - usedTokens)} of ${fmtTokens(contextBudget)}`,
        });
        continue;
      } else {
        usedTokens += tokens ?? 0;
      }
    }
    capped.push(u);
  }
  if (beyondMax) {
    warnings.push(`${beyondMax} relevant unit(s) beyond maxUnits=${maxUnits} not selected`);
  }
  if (contextBudget !== undefined && sawUnmeasured > 0) {
    warnings.push(`${sawUnmeasured} selected unit(s) declare no size — the context projection is a lower bound (unmeasured)`);
  }

  // federation: select sub-manifests by env context, note credential planning.
  // Fail-closed: a context-tagged ref is only eligible when the agent declares
  // an env it matches — no env declared means no context-tagged ref is followed.
  const federation = manifest.manifests.map((ref) => {
    const inEnv = !ref.context || (options.env !== undefined && ref.context.includes(options.env));
    const ai = ref.agent_identity;
    let credentialNeeded: string | undefined;
    if (ai?.required && ai.credential_hint && !caps.credentials.includes(ai.credential_hint)) {
      credentialNeeded = ai.credential_hint;
    }
    const reason = !inEnv
      ? options.env !== undefined
        ? `context ${JSON.stringify(ref.context)} excludes env '${options.env}'`
        : `context ${JSON.stringify(ref.context)} requires a declared env; none given (fail-closed)`
      : credentialNeeded
        ? `needs ${credentialNeeded} before fetch`
        : "eligible";
    return { id: ref.id, url: ref.url, selected: inEnv, reason, credentialNeeded, docsUrl: ai?.docs_url, localMirror: ref.local_mirror };
  });

  const budgetPlan = planBudget(manifest, caps, capped, options.budget);
  const contextPlan = planContext(manifest, capped, contextBudget);

  return {
    task,
    manifest: { project: manifest.project, version: manifest.version, kcpVersion: manifest.kcp_version, source: manifest.source },
    trust: {
      requiresAttestation,
      agentCanAttest,
      note: requiresAttestation
        ? agentCanAttest
          ? "manifest requires attestation; the agent can present it"
          : "manifest requires attestation; the agent CANNOT — restricted units are gated"
        : "no manifest-level attestation requirement",
    },
    environment: options.env,
    asOf,
    options: {
      capabilities: caps,
      maxUnits,
      strict: !!options.strict,
      ...(budget ? { budget } : {}),
      ...(contextBudget !== undefined ? { contextBudget } : {}),
      ...(options.grantCeiling !== undefined ? { grantCeiling: options.grantCeiling } : {}),
      ...(options.spend !== undefined ? { spend: options.spend } : {}),
      ...(options.action !== undefined ? { action: options.action } : {}),
    },
    selected: capped,
    skipped,
    federation,
    budget: budgetPlan,
    context: contextPlan,
    warnings,
    ...(serving ? { serving } : {}),
  };
}
