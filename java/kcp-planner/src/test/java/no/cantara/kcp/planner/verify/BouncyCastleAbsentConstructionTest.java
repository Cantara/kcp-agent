package no.cantara.kcp.planner.verify;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.List;
import java.util.Map;

import no.cantara.kcp.planner.conformance.ConformanceVectors;

import org.junit.jupiter.api.Test;

/**
 * Port 4b, Q6 (pqc-design/design-v1.md §3.2): {@code bcprov-jdk18on} is
 * declared {@code <optional>true</optional>} in {@code kcp-planner}'s pom —
 * this test proves the fail-closed path for real, rather than asserting it
 * only by reading the code. It is run by a DEDICATED
 * {@code maven-surefire-plugin} execution
 * ({@code test-without-bouncycastle} in {@code kcp-planner/pom.xml}) with
 * {@code classpathDependencyExcludes} removing {@code bcprov-jdk18on} from
 * THAT execution's own test classpath — the exact situation a consumer who
 * never added the optional dependency is actually in. Under the ordinary
 * {@code default-test} execution (or an IDE run) Bouncy Castle IS present and
 * every assertion here still holds, because {@link
 * Rfc10073MlDsaEd25519Construction} and {@link SignatureRegistry} fail closed
 * on ANY error, not only a missing class — but only the dedicated,
 * BC-excluded execution proves WHICH failure mode actually fires
 * ({@code NoClassDefFoundError}, caught) when the jar is genuinely absent,
 * which is the whole point of Q6 being decided "optional" rather than
 * mandatory.
 *
 * <p>Every assertion below goes through {@link SignatureRegistry} or {@link
 * ManifestVerifier} — the one call site ({@code SignatureRegistry}'s
 * {@code verifyCandidate}/{@code isConstructionImplemented}) that actually
 * catches the linking failure (see {@link Rfc10073MlDsaEd25519Construction}'s
 * own class doc for why that catch cannot live inside that class itself: the
 * FIRST reference from outside it fails class linking before any of its own
 * {@code try} blocks are reachable). This test deliberately does NOT call
 * {@code Rfc10073MlDsaEd25519Construction} directly — doing so, unguarded,
 * is exactly what throws, by design, which is why production code never does
 * it either.</p>
 */
class BouncyCastleAbsentConstructionTest {

    @SuppressWarnings("unchecked")
    private static Map<String, Object> vectorByName(String name) throws IOException {
        Path path = ConformanceVectors.vectorsDir().resolve("signature").resolve("ml-dsa-65-ed25519.json");
        Map<String, Object> root = (Map<String, Object>) ConformanceVectors.parseJson(Files.readString(path));
        for (Map<String, Object> v : (List<Map<String, Object>>) root.get("vectors")) {
            if (name.equals(v.get("name"))) {
                return v;
            }
        }
        throw new IllegalStateException("vector not found: " + name);
    }

    @Test
    void selfTestReportsNotImplementedRatherThanCrashing() {
        // RFC-0033 §4.5 / Q6: a missing backend is "not implemented", not a
        // crash — SignatureRegistry.isAlgorithmImplemented is the one call
        // site that catches the class-linking failure (NoClassDefFoundError)
        // and is the exact call ManifestVerifier makes before it will ever
        // consider the hybrid row.
        assertFalse(SignatureRegistry.isAlgorithmImplemented("ML-DSA-65-Ed25519"));
    }

    @Test
    void verifyCandidateOnARealValidVectorReturnsFalseRatherThanCrashing() throws IOException {
        Map<String, Object> v = vectorByName("kcp-valid");
        byte[] publicKey = Base64.getDecoder().decode((String) v.get("public_key"));
        byte[] signature = Base64.getDecoder().decode((String) v.get("signature"));
        byte[] message = Base64.getDecoder().decode((String) v.get("message_b64"));
        SignatureRegistry.Candidate candidate = new SignatureRegistry.Candidate("ML-DSA-65-Ed25519", publicKey, signature);
        // Without Bouncy Castle, even a genuinely valid signature must come
        // back false (fail-closed) through the real production dispatch path
        // — never a NoClassDefFoundError escaping to the caller.
        assertFalse(SignatureRegistry.verifyCandidate(SignatureRegistry.REGISTRY, candidate, message));
    }

    /**
     * End to end through {@code ManifestVerifier}, on the real
     * {@code registry-hybrid-only-verified} vectors/verify fixture: with
     * Bouncy Castle genuinely absent, the result must be exactly that
     * vector's own {@code expect_if_unsupported.ML-DSA-65-Ed25519} branch
     * (design-v1.md §1.3 Decision D2's "unsupported" mapping) — never a
     * crash, never a false "verified".
     */
    @Test
    @SuppressWarnings("unchecked")
    void endToEndManifestVerificationReportsUnverifiableRatherThanCrashing() throws IOException {
        Path path = ConformanceVectors.vectorsDir().resolve("verify").resolve("registry-hybrid-only-verified.json");
        Map<String, Object> v = (Map<String, Object>) ConformanceVectors.parseJson(Files.readString(path));
        String text = (String) v.get("text");
        Map<String, Object> rawMaterial = (Map<String, Object>) v.get("material");
        ResolvedMaterial material = new ResolvedMaterial(
                rawMaterial.get("rawSignature"),
                rawMaterial.get("declaredKey"),
                rawMaterial.get("pinnedKey"),
                (String) rawMaterial.get("manifestKeyId"),
                (String) rawMaterial.get("schemeHint"));
        Map<String, Object> expectIfUnsupported =
                (Map<String, Object>) ((Map<String, Object>) v.get("expect_if_unsupported")).get("ML-DSA-65-Ed25519");

        SignatureResult actual = ManifestVerifier.verifyResolved(text, material, SignatureRegistry::isAlgorithmImplemented);

        assertEquals(expectIfUnsupported.get("status"), actual.status());
        assertEquals(expectIfUnsupported.get("detail"), actual.detail());
        assertEquals(expectIfUnsupported.get("keyId"), actual.keyId());
    }
}
