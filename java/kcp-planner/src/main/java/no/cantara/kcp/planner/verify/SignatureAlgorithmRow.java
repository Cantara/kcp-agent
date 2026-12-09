package no.cantara.kcp.planner.verify;

import java.util.Map;

/**
 * A row of the algorithm-agnostic signature registry, field for field as the
 * vendored {@code vectors/signature/registry/signature-algorithms.json} has it.
 * Mirrors {@code SignatureAlgorithmRow} in {@code src/signature-registry.ts}
 * (pqc-design/design-v1.md §1.6, §2 Decision D4). RFC-0032 §4.5 requires each
 * implementation to keep the registry as a constant table in its own code,
 * never loaded at run time — {@link SignatureRegistry#REGISTRY} is that table.
 *
 * @param name          the registered algorithm name, e.g. {@code EdDSA}
 * @param quantumSafe   whether the algorithm is believed quantum-safe
 * @param spkiPrefixHex the fixed SubjectPublicKeyInfo prefix (hex) every key of this row starts with
 * @param publicKeyLen  the exact encoded public key length, in bytes
 * @param signatureLen  the exact encoded signature length, in bytes
 * @param construction  the name of the cryptographic construction that verifies this row
 * @param params        construction-specific parameters, opaque to the registry itself
 */
public record SignatureAlgorithmRow(
        String name,
        boolean quantumSafe,
        String spkiPrefixHex,
        int publicKeyLen,
        int signatureLen,
        String construction,
        Map<String, Object> params) {
}
