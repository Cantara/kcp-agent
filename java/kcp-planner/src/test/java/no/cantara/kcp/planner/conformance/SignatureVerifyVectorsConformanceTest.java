package no.cantara.kcp.planner.conformance;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.stream.Stream;

import no.cantara.kcp.planner.verify.AdditionalSignatureStatus;
import no.cantara.kcp.planner.verify.LoadError;
import no.cantara.kcp.planner.verify.ManifestVerifier;
import no.cantara.kcp.planner.verify.ResolvedMaterial;
import no.cantara.kcp.planner.verify.SignatureRegistry;
import no.cantara.kcp.planner.verify.SignatureResult;

import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

/**
 * Conformance vectors for the pure verification core (pqc-design/design-v1.md
 * §1.1, §1.8). Each vector in {@code vectors/verify/} is a frozen {@code
 * (text, material) -&gt; expected SignatureResult} fixture, generated against
 * the TypeScript reference. This proves the Java port's resolve-layer/pure-core
 * split and its registry/envelope/grace-period behavior are conformant:
 * {@code ManifestVerifier.verifyResolved} must reproduce the exact same
 * outcome TypeScript's {@code verifyResolved} does, for every vector —
 * including every hybrid (ML-DSA-65-Ed25519) vector, where Java's outcome must
 * match TypeScript's {@code expect_if_unsupported} branch, since Java has no
 * construction for that row yet (Port 4b). Mirrors TypeScript's {@code
 * test/verify-vectors.test.ts}.
 */
class SignatureVerifyVectorsConformanceTest {

    private static Path vectorsDir() {
        return ConformanceVectors.vectorsDir().resolve("verify");
    }

    @SuppressWarnings("unchecked")
    private static List<Map.Entry<String, Map<String, Object>>> loadVectors() throws IOException {
        List<Path> files;
        try (Stream<Path> s = Files.list(vectorsDir())) {
            files = s.filter(p -> p.getFileName().toString().endsWith(".json"))
                    .sorted(Comparator.comparing(Path::getFileName))
                    .toList();
        }
        List<Map.Entry<String, Map<String, Object>>> out = new ArrayList<>();
        for (Path f : files) {
            Map<String, Object> v = (Map<String, Object>) ConformanceVectors.parseJson(Files.readString(f));
            out.add(Map.entry(f.getFileName().toString(), v));
        }
        return out;
    }

    @Test
    void shipsANonTrivialCorpus() throws IOException {
        assertTrue(loadVectors().size() >= 20, "expected >= 20 vectors");
    }

    @Test
    void everyVectorNameMatchesItsFilename() throws IOException {
        for (Map.Entry<String, Map<String, Object>> e : loadVectors()) {
            assertEquals(e.getKey(), e.getValue().get("name") + ".json");
        }
    }

    @Test
    void everyVectorNamingTheHybridRowCarriesExpectIfUnsupported() throws IOException {
        for (Map.Entry<String, Map<String, Object>> e : loadVectors()) {
            Map<String, Object> v = e.getValue();
            String name = (String) v.get("name");
            // Only the resolved MATERIAL's own content counts (mirrors TS's
            // `JSON.stringify(v.material).includes(...)`) — several vectors'
            // prose *describes* the hybrid row while deliberately exercising a
            // different, unrelated algorithm (e.g.
            // registry-additional-unsupported-algorithm-not-dropped.json's
            // description), and must not be swept into this check.
            if (String.valueOf(v.get("material")).contains("ML-DSA-65-Ed25519") && !name.contains("downgrade")) {
                assertTrue(v.get("expect_if_unsupported") != null,
                        name + " touches the hybrid row but has no expect_if_unsupported");
            }
        }
    }

    @TestFactory
    List<DynamicTest> everyVectorProducesTheFrozenOutcome() throws IOException {
        List<DynamicTest> tests = new ArrayList<>();
        for (Map.Entry<String, Map<String, Object>> e : loadVectors()) {
            Map<String, Object> v = e.getValue();
            String name = (String) v.get("name");
            String description = (String) v.get("description");
            tests.add(DynamicTest.dynamicTest(name + ": " + description, () -> runVector(v)));
        }
        return tests;
    }

    @SuppressWarnings("unchecked")
    private void runVector(Map<String, Object> v) {
        String name = (String) v.get("name");
        String text = (String) v.get("text");
        ResolvedMaterial material = toMaterial((Map<String, Object>) v.get("material"));

        if (Boolean.TRUE.equals(v.get("implementedReturnsFalse"))) {
            SignatureResult actual = ManifestVerifier.verifyResolved(text, material, alg -> false);
            assertResultMatches(name, actual, (Map<String, Object>) v.get("expect"));
            return;
        }

        // Port 3 (design-v1.md §1.8): run against the REAL self-test, never
        // forced either way. Java's real predicate genuinely reports
        // ML-DSA-65-Ed25519 as not implemented (no construction wired — Port
        // 4b), so a vector touching the hybrid row deterministically picks its
        // `expect_if_unsupported` branch here.
        SignatureResult actual = ManifestVerifier.verifyResolved(text, material, SignatureRegistry::isAlgorithmImplemented);
        Map<String, Object> expectIfUnsupported = (Map<String, Object>) v.get("expect_if_unsupported");
        if (expectIfUnsupported != null) {
            for (Map.Entry<String, Object> entry : expectIfUnsupported.entrySet()) {
                if (!SignatureRegistry.isAlgorithmImplemented(entry.getKey())) {
                    assertResultMatches(name, actual, (Map<String, Object>) entry.getValue());
                    return;
                }
            }
        }
        assertResultMatches(name, actual, (Map<String, Object>) v.get("expect"));
    }

    private static Object toLoaded(Object v) {
        if (v == null) {
            return null;
        }
        if (v instanceof Map<?, ?> m) {
            return new LoadError((String) m.get("error"));
        }
        return v; // String
    }

    private static ResolvedMaterial toMaterial(Map<String, Object> raw) {
        return new ResolvedMaterial(
                toLoaded(raw.get("rawSignature")),
                toLoaded(raw.get("declaredKey")),
                toLoaded(raw.get("pinnedKey")),
                (String) raw.get("manifestKeyId"),
                (String) raw.get("schemeHint"));
    }

    /**
     * Detail strings whose SUFFIX comes straight from a caught exception's own
     * message are compared by prefix only: that suffix is the underlying
     * platform crypto library's own wording (JDK {@code KeyFactory} vs.
     * Node's WebCrypto binding), not one of RFC-0032's contract strings —
     * pre-existing, inherent, cross-runtime text this port neither introduces
     * nor is scoped to paper over with a hardcoded translation. Every OTHER
     * detail string (including every new registry/envelope/grace-period one
     * this port adds) is still compared byte-for-byte.
     */
    private static final List<String> PLATFORM_EXCEPTION_TEXT_PREFIXES = List.of("cannot import public key: ");

    @SuppressWarnings("unchecked")
    private static void assertResultMatches(String vectorName, SignatureResult actual, Map<String, Object> expected) {
        assertEquals(expected.get("status"), actual.status(), vectorName + ": status");
        String expectedDetail = (String) expected.get("detail");
        String prefix = PLATFORM_EXCEPTION_TEXT_PREFIXES.stream().filter(expectedDetail::startsWith).findFirst().orElse(null);
        if (prefix != null) {
            assertTrue(actual.detail().startsWith(prefix), vectorName + ": detail prefix — expected <" + prefix
                    + "...> but was: <" + actual.detail() + ">");
        } else {
            assertEquals(expectedDetail, actual.detail(), vectorName + ": detail");
        }
        assertEquals(expected.get("keyId"), actual.keyId(), vectorName + ": keyId");
        assertEquals(expected.get("algorithm"), actual.algorithm(), vectorName + ": algorithm");
        assertEquals(expected.get("quantumSafe"), actual.quantumSafe(), vectorName + ": quantumSafe");

        List<Map<String, Object>> expectedAdditional = (List<Map<String, Object>>) expected.get("additional");
        if (expectedAdditional == null) {
            assertEquals(null, actual.additional(), vectorName + ": additional should be absent");
        } else {
            assertEquals(expectedAdditional.size(),
                    actual.additional() == null ? -1 : actual.additional().size(), vectorName + ": additional size");
            for (int i = 0; i < expectedAdditional.size(); i++) {
                Map<String, Object> e = expectedAdditional.get(i);
                AdditionalSignatureStatus a = actual.additional().get(i);
                assertEquals(e.get("keyId"), a.keyId(), vectorName + ": additional[" + i + "].keyId");
                assertEquals(e.get("algorithm"), a.algorithm(), vectorName + ": additional[" + i + "].algorithm");
                assertEquals(e.get("status"), a.status(), vectorName + ": additional[" + i + "].status");
            }
        }

        List<String> expectedWarnings = (List<String>) expected.get("warnings");
        assertEquals(expectedWarnings, actual.warnings(), vectorName + ": warnings");
    }
}
