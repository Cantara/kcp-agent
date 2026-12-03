package no.cantara.kcp.planner;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.List;

import no.cantara.kcp.planner.diff.PlanDiff;
import no.cantara.kcp.planner.model.Manifest;
import no.cantara.kcp.planner.trace.DecisionTrace;
import no.cantara.kcp.planner.trace.GateName;
import no.cantara.kcp.planner.trace.GateVerdict;
import no.cantara.kcp.planner.trace.UnitTrace;

import org.junit.jupiter.api.Test;

/**
 * Exercises the public {@link KcpPlanner} surface — the {@code plan(manifest, task)}
 * entry point, the {@link PlanOptions} builder, and the shape of {@link AgentPlan} —
 * independently of the conformance corpus.
 */
class KcpPlannerApiTest {

    private static final String MANIFEST = """
            kcp_version: "0.25"
            project: docs
            version: 1.0.0
            units:
              - id: deploy-guide
                path: ops/deploy.md
                intent: "How to deploy to production"
                audience: [agent]
                triggers: [deploy, production, release]
                size_tokens: 1200
              - id: hr-handbook
                path: hr/handbook.md
                intent: "Employee handbook"
                audience: [human]
                triggers: [handbook, benefits]
            """;

    @Test
    void planSelectsRelevantUnitAndSkipsOffAudience() {
        Manifest m = ManifestParser.parse(MANIFEST, "test");
        AgentPlan p = KcpPlanner.plan(m, "how do I deploy to production?");

        assertEquals(1, p.selected().size());
        assertEquals("deploy-guide", p.selected().get(0).id());
        assertTrue(p.selected().get(0).loadEligible());
        assertTrue(p.selected().get(0).score() > 0);

        // The human-only unit is skipped for the default "agent" role.
        assertTrue(p.skipped().stream().anyMatch(s -> s.id().equals("hr-handbook")));
        assertEquals("docs", p.manifest().project());
    }

    @Test
    void builderThreadsOptionsIntoThePlan() {
        Manifest m = ManifestParser.parse(MANIFEST, "test");
        AgentPlan p = KcpPlanner.plan(m, "deploy to production", PlanOptions.builder()
                .role("agent")
                .paymentMethods(List.of("free"))
                .maxUnits(10)
                .strict(true)
                .contextBudget(4000)
                .asOf("2026-07-06")
                .build());

        assertEquals("2026-07-06", p.asOf());
        assertEquals(4000L, p.context().ceiling());
        assertEquals(1200L, p.context().projectedTokens());
        assertEquals(2800L, p.context().remaining());
        assertFalse(p.context().approximate());
    }

    @Test
    void traceAnnotatesEveryUnitWithGateVerdicts() {
        Manifest m = ManifestParser.parse(MANIFEST, "test");
        DecisionTrace t = KcpPlanner.trace(m, "how do I deploy to production?");

        // One trace per manifest unit, in manifest order; the plan is the authority.
        assertEquals(2, t.units().size());
        assertEquals(2, t.plan().selected().size() + t.plan().skipped().size());

        UnitTrace deploy = t.units().get(0);
        assertEquals("deploy-guide", deploy.id());
        assertEquals("selected", deploy.outcome());
        // A selected unit walks the full cascade; the last gate is context_budget.
        assertEquals(GateName.CONTEXT_BUDGET, deploy.gates().get(deploy.gates().size() - 1).gate());

        UnitTrace hr = t.units().get(1);
        assertEquals("skipped", hr.outcome());
        assertEquals(GateName.AUDIENCE, hr.rejectedBy());
        assertEquals(1, hr.gates().size()); // stops after the first rejection

        // The gate summary spans all 14 gates.
        assertEquals(14, t.gateSummary().size());
    }

    // --- term matching and negative routing (reference #153) ---

    @Test
    void termsAreLowercasedSplitOnNonLettersDigitsFilteredAndDeDuplicated() {
        assertEquals(List.of("deploy", "release", "strømnett", "v10"),
                KcpPlanner.terms("How do I DEPLOY a release?  deploy/Release -- strømnett v10 to it"));
        assertEquals(List.of(), KcpPlanner.terms("how do I get it"));
    }

    @Test
    void matchingIsByWholeTokenInQueryOrderNeverBySubstring() {
        List<String> query = List.of("release", "deploy", "prod");
        // "deployment" and "production" contain query terms but are different tokens.
        assertEquals(List.of("release"), KcpPlanner.matchingTerms(query, "Deployment of a release to production"));
        assertEquals(List.of("release", "deploy"), KcpPlanner.matchingTerms(query, "deploy, then RELEASE"));
        // Query terms are compared lowercased and de-duplicated.
        assertEquals(List.of("deploy"), KcpPlanner.matchingTerms(List.of("Deploy", "deploy"), "deploy"));
    }

    private static final String NOT_FOR = """
            kcp_version: "0.25"
            project: negative-routing
            version: 1.0.0
            units:
              - id: clean
                path: docs/clean.md
                intent: "GDPR data residency guidance"
                audience: [agent]
                triggers: [gdpr, residency]
              - id: advisory
                path: docs/advisory.md
                intent: "GDPR data residency guidance"
                audience: [agent]
                triggers: [gdpr, residency]
                not_for: [legal counsel, medical advice, advice columns]
              - id: strict
                path: docs/strict.md
                intent: "GDPR data residency guidance"
                audience: [agent]
                triggers: [gdpr, residency]
                not_for: [medical advice]
                not_for_strict: true
              - id: irrelevant
                path: docs/other.md
                intent: "Office seating chart"
                audience: [agent]
                triggers: [seating]
                not_for: [medical advice]
                not_for_strict: true
            """;

    @Test
    void scoreReasonsNameTheMatchingTermsPerField() {
        Manifest m = ManifestParser.parse(NOT_FOR, "test");
        KcpPlanner.ScoreResult sr = KcpPlanner.scoreUnit(m.units().get(0),
                KcpPlanner.terms("data residency for gdpr docs"));
        // intent: data, residency, gdpr (3 x 3); triggers: residency, gdpr (2 x 4); id/path: docs (1 x 2)
        assertEquals(19, sr.score());
        assertEquals(List.of(
                "intent matches 3 term(s): [\"data\",\"residency\",\"gdpr\"]",
                "triggers match 2 term(s): [\"residency\",\"gdpr\"]",
                "id/path matches 1 term(s): [\"docs\"]"), sr.reasons());
    }

    @Test
    void evaluateRoutingDemotesAdvisoryMatchesAndFlagsStrictOnes() {
        Manifest m = ManifestParser.parse(NOT_FOR, "test");
        List<String> q = KcpPlanner.terms("gdpr medical advice");

        KcpPlanner.RoutingEvaluation clean = KcpPlanner.evaluateRouting(m.units().get(0), q);
        assertEquals(7, clean.score());
        assertNull(clean.negative());

        // Advisory: the first matching entry in declaration order wins, reported verbatim.
        KcpPlanner.RoutingEvaluation advisory = KcpPlanner.evaluateRouting(m.units().get(1), q);
        assertEquals(7, advisory.baseScore());
        assertEquals(3, advisory.score());
        assertFalse(advisory.negative().strict());
        assertEquals("medical advice", advisory.negative().phrase());
        assertEquals(List.of("medical", "advice"), advisory.negative().matchedTerms());
        assertEquals("not_for match: 'medical advice'", advisory.negative().caution());
        assertEquals("not_for advisory match 'medical advice' (matched term(s): [\"medical\",\"advice\"]); "
                + "score demoted from 7 to 3", advisory.reasons().get(advisory.reasons().size() - 1));
        assertEquals(2, advisory.baseReasons().size());

        // Strict: the score is left alone and the unit is excluded by the caller.
        KcpPlanner.RoutingEvaluation strict = KcpPlanner.evaluateRouting(m.units().get(2), q);
        assertEquals(7, strict.score());
        assertTrue(strict.negative().strict());
        assertNull(strict.negative().caution());
        assertEquals("not_for declares it does not serve 'medical advice'", strict.negative().detail());

        // Negative routing applies only to a relevant unit.
        KcpPlanner.RoutingEvaluation irrelevant = KcpPlanner.evaluateRouting(m.units().get(3), q);
        assertEquals(0, irrelevant.baseScore());
        assertNull(irrelevant.negative());

        // The demotion floors at 1: a base score of 2 or 3 demotes to 1.
        KcpPlanner.RoutingEvaluation floor = KcpPlanner.evaluateRouting(m.units().get(1),
                KcpPlanner.terms("advisory counsel"));
        assertEquals(2, floor.baseScore());
        assertEquals(1, floor.score());
        assertEquals("legal counsel", floor.negative().phrase());
    }

    @Test
    void planAndTraceAgreeOnDemotionCautionAndStrictExclusion() {
        Manifest m = ManifestParser.parse(NOT_FOR, "test");
        DecisionTrace t = KcpPlanner.trace(m, "gdpr medical advice",
                PlanOptions.builder().asOf("2026-07-06").build());
        AgentPlan p = t.plan();

        // The demoted score drives the ranking: clean (7) before advisory (3).
        assertEquals(List.of("clean", "advisory"), p.selected().stream().map(PlannedUnit::id).toList());
        assertNull(p.selected().get(0).caution());
        assertEquals(3, p.selected().get(1).score());
        assertEquals("not_for match: 'medical advice'", p.selected().get(1).caution());
        assertEquals(List.of(
                new SkippedUnit("strict", "not_for declares it does not serve 'medical advice'"),
                new SkippedUnit("irrelevant", "no task-relevance match")), p.skipped());

        UnitTrace advisory = t.units().get(1);
        assertEquals(3, advisory.score().intValue());
        assertEquals("not_for match: 'medical advice'", advisory.caution());
        // The relevance gate reports the positive score; the not_for gate owns the demotion.
        assertEquals(new GateVerdict(GateName.RELEVANCE, true,
                "score 7: intent matches 1 term(s): [\"gdpr\"]; triggers match 1 term(s): [\"gdpr\"]"),
                advisory.gates().get(1));
        assertEquals(new GateVerdict(GateName.NOT_FOR, true,
                "not_for advisory match 'medical advice' (matched term(s): [\"medical\",\"advice\"]); "
                        + "score demoted from 7 to 3"), advisory.gates().get(2));

        UnitTrace strict = t.units().get(2);
        assertEquals("skipped", strict.outcome());
        assertEquals(GateName.NOT_FOR, strict.rejectedBy());
        assertEquals(7, strict.score().intValue());
        assertNull(strict.caution());

        UnitTrace irrelevant = t.units().get(3);
        assertEquals(GateName.RELEVANCE, irrelevant.rejectedBy());
        assertNull(irrelevant.score());
    }

    @Test
    void diffDetectsAUnitFlippingSelectedToSkipped() {
        Manifest m = ManifestParser.parse(MANIFEST, "test");
        // As "agent", deploy-guide is selected; as "human" its audience excludes it,
        // so it flips to skipped — a genuine selected_to_skipped move.
        AgentPlan asAgent = KcpPlanner.plan(m, "deploy to production", PlanOptions.builder().role("agent").build());
        AgentPlan asHuman = KcpPlanner.plan(m, "deploy to production", PlanOptions.builder().role("human").build());

        PlanDiff diff = KcpPlanner.diffPlans(asAgent, asHuman);
        assertFalse(diff.identical());
        assertEquals(1, diff.moves().size());
        assertEquals("deploy-guide", diff.moves().get(0).id());
        assertEquals("selected_to_skipped", diff.moves().get(0).direction());
        assertEquals(16, diff.moves().get(0).from().score().intValue());

        assertTrue(KcpPlanner.diffPlans(asAgent, asAgent).identical());
    }
}
