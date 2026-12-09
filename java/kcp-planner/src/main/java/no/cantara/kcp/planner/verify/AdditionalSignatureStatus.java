package no.cantara.kcp.planner.verify;

/**
 * One other candidate in a REGISTRY-profile envelope's {@code
 * additional_signatures} (pqc-design/design-v1.md §1.5). Mirrors {@code
 * AdditionalSignatureStatus} in {@code src/verify.ts}. Never present for a
 * LEGACY-profile result.
 *
 * @param keyId     the candidate's declared key id
 * @param algorithm the candidate's registry algorithm name
 * @param status    {@value SignatureResult#VERIFIED} or {@code "unsupported"}
 */
public record AdditionalSignatureStatus(String keyId, String algorithm, String status) {

    /** The candidate's algorithm was not registered or not implemented in this runtime — recorded, never dropped (RFC-0032 §6.3). */
    public static final String UNSUPPORTED = "unsupported";
}
