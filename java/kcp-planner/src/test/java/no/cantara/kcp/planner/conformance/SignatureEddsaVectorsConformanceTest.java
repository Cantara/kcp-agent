package no.cantara.kcp.planner.conformance;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;

import no.cantara.kcp.planner.verify.SignatureRegistry;
import no.cantara.kcp.planner.verify.SignatureRegistry.Candidate;

import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.TestFactory;

/**
 * Function-level EdDSA / {@code ed25519-pure} construction vectors (RFC-0032
 * §4.3, §4.4), against the vendored {@code vectors/signature/eddsa.json}.
 * These exercise {@code SignatureRegistry.verifyCandidate} directly with the
 * production {@code REGISTRY}, at the candidate level — below and independent
 * of {@code ManifestVerifier}'s envelope parsing, key-selection, and
 * trailing-newline-retry logic (which {@code SignatureVerifyVectorsConformanceTest}
 * pins separately). Mirrors TypeScript's {@code test/signature-eddsa-vectors.test.ts}.
 */
class SignatureEddsaVectorsConformanceTest {

    @SuppressWarnings("unchecked")
    @TestFactory
    List<DynamicTest> eddsaVectors() throws IOException {
        var path = ConformanceVectors.vectorsDir().resolve("signature").resolve("eddsa.json");
        Map<String, Object> fixture = (Map<String, Object>) ConformanceVectors.parseJson(Files.readString(path));
        List<Map<String, Object>> vectors = (List<Map<String, Object>>) fixture.get("vectors");
        assertEquals(5, vectors.size(), "expected the full 5-vector corpus");

        List<DynamicTest> tests = new ArrayList<>();
        for (Map<String, Object> v : vectors) {
            String name = (String) v.get("name");
            boolean expectValid = "valid".equals(v.get("expect"));
            Candidate candidate = new Candidate(
                    (String) v.get("algorithm"),
                    Base64.getDecoder().decode((String) v.get("public_key")),
                    Base64.getDecoder().decode((String) v.get("signature")));
            byte[] message = Base64.getDecoder().decode((String) v.get("message_b64"));
            tests.add(DynamicTest.dynamicTest(name, () -> {
                boolean verified = SignatureRegistry.verifyCandidate(SignatureRegistry.REGISTRY, candidate, message);
                assertTrue(verified == expectValid, name + ": expected " + expectValid + ", got " + verified);
            }));
        }
        return tests;
    }
}
