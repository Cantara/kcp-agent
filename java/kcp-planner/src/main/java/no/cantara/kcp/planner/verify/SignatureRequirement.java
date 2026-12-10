package no.cantara.kcp.planner.verify;

import java.util.Optional;

/**
 * The signature REQUIREMENT policy (pqc-design/design-v1.md §4, Port 6): what
 * {@code --require-signature[=<level>]} demands of a verification result. A port
 * of {@code src/signature-requirement.ts}, messages included; both replay
 * {@code vectors/require-signature/}.
 *
 * <p>This is deliberately not a verification path. {@link #error} is a pure
 * function of the {@link SignatureResult} the verifier already produced — it
 * never looks at keys, bytes or the registry, so it cannot promote or demote an
 * algorithm.</p>
 *
 * <p>RFC-0033 R3 falls out of the definition of {@link #QUANTUM_SAFE} without a
 * special case: a dual-signed manifest read without a pinned hybrid key is
 * determined by its classical top-level signature, reports {@code quantumSafe:
 * false}, and so does not satisfy it — a verified <em>additional</em> signature is
 * not enough, because an attacker who can forge the classical one can drop it.</p>
 *
 * <pre>{@code
 * LoadedManifest lm = client.load(location, true);
 * SignatureRequirement.QUANTUM_SAFE.error(lm.signature()).ifPresent(why -> {
 *     throw new IllegalStateException(lm.source() + ": " + why);
 * });
 * }</pre>
 */
public enum SignatureRequirement {

    /** Any verified signature, classical or quantum-safe (the bare {@code --require-signature}). */
    VERIFIED("verified"),

    /**
     * The result must be {@code verified} AND carry {@code quantumSafe: true}: the
     * signature that DETERMINED the result is a quantum-safe registry row (today:
     * {@code ML-DSA-65-Ed25519}).
     */
    QUANTUM_SAFE("quantum-safe");

    private final String level;

    SignatureRequirement(String level) {
        this.level = level;
    }

    /** The level's name, as written after {@code --require-signature=}. */
    public String level() {
        return level;
    }

    /**
     * Parse the value of {@code --require-signature=<value>}. Exact match only —
     * an unknown value is empty, never a fallback to a weaker requirement.
     *
     * @param value the text after {@code =}
     * @return the level, or empty when {@code value} is not one
     */
    public static Optional<SignatureRequirement> parse(String value) {
        for (SignatureRequirement r : values()) {
            if (r.level.equals(value)) {
                return Optional.of(r);
            }
        }
        return Optional.empty();
    }

    /**
     * Why {@code result} does not satisfy this requirement.
     *
     * @param result the verdict of {@link ManifestVerifier}
     * @return the refusal message, or empty when the requirement is met
     */
    public Optional<String> error(SignatureResult result) {
        if (this == VERIFIED) {
            return result.verified()
                    ? Optional.empty()
                    : Optional.of("signature required but " + result.status() + ": " + result.detail());
        }
        if (!result.verified()) {
            return Optional.of("quantum-safe signature required but " + result.status() + ": " + result.detail());
        }
        if (Boolean.TRUE.equals(result.quantumSafe())) {
            return Optional.empty();
        }
        // LEGACY-profile results carry no `algorithm`; that profile is EdDSA only.
        String algorithm = result.algorithm() != null ? result.algorithm() : "EdDSA";
        return Optional.of("quantum-safe signature required but the manifest verified with " + algorithm
                + ", which is not quantum-safe: " + result.detail());
    }

    /** Whether {@code result} satisfies this requirement. */
    public boolean isSatisfiedBy(SignatureResult result) {
        return error(result).isEmpty();
    }
}
