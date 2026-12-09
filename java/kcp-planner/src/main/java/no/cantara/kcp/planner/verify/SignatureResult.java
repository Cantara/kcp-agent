package no.cantara.kcp.planner.verify;

import java.util.List;

/**
 * The verdict of manifest-signature verification. Mirrors {@code SignatureResult}
 * in {@code src/verify.ts}: a four-valued {@link #status} plus a human-readable
 * {@link #detail} and the publisher's {@link #keyId} when known.
 *
 * <p>Verification is fail-closed: a signature that is present but wrong is always
 * {@link #INVALID}; a signature that cannot be fetched is {@link #UNVERIFIABLE}
 * (left to policy, never silently downgraded to {@link #UNSIGNED}).</p>
 *
 * <p>pqc-design/design-v1.md §1.5 adds four fields, all optional (absent for
 * every pre-Port-4a LEGACY-profile result — the 3-arg constructor below keeps
 * every existing call site compiling unchanged):</p>
 *
 * @param status      one of {@link #VERIFIED}, {@link #INVALID}, {@link #UNVERIFIABLE}, {@link #UNSIGNED}
 * @param detail      a human-readable explanation of the verdict
 * @param keyId       the publisher's key id, or {@code null} when none is declared
 * @param algorithm   REGISTRY profile only, when {@code status} is {@code verified} or {@code invalid}: the
 *                    registry name of the candidate that determined the result ({@code EdDSA} path never sets this)
 * @param quantumSafe present alongside {@code algorithm}: that row's {@code quantum_safe}
 * @param additional  REGISTRY profile only, when the envelope has other candidates — every entry the
 *                    envelope declares, in envelope order, never silently dropped (RFC-0032 §6.3)
 * @param warnings    RFC-0032 §3.3 grace period (design-v1.md "grace period" decision, 2026-12-09), LEGACY
 *                    profile only: present (and non-empty) exactly when an ordinary single-signature EdDSA
 *                    envelope that verified cryptographically also violates one of RFC-0032 §3.3's
 *                    strict-parsing rules. Never changes {@code status}/{@code detail}.
 */
public record SignatureResult(
        String status,
        String detail,
        String keyId,
        String algorithm,
        Boolean quantumSafe,
        List<AdditionalSignatureStatus> additional,
        List<String> warnings) {

    /** The signature was checked against the manifest bytes and matches. */
    public static final String VERIFIED = "verified";
    /** A signature is present but does not match the manifest bytes — fail closed. */
    public static final String INVALID = "invalid";
    /** A signing block is declared but the signature/key could not be verified. */
    public static final String UNVERIFIABLE = "unverifiable";
    /** The manifest declares no signature. */
    public static final String UNSIGNED = "unsigned";

    /** The pre-Port-4a shape: every added field absent. */
    public SignatureResult(String status, String detail, String keyId) {
        this(status, detail, keyId, null, null, null, null);
    }

    /** Whether the signature verified against the manifest bytes. */
    public boolean verified() {
        return VERIFIED.equals(status);
    }
}
