package no.cantara.kcp.planner;

import java.util.List;

import no.cantara.kcp.planner.model.Unit;

/**
 * A unit the planner selected, with its relevance score and the reasons behind
 * every decision. Mirrors {@code PlannedUnit} in {@code src/planner.ts}.
 *
 * @param id                  the unit id
 * @param path                the unit content path
 * @param intent              the unit intent
 * @param score               the relevance score — already demoted when {@code caution} is set
 * @param reasons             the per-signal scoring and gating reasons, in order
 * @param caution             the advisory negative-routing annotation when a {@code not_for} match
 *                            demoted this unit (e.g. {@code not_for match: 'end-user login'}), else {@code null}
 * @param payment             the payment decision
 * @param requiresAttestation whether this unit requires attestation
 * @param loadEligible        whether the unit can actually be loaded (vs listed but gated)
 * @param actionScope         the unit's declared action scope, echoed from the manifest, or {@code null}
 */
public record PlannedUnit(
        String id,
        String path,
        String intent,
        int score,
        List<String> reasons,
        String caution,
        PaymentPlan payment,
        boolean requiresAttestation,
        boolean loadEligible,
        Unit.ActionScope actionScope) {
}
