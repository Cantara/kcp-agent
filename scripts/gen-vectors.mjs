#!/usr/bin/env node
// Generate the conformance vector corpus (#34): author the INPUTS here, run the
// reference TS planner to freeze the expected outcome, and write one JSON file
// per vector to vectors/. Regenerate (and review the diff) whenever the planner
// intentionally changes; test/vectors.test.ts fails if the corpus drifts.
//
//   npm run build && node scripts/gen-vectors.mjs

import { writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { plan } = await import(pathToFileURL(path.join(ROOT, 'dist', 'planner.js')).href);
const { parseManifest } = await import(pathToFileURL(path.join(ROOT, 'dist', 'client.js')).href);
const { outcomeOf } = await import(pathToFileURL(path.join(ROOT, 'dist', 'vectors.js')).href);

// ── shared manifests ─────────────────────────────────────────────────────────
const NEWSROOM = `kcp_version: "0.25"
project: newsroom
version: 1.0.0
units:
  - id: award-exclusive
    path: stories/award.md
    intent: "Exclusive: the sovereign compute award decision and the winning bid"
    audience: [agent]
    triggers: [sovereign, compute, award, exclusive]
    size_tokens: 2600
    payment: { methods: [{type: x402, currency: USDC, price_per_request: "0.25"}] }
  - id: power-feed
    path: feeds/power.md
    intent: "Live datacenter power-grid capacity feed for the compute award"
    audience: [agent]
    triggers: [datacenter, power, capacity, compute]
    size_tokens: 900
    payment: { methods: [{type: x402, currency: USDC, price_per_request: "0.05"}] }
  - id: free-summary
    path: stories/summary.md
    intent: "Free summary of the sovereign compute award"
    audience: [agent]
    triggers: [sovereign, compute, award]
    size_tokens: 300
  - id: weather
    path: misc/weather.md
    intent: "Local weather forecast"
    audience: [agent]
    triggers: [weather, forecast]
    size_tokens: 100
`;

const VAULT = `kcp_version: "0.25"
project: vault
version: 1.0.0
units:
  - id: board-memo
    path: memos/board.md
    intent: "Board memo on the merger deal terms"
    audience: [agent]
    triggers: [merger, deal, board]
    access: restricted
    auth_scope: "read:board"
    payment: { methods: [{type: x402, currency: USDC, price_per_request: "0.30"}] }
  - id: public-brief
    path: briefs/public.md
    intent: "Public brief on the merger deal"
    audience: [agent]
    triggers: [merger, deal, brief]
`;

const HUMAN_ONLY = `kcp_version: "0.25"
project: hr
version: 1.0.0
units:
  - id: salary-review
    path: hr/salary.md
    intent: "Annual salary review for the merger integration team"
    audience: [human]
    triggers: [salary, review, merger]
  - id: press-kit
    path: comms/press.md
    intent: "Press kit for the merger announcement"
    audience: [agent, human]
    triggers: [press, merger, announcement]
    not_for: [salary negotiation]
    not_for_strict: true
`;

const ATTEST = `kcp_version: "0.25"
project: cert
version: 1.0.0
trust:
  agent_requirements:
    require_attestation: true
    trusted_providers: [soc.cert.example]
units:
  - id: advisory
    path: advisories/zero-day.md
    intent: "Zero-day advisory for the incident response team"
    audience: [agent]
    triggers: [zero-day, advisory, incident]
    access: restricted
`;

const TEMPORAL = `kcp_version: "0.25"
project: newsroom
version: 1.0.0
units:
  - id: award-rumour
    path: stories/rumour.md
    intent: "Rumour round-up: who is favourite for the sovereign compute award?"
    audience: [agent]
    triggers: [sovereign, compute, award, rumour]
    temporal:
      valid_from: "2026-06-28"
      valid_until: "2026-07-05"
      superseded_by: award-exclusive
  - id: award-exclusive
    path: stories/award.md
    intent: "Exclusive: the sovereign compute award decision"
    audience: [agent]
    triggers: [sovereign, compute, award, exclusive]
    temporal:
      valid_from: "2026-07-05"
`;

const FEDERATION = `kcp_version: "0.25"
project: platform-hub
version: 1.0.0
units:
  - id: deploy-guide
    path: docs/deploy.md
    intent: "How to deploy to production"
    audience: [agent]
    triggers: [deploy, production, release]
manifests:
  - id: platform-prod
    url: https://prod.example.com/knowledge.yaml
    context: [prod]
  - id: platform-dev
    url: https://dev.example.com/knowledge.yaml
    context: [dev, test]
  - id: vendor
    url: https://vendor.example.com/knowledge.yaml
    agent_identity: { required: true, credential_hint: vendor_token }
`;

const SKILLS = `kcp_version: "0.25"
project: skills-kb
version: 1.0.0
units:
  - id: deploy-skill
    path: skills/deploy.md
    intent: "How to deploy a release to production"
    kind: skill
    load_eligible: true
    audience: [agent]
    triggers: [deploy, release, production]
    action_scope:
      tools: [Bash]
      paths: ["scripts/**"]
      capabilities: [shell]
  - id: rollback-skill
    path: skills/rollback.md
    intent: "How to roll back a production deploy"
    kind: skill
    audience: [agent]
    triggers: [deploy, rollback, production]
`;

// ── negative routing (§4.20): not_for is advisory (demote), not_for_strict excludes ──
const NEGATIVE = `kcp_version: "0.25"
project: negative-routing
version: 1.0.0
units:
  - id: clean-policy
    path: docs/clean.md
    intent: "GDPR data residency guidance"
    audience: [agent]
    triggers: [gdpr, residency]
  - id: advisory-policy
    path: docs/advisory.md
    intent: "GDPR data residency guidance"
    audience: [agent]
    triggers: [gdpr, residency]
    not_for: [medical advice]
    not_for_strict: false
  - id: strict-policy
    path: docs/strict.md
    intent: "GDPR data residency guidance"
    audience: [agent]
    triggers: [gdpr, residency]
    not_for: [medical advice]
    not_for_strict: true
`;

const NEGATIVE_ADVISORY = `kcp_version: "0.25"
project: negative-routing
version: 1.0.0
units:
  - id: clean-policy
    path: docs/clean.md
    intent: "GDPR data residency guidance"
    audience: [agent]
    triggers: [gdpr, residency]
  - id: advisory-policy
    path: docs/advisory.md
    intent: "GDPR data residency guidance"
    audience: [agent]
    triggers: [gdpr, residency]
    not_for: [medical advice]
`;

const NEGATIVE_REORDER = `kcp_version: "0.25"
project: negative-routing
version: 1.0.0
units:
  - id: deep-dive
    path: docs/deep.md
    intent: "GDPR data residency deep dive"
    audience: [agent]
    triggers: [gdpr, data, residency]
    not_for: [medical advice]
  - id: overview
    path: docs/overview.md
    intent: "GDPR data residency overview"
    audience: [agent]
    triggers: [gdpr, residency]
`;

const NEGATIVE_ENTRIES = `kcp_version: "0.25"
project: negative-routing
version: 1.0.0
units:
  - id: strict-policy
    path: docs/strict.md
    intent: "GDPR data residency guidance"
    audience: [agent]
    triggers: [gdpr, residency]
    not_for: [billing disputes, Medical Advice, legal advice]
    not_for_strict: true
`;

const NEGATIVE_IRRELEVANT = `kcp_version: "0.25"
project: negative-routing
version: 1.0.0
units:
  - id: residency-policy
    path: docs/residency.md
    intent: "GDPR data residency guidance"
    audience: [agent]
    triggers: [gdpr, residency]
    not_for: [medical advice]
    not_for_strict: true
  - id: clinic-faq
    path: docs/clinic.md
    intent: "Medical advice FAQ"
    audience: [agent]
    triggers: [medical]
`;

const NEGATIVE_MINIMUM = `kcp_version: "0.25"
project: negative-routing
version: 1.0.0
units:
  - id: gdpr-index
    path: docs/index.md
    intent: "Reference list"
    audience: [agent]
    triggers: []
    not_for: [medical advice]
`;

const NEGATIVE_TEMPORAL = `kcp_version: "0.25"
project: negative-routing
version: 1.0.0
units:
  - id: strict-expired
    path: docs/strict.md
    intent: "GDPR data residency guidance"
    audience: [agent]
    triggers: [gdpr, residency]
    not_for: [medical advice]
    not_for_strict: true
    temporal:
      valid_until: "2026-07-01"
  - id: advisory-expired
    path: docs/advisory.md
    intent: "GDPR data residency guidance"
    audience: [agent]
    triggers: [gdpr, residency]
    not_for: [medical advice]
    temporal:
      valid_until: "2026-07-01"
`;

// ── gate order: relevance is judged before temporal / deprecated (§15.11) ──────
const RELEVANCE_ORDER = `kcp_version: "0.25"
project: newsroom
version: 1.0.0
units:
  - id: award-story
    path: stories/award.md
    intent: "The sovereign compute award decision"
    audience: [agent]
    triggers: [sovereign, compute, award]
  - id: old-weather
    path: misc/weather.md
    intent: "Local weather forecast"
    audience: [agent]
    triggers: [weather, forecast]
    temporal:
      valid_until: "2026-07-01"
  - id: retired-faq
    path: misc/faq.md
    intent: "Frequently asked questions"
    audience: [agent]
    triggers: [faq]
    deprecated: true
`;

const cap = (extra = {}) => ({ role: 'agent', paymentMethods: ['free', 'x402'], ...extra });

// ── the corpus ───────────────────────────────────────────────────────────────
const inputs = [
  { name: 'scoring-relevance', spec: '§15', description: 'query scoring ranks by intent/trigger/id match; an unrelated unit is skipped',
    manifest: NEWSROOM, task: 'sovereign compute award', options: { asOf: '2026-07-06', capabilities: cap() } },

  { name: 'audience-role-excludes', spec: '§4', description: 'a human-only unit is not selected for an agent; audience targeting',
    manifest: HUMAN_ONLY, task: 'merger salary review', options: { asOf: '2026-07-06', capabilities: cap({ role: 'agent' }) } },

  { name: 'not-for-negative-target', spec: '§4.20', description: 'a relevant unit with not_for_strict is excluded with the matched phrase named',
    manifest: HUMAN_ONLY, task: 'salary negotiation press', options: { asOf: '2026-07-06', capabilities: cap({ role: 'human' }) } },

  { name: 'access-restricted-gated', spec: '§4.11', description: 'access:restricted fails closed with no credentials, even when x402 is settleable',
    manifest: VAULT, task: 'merger deal terms', options: { asOf: '2026-07-06', capabilities: cap() } },

  { name: 'access-restricted-credentialed', spec: '§4.11', description: 'the same restricted unit is load-eligible once the agent holds a credential',
    manifest: VAULT, task: 'merger deal terms', options: { asOf: '2026-07-06', capabilities: cap({ credentials: ['oauth2'] }) } },

  { name: 'temporal-supersession-overlap', spec: '§4.22', description: 'on the overlap day the predecessor is skipped because its declared successor is active',
    manifest: TEMPORAL, task: 'sovereign compute award', options: { asOf: '2026-07-05', capabilities: cap() } },

  { name: 'attestation-gated', spec: '§3.2', description: 'a restricted unit is gated when the manifest requires attestation the agent cannot present',
    manifest: ATTEST, task: 'zero-day incident advisory', options: { asOf: '2026-07-06', capabilities: cap() } },

  { name: 'attestation-presented', spec: '§3.2', description: 'the gate opens once the agent presents a trusted attestation provider and the credential the restricted unit needs',
    manifest: ATTEST, task: 'zero-day incident advisory', options: { asOf: '2026-07-06', capabilities: cap({ attestationProvider: 'soc.cert.example', credentials: ['mtls'] }) } },

  { name: 'federation-context-identity', spec: '§3.6', description: 'federation refs are sliced by env context; an agent_identity ref needs its credential before fetch',
    manifest: FEDERATION, task: 'deploy to production', options: { env: 'prod', asOf: '2026-07-06', capabilities: cap() } },

  { name: 'budget-greedy-skip', spec: '§4.14', description: 'greedy by score, buy until the ceiling, skip what would blow it with the arithmetic',
    manifest: NEWSROOM, task: 'sovereign compute award', options: { asOf: '2026-07-06', capabilities: cap(), budget: { amount: 0.25 } } },

  { name: 'context-budget-skip', spec: '§4.15', description: 'a token ceiling is greedy by score; an over-budget unit is skipped with the token arithmetic',
    manifest: NEWSROOM, task: 'sovereign compute award', options: { asOf: '2026-07-06', capabilities: cap(), contextBudget: 3000 } },

  { name: 'skill-eligibility-granted', spec: '§4.3a', description: 'a kind: skill unit with an explicit load_eligible: true grant is invoke-eligible; one without a grant is soft-gated',
    manifest: SKILLS, task: 'how do I deploy a release to production?', options: { asOf: '2026-07-06', capabilities: cap() } },

  { name: 'skill-eligibility-strict-reject', spec: '§4.3a', description: 'without an explicit eligibility grant, --strict fails closed and skips the kind: skill unit entirely',
    manifest: SKILLS, task: 'how do I deploy a release to production?', options: { strict: true, asOf: '2026-07-06', capabilities: cap() } },


  // ── negative routing (#152/#153, §4.20) ────────────────────────────────────
  { name: 'not-for-advisory-demotes', spec: '§4.20', description: 'a not_for match without not_for_strict is advisory: the unit stays selected with its score halved (floor) and ranks below its clean twin',
    manifest: NEGATIVE_ADVISORY, task: 'gdpr medical advice', options: { asOf: '2026-07-06', capabilities: cap() } },

  { name: 'not-for-advisory-demotion-reorders', spec: '§4.20', description: 'advisory demotion applies before ranking: the unit with the higher positive score ends below a clean unit',
    manifest: NEGATIVE_REORDER, task: 'gdpr data residency medical', options: { asOf: '2026-07-06', capabilities: cap() } },

  { name: 'not-for-advisory-demotion-max-units', spec: '§4.20', description: 'the demoted score also decides the maxUnits cut: the demoted unit falls beyond the cap and is counted in the warning, not skipped',
    manifest: NEGATIVE_REORDER, task: 'gdpr data residency medical', options: { asOf: '2026-07-06', maxUnits: 1, capabilities: cap() } },

  { name: 'not-for-advisory-minimum-score', spec: '§4.20', description: 'the lowest positive score (one id/path term, 2) is demoted to 1 and the unit stays selected',
    manifest: NEGATIVE_MINIMUM, task: 'gdpr medical', options: { asOf: '2026-07-06', capabilities: cap() } },

  { name: 'not-for-advisory-vs-strict', spec: '§4.20', description: 'the same not_for match demotes with not_for_strict: false and excludes with not_for_strict: true, next to an unaffected clean unit',
    manifest: NEGATIVE, task: 'gdpr medical advice', options: { asOf: '2026-07-06', capabilities: cap() } },

  { name: 'not-for-strict-first-entry-named', spec: '§4.20', description: 'the exclusion names the first not_for entry (declaration order) that matches, verbatim, matched case-insensitively',
    manifest: NEGATIVE_ENTRIES, task: 'gdpr legal advice medical', options: { asOf: '2026-07-06', capabilities: cap() } },

  { name: 'not-for-irrelevant-unit-reports-relevance', spec: '§4.20', description: 'relevance is judged before negative routing: a unit with no positive match is skipped for relevance even when its strict not_for matches',
    manifest: NEGATIVE_IRRELEVANT, task: 'medical advice', options: { asOf: '2026-07-06', capabilities: cap() } },

  { name: 'not-for-precedes-temporal', spec: '§4.20', description: 'negative routing is applied before the temporal gate: a strict match on an expired unit reports not_for, an advisory match reports the expiry',
    manifest: NEGATIVE_TEMPORAL, task: 'gdpr medical advice', options: { asOf: '2026-07-06', capabilities: cap() } },

  { name: 'relevance-precedes-temporal', spec: '§15.11', description: 'relevance is judged before the temporal and deprecated gates: an irrelevant expired or deprecated unit is skipped for relevance',
    manifest: RELEVANCE_ORDER, task: 'sovereign compute award', options: { asOf: '2026-07-06', capabilities: cap() } },
];

const dir = path.join(ROOT, 'vectors');
mkdirSync(dir, { recursive: true });
for (const v of inputs) {
  v.expect = outcomeOf(plan(parseManifest(v.manifest, v.name), v.task, v.options));
  writeFileSync(path.join(dir, `${v.name}.json`), JSON.stringify(v, null, 2) + '\n');
}
console.log(`wrote ${inputs.length} vectors to vectors/`);
