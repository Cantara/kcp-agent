// Decision trace — the planner's gate cascade made transparent. Every unit in
// the manifest is evaluated through an ordered series of gates; the trace
// records each verdict so a human, LLM, or downstream agent can see *why*
// the plan looks the way it does — without re-running the planner.
//
// The trace wraps plan(): it produces the canonical plan first, then annotates
// every unit with structured gate records. The canonical plan is always the
// authority — the trace is a read, not a fork.

import type { Manifest, Unit } from "./model.js";
import {
  plan,
  terms,
  evaluateRouting,
  computeTermDocumentFrequency,
  computeIdentifierShapeFractions,
  unitTokens,
  temporalStatus,
  selectableSuccessor,
  planPayment,
  resolveAuthorityCeiling,
  resolveSpendScope,
  resolveDenyScope,
  DEFAULT_AUTHORITY_SCALE,
  DEFAULT_CAPABILITIES,
  type AgentCapabilities,
  type AgentPlan,
  type PlanOptions,
} from "./planner.js";

/** Gate names in the evaluation order the planner walks. */
export type GateName =
  | "audience"
  | "not_for"
  | "temporal"
  | "deprecated"
  | "supersession"
  | "relevance"
  | "skill_eligibility"
  | "attestation"
  | "payment"
  | "access"
  | "strict"
  | "max_units"
  | "money_budget"
  | "context_budget";

/** The full cascade in order. */
export const GATE_ORDER: readonly GateName[] = [
  "audience", "relevance", "not_for", "temporal", "deprecated", "supersession",
  "skill_eligibility", "attestation", "payment", "access", "strict",
  "max_units", "money_budget", "context_budget",
] as const;

/** A single gate's verdict for a single unit. */
export interface GateVerdict {
  gate: GateName;
  passed: boolean;
  /** Human-readable detail matching the planner's reason contract. */
  detail: string;
}

/** Per-unit trace: every gate it was evaluated against. */
export interface UnitTrace {
  id: string;
  path: string;
  intent: string;
  outcome: "selected" | "skipped";
  /** Gates in evaluation order. Stops after the first rejection for skipped units. */
  gates: GateVerdict[];
  /** The gate that rejected this unit (undefined for selected units). */
  rejectedBy?: GateName;
  /** Relevance score (only when the unit passed the relevance gate). */
  score?: number;
  /** Token cost attribution (only for selected units under context budget). */
  tokens?: { value?: number; source: "declared" | "estimated" | "unmeasured" };
  /** Money cost attribution (only for pay-per-request selected units). */
  cost?: { amount?: number; currency?: string; method: string };
  /** Advisory negative-routing annotation when `not_for` demoted this result. */
  caution?: string;
  /** Declared action scope, verbatim from the manifest (only for selected units, #100). */
  action_scope?: Unit["action_scope"];
}

/** The complete decision trace. */
export interface DecisionTrace {
  task: string;
  taskTerms: string[];
  asOf: string;
  capabilities: AgentCapabilities;
  /** The canonical plan this trace annotates. */
  plan: AgentPlan;
  /** One trace per unit in the manifest, in manifest order. */
  units: UnitTrace[];
  /** How many units passed/failed each gate. */
  gateSummary: { gate: GateName; passed: number; failed: number }[];
}

/** Round away float noise. */
const money = (n: number): number => Number(n.toFixed(6));

/**
 * Produce a decision trace: the canonical plan annotated with per-unit gate records.
 * Pure — no I/O, no model.
 */
export function trace(manifest: Manifest, task: string, options: PlanOptions = {}): DecisionTrace {
  const p = plan(manifest, task, options);
  const caps: AgentCapabilities = { ...DEFAULT_CAPABILITIES, ...options.capabilities };
  const asOf = options.asOf ?? new Date().toISOString().slice(0, 10);
  const taskTerms = terms(task);
  const maxUnits = options.maxUnits ?? 5;
  // Mirrors plan()'s rarity computation (proposal #171) — change one, change the other,
  // same discipline as every other gate this file re-walks from planner.ts.
  const rarity = options.rarityWeighted
    ? {
        df: computeTermDocumentFrequency(manifest.units),
        totalUnits: manifest.units.length,
        ...(options.vocabAware ? { identifierShapeFraction: computeIdentifierShapeFractions(manifest.units) } : {}),
      }
    : undefined;
  const budget = options.budget;
  const budgetCurrency = budget?.currency ?? "USDC";
  const upstreamSpent = budget?.spent ?? 0;
  const contextBudget = options.contextBudget;

  const selectedById = new Map(p.selected.map((u) => [u.id, u] as const));
  const selectedIds = new Set(selectedById.keys());

  const ar = manifest.trust?.agent_requirements;
  const requiresAttestation = !!ar?.require_attestation;
  const agentCanAttest =
    !requiresAttestation ||
    (!!caps.attestationProvider && (ar?.trusted_providers ?? []).includes(caps.attestationProvider));

  // Build the traces by re-walking each unit through the gate cascade.
  // Phase 1: pre-selection gates (audience → strict). Mirrors planner lines 347-413.
  interface Candidate {
    unit: Unit;
    gates: GateVerdict[];
    rejected: boolean;
    rejectedBy?: GateName;
    score: number;
    loadEligible: boolean;
    payment: ReturnType<typeof planPayment>;
  }

  const candidates: Candidate[] = [];

  for (const unit of manifest.units) {
    const gates: GateVerdict[] = [];
    let rejected = false;
    let rejectedBy: GateName | undefined;
    let score = 0;
    let loadEligible = true;
    let payment = planPayment(unit.payment ?? manifest.payment, caps);

    const reject = (gate: GateName, detail: string) => {
      gates.push({ gate, passed: false, detail });
      rejected = true;
      rejectedBy = gate;
    };
    const pass = (gate: GateName, detail: string) => {
      gates.push({ gate, passed: true, detail });
    };

    // 1. audience
    if (unit.audience.length > 0 && !unit.audience.includes(caps.role)) {
      reject("audience", `audience ${JSON.stringify(unit.audience)} excludes role '${caps.role}'`);
    } else {
      pass("audience", unit.audience.length > 0 ? `role '${caps.role}' in ${JSON.stringify(unit.audience)}` : "no audience restriction");
    }
    if (rejected) { candidates.push({ unit, gates, rejected, rejectedBy, score, loadEligible, payment }); continue; }

    // 2. relevance — canonical term matching and attribution come from evaluateRouting,
    // the same implementation plan() uses. The positive score is shown here; any advisory
    // demotion is then attributed to the following not_for gate (§15.11).
    const routing = evaluateRouting(unit, taskTerms, rarity, options.coordinationMatch);
    score = routing.score;
    if (routing.baseScore === 0) {
      reject("relevance", "no task-relevance match");
    } else {
      pass("relevance", `score ${routing.baseScore}: ${routing.baseReasons.join("; ")}`);
    }
    if (rejected) { candidates.push({ unit, gates, rejected, rejectedBy, score, loadEligible, payment }); continue; }

    // 3. not_for — exact-token matching; advisory by default, strict only on opt-in.
    if (routing.negative?.strict) {
      reject("not_for", routing.negative.detail);
    } else if (routing.negative) {
      pass("not_for", routing.negative.detail);
    } else {
      pass("not_for", unit.not_for?.length ? `task terms do not match ${JSON.stringify(unit.not_for)}` : "no not_for declarations");
    }
    if (rejected) { candidates.push({ unit, gates, rejected, rejectedBy, score, loadEligible, payment }); continue; }

    // 4. temporal
    const ts = temporalStatus(unit, asOf);
    if (ts === "future") {
      reject("temporal", `not active until ${unit.temporal?.valid_from}`);
    } else if (ts === "expired") {
      const succ = unit.temporal?.superseded_by ? ` (superseded by ${unit.temporal.superseded_by})` : "";
      reject("temporal", `expired ${unit.temporal?.valid_until}${succ}`);
    } else {
      pass("temporal", unit.temporal ? `active as-of ${asOf}` : "no temporal constraint");
    }
    if (rejected) { candidates.push({ unit, gates, rejected, rejectedBy, score, loadEligible, payment }); continue; }

    // 4. deprecated
    if (unit.deprecated) {
      reject("deprecated", "deprecated");
    } else {
      pass("deprecated", "not deprecated");
    }
    if (rejected) { candidates.push({ unit, gates, rejected, rejectedBy, score, loadEligible, payment }); continue; }

    // 5. supersession
    const successor = selectableSuccessor(unit, manifest, asOf, caps.role);
    if (successor) {
      reject("supersession", `superseded by ${successor} (successor active)`);
    } else {
      pass("supersession", unit.temporal?.superseded_by ? `successor '${unit.temporal.superseded_by}' not active` : "no supersession declared");
    }
    if (rejected) { candidates.push({ unit, gates, rejected, rejectedBy, score, loadEligible, payment }); continue; }

    // 7. skill_eligibility — a governed procedure (kind: skill, and kind: playbook since
    // v0.29) fails closed: load/invoke-eligible only with an explicit load_eligible
    // grant. Soft-gate in non-strict mode (mirrors attestation/payment: pass with
    // loadEligible=false so the plan still lists it); under strict it fail-closes at its
    // own gate, which keeps the trace outcome equal to the canonical plan and attributes
    // the skip precisely to skill_eligibility rather than the generic strict gate.
    //
    // Playbooks are governed here too (#118). Testing `kind === "skill"` literally let a
    // playbook fall to the else branch and pass as "not a skill", so the planner refused
    // a skill while offering the playbook that invokes that same skill at commit — the
    // composition escaping the gate its components are held to. A playbook is strictly
    // more dangerous than a skill by the reasoning that put skills behind this gate: it
    // composes several of them, it reaches commit by design (§4.3b), and its own
    // action_scope is a declaration for review rather than a grant.
    const governed = unit.kind === "skill" || unit.kind === "playbook";

    // §4.3c (KCP v0.30): eligibility does not compose (#123). Computed before the gate
    // below so the verdict names the real reason — a playbook may hold its own grant and
    // still be unenactable because a step's target does not.
    let composeFailure: string | undefined;
    if (unit.kind === "playbook" && unit.load_eligible === true && unit.steps) {
      for (const step of unit.steps) {
        if (!step.uses) continue;
        const target = manifest.units.find((u) => u.id === step.uses);
        if (target && target.load_eligible !== true) {
          composeFailure = `step '${step.id}' uses '${step.uses}', which is not invoke-eligible — a grant on a playbook does not compose to the units its steps name (§4.3c)`;
          break;
        }
      }
    }

    // §3.13 authority ceiling (mirrors planner): a granted, compose-clean playbook whose
    // step demands more authority than the effective ceiling (min of the playbook's
    // authority_level and the agent grant) is unenactable as written. Folded into
    // skill_eligibility, like composeFailure, so the trace attributes the refusal to a gate.
    let authorityFailure: string | undefined;
    if (unit.kind === "playbook" && unit.load_eligible === true && !composeFailure && unit.steps) {
      const res = resolveAuthorityCeiling(unit, manifest.authority_level_scale ?? DEFAULT_AUTHORITY_SCALE, options.grantCeiling);
      if (res.violation && res.ceiling) {
        authorityFailure = `step '${res.violation.step}' requires '${res.violation.required}' authority, above the resolved ceiling '${res.ceiling.ceiling}' (bound by ${res.ceiling.bindingSource}) — §3.13`;
      }
    }

    // §4.3a.1 spend scope (mirrors planner): a proposed spend over a governed step's
    // max_spend, or a vendor outside its allowed_vendors, refuses the composition. Folded
    // into skill_eligibility like the authority gate so the trace attributes the refusal.
    // Evaluated after the authority gate, and only when that did not already refuse, so a
    // compose-clean, authority-clean playbook is what the spend check sees.
    let spendFailure: string | undefined;
    if (!composeFailure && !authorityFailure && (governed || unit.action_scope?.spend) &&
        options.spend && (options.spend.amount !== undefined || options.spend.vendor !== undefined)) {
      const res = resolveSpendScope(unit, manifest, options.spend);
      if (res.violation) {
        spendFailure = `step '${res.violation.step}' ${res.violation.detail} — §4.3a.1`;
      }
    }

    // §4.3b (v0.32, RFC-0030) deny gate (mirrors planner): a proposed action matching the
    // effective denylist of any step — the union of the playbook's own action_scope.deny
    // and the used skill's — refuses the composition, finally. Folded into
    // skill_eligibility like the gates above so the trace attributes the refusal, with
    // the binding source named in the verdict detail. The refusal is not grantable, so
    // it never becomes a grant request — only a prohibited-attempt marker on the plan.
    let denyFailure: string | undefined;
    if (!composeFailure && !authorityFailure && !spendFailure &&
        options.action && (options.action.tool !== undefined || options.action.path !== undefined || options.action.capability !== undefined)) {
      const res = resolveDenyScope(unit, manifest, options.action);
      if (res.prohibited) {
        denyFailure = `step '${res.prohibited.step}' attempts '${res.prohibited.token}' (${res.prohibited.dimension}), denied by ${res.prohibited.bindingSource} — refused finally, not grantable (§4.3b, RFC-0030)`;
      }
    }

    if (composeFailure) {
      loadEligible = false;
      if (options.strict) {
        reject("skill_eligibility", composeFailure);
      } else {
        pass("skill_eligibility", `${composeFailure} (loadEligible=false)`);
      }
    } else if (governed && unit.load_eligible !== true) {
      loadEligible = false;
      const why = `kind: ${unit.kind} not invoke-eligible: no explicit eligibility grant`;
      if (options.strict) {
        reject("skill_eligibility", why);
      } else {
        pass("skill_eligibility", `${why} (loadEligible=false)`);
      }
    } else if (authorityFailure) {
      loadEligible = false;
      if (options.strict) {
        reject("skill_eligibility", authorityFailure);
      } else {
        pass("skill_eligibility", `${authorityFailure} (loadEligible=false)`);
      }
    } else if (spendFailure) {
      loadEligible = false;
      if (options.strict) {
        reject("skill_eligibility", spendFailure);
      } else {
        pass("skill_eligibility", `${spendFailure} (loadEligible=false)`);
      }
    } else if (denyFailure) {
      loadEligible = false;
      if (options.strict) {
        reject("skill_eligibility", denyFailure);
      } else {
        pass("skill_eligibility", `${denyFailure} (loadEligible=false)`);
      }
    } else {
      pass(
        "skill_eligibility",
        governed
          ? `kind: ${unit.kind} with explicit eligibility grant`
          : "not a governed procedure",
      );
    }
    if (rejected) { candidates.push({ unit, gates, rejected, rejectedBy, score, loadEligible, payment }); continue; }

    // 8. attestation
    const unitRequiresAttestation = requiresAttestation && unit.access === "restricted";
    if (unitRequiresAttestation && !agentCanAttest) {
      loadEligible = false;
      pass("attestation", "restricted: requires attestation the agent cannot present (loadEligible=false)");
    } else {
      pass("attestation", unitRequiresAttestation ? "agent can present required attestation" : "no attestation required");
    }

    // 9. payment
    if (!payment.affordable) {
      loadEligible = false;
      pass("payment", `unaffordable: ${payment.method} (loadEligible=false)`);
    } else {
      pass("payment", payment.method === "free" ? "free" : `${payment.method}: ${payment.cost}`);
    }

    // 10. access
    if ((unit.access === "authenticated" || unit.access === "restricted") && caps.credentials.length === 0) {
      if (unit.access === "restricted") loadEligible = false;
      pass("access", `access '${unit.access}': agent holds no credentials${unit.access === "restricted" ? " (loadEligible=false)" : ""}`);
    } else {
      pass("access", unit.access ? `access '${unit.access}' — agent has credentials` : "public access");
    }

    // 11. strict
    if (options.strict && !loadEligible) {
      reject("strict", "not load-eligible under strict mode");
    } else {
      pass("strict", options.strict ? "load-eligible under strict mode" : "non-strict mode");
    }
    if (rejected) { candidates.push({ unit, gates, rejected, rejectedBy, score, loadEligible, payment }); continue; }

    candidates.push({ unit, gates, rejected, rejectedBy, score, loadEligible, payment });
  }

  // Phase 2: greedy loop gates (max_units, money_budget, context_budget).
  // Sort candidates that passed pre-selection, same as planner line 415.
  const passed = candidates.filter((c) => !c.rejected);
  passed.sort((a, b) => b.score - a.score || a.unit.id.localeCompare(b.unit.id));

  let accepted = 0;
  let spend = 0;
  let usedTokens = 0;

  for (const c of passed) {
    // 12. max_units
    if (accepted >= maxUnits) {
      c.rejected = true;
      c.rejectedBy = "max_units";
      c.gates.push({ gate: "max_units", passed: false, detail: `position ${accepted + 1} exceeds cap of ${maxUnits}` });
      continue;
    }
    c.gates.push({ gate: "max_units", passed: true, detail: `position ${accepted + 1} within cap of ${maxUnits}` });

    // 13. money_budget
    const price = c.payment.pricePerRequest;
    if (budget && c.loadEligible && price !== undefined && price > 0) {
      if (c.payment.currency !== budgetCurrency) {
        c.rejected = true;
        c.rejectedBy = "money_budget";
        c.gates.push({ gate: "money_budget", passed: false, detail: `costs ${c.payment.cost}, budget is in ${budgetCurrency}` });
        continue;
      }
      if (upstreamSpent + spend + price > budget.amount + 1e-9) {
        c.rejected = true;
        c.rejectedBy = "money_budget";
        c.gates.push({ gate: "money_budget", passed: false, detail: `${price} would exceed remaining ${money(budget.amount - upstreamSpent - spend)} of ${budget.amount} ${budgetCurrency}` });
        continue;
      }
      spend += price;
      c.gates.push({ gate: "money_budget", passed: true, detail: `${price} within budget (${money(spend)} of ${budget.amount} ${budgetCurrency} spent)` });
    } else {
      c.gates.push({ gate: "money_budget", passed: true, detail: budget ? "free unit" : "no budget ceiling set" });
    }

    // 14. context_budget
    if (contextBudget !== undefined && c.loadEligible) {
      const { tokens, measured, approximate } = unitTokens(c.unit);
      if (!measured) {
        if (options.strict) {
          c.rejected = true;
          c.rejectedBy = "context_budget";
          c.gates.push({ gate: "context_budget", passed: false, detail: "size undeclared — excluded under strict" });
          continue;
        }
        c.gates.push({ gate: "context_budget", passed: true, detail: "unmeasured (admitted, projection is a lower bound)" });
      } else if (usedTokens + (tokens ?? 0) > contextBudget + 1e-9) {
        const fmtT = (n: number) => Math.round(n).toLocaleString("en-US");
        c.rejected = true;
        c.rejectedBy = "context_budget";
        c.gates.push({ gate: "context_budget", passed: false, detail: `${fmtT(tokens ?? 0)} tokens would exceed remaining ${fmtT(contextBudget - usedTokens)} of ${fmtT(contextBudget)}` });
        continue;
      } else {
        usedTokens += tokens ?? 0;
        c.gates.push({ gate: "context_budget", passed: true, detail: `${Math.round(tokens ?? 0).toLocaleString("en-US")} tokens (${Math.round(usedTokens).toLocaleString("en-US")} of ${contextBudget.toLocaleString("en-US")} used)` });
      }
    } else {
      c.gates.push({ gate: "context_budget", passed: true, detail: contextBudget !== undefined ? "not load-eligible" : "no context budget set" });
    }

    accepted++;
  }

  // Build UnitTrace from candidates, in manifest order.
  const unitTraces: UnitTrace[] = candidates.map((c) => {
    const outcome = selectedIds.has(c.unit.id) ? "selected" : "skipped";
    const ut: UnitTrace = {
      id: c.unit.id,
      path: c.unit.path,
      intent: c.unit.intent,
      outcome: outcome as "selected" | "skipped",
      gates: c.gates,
      rejectedBy: c.rejectedBy,
    };
    if (c.score > 0) ut.score = c.score;
    if (outcome === "selected") {
      const tInfo = unitTokens(c.unit);
      ut.tokens = {
        value: tInfo.tokens,
        source: tInfo.measured ? (tInfo.approximate ? "estimated" : "declared") : "unmeasured",
      };
      if (c.payment.method !== "free" && c.payment.pricePerRequest !== undefined) {
        ut.cost = { amount: c.payment.pricePerRequest, currency: c.payment.currency, method: c.payment.method };
      }
      const planned = selectedById.get(c.unit.id);
      if (planned?.caution) ut.caution = planned.caution;
      if (c.unit.action_scope) ut.action_scope = c.unit.action_scope;
    }
    return ut;
  });

  // Gate summary: count passes/failures per gate across all units.
  const gateSummary = GATE_ORDER.map((gate) => {
    let passed = 0;
    let failed = 0;
    for (const ut of unitTraces) {
      const v = ut.gates.find((g) => g.gate === gate);
      if (v) {
        if (v.passed) passed++;
        else failed++;
      }
    }
    return { gate, passed, failed };
  });

  return {
    task,
    taskTerms,
    asOf: p.asOf,
    capabilities: caps,
    plan: p,
    units: unitTraces,
    gateSummary,
  };
}
