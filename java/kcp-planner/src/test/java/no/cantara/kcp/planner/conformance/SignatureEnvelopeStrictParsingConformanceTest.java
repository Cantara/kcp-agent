package no.cantara.kcp.planner.conformance;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;

import no.cantara.kcp.planner.verify.SignatureEnvelope;

import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

/**
 * Strict envelope parsing vectors (RFC-0032 §3.3, §6.2), against the vendored
 * {@code vectors/signature/envelope/strict-parsing.json}. Feeds the raw bytes
 * (decoded from {@code sig_file_base64}, NOT re-encoded as UTF-8 text first —
 * several vectors are deliberately not valid UTF-8 or carry a BOM) straight to
 * {@code SignatureEnvelope.parseEnvelopeStrict}, below envelope classification
 * and the rest of {@code ManifestVerifier}'s REGISTRY profile. Mirrors
 * TypeScript's {@code test/signature-envelope.test.ts}.
 */
class SignatureEnvelopeStrictParsingConformanceTest {

    @SuppressWarnings("unchecked")
    private static Map<String, Object> fixture() throws IOException {
        var path = ConformanceVectors.vectorsDir().resolve("signature").resolve("envelope").resolve("strict-parsing.json");
        return (Map<String, Object>) ConformanceVectors.parseJson(Files.readString(path));
    }

    @Test
    void shipsTheFull25VectorCorpus() throws IOException {
        @SuppressWarnings("unchecked")
        List<Map<String, Object>> vectors = (List<Map<String, Object>>) fixture().get("vectors");
        assertEquals(25, vectors.size());
    }

    @TestFactory
    @SuppressWarnings("unchecked")
    List<DynamicTest> strictParsingVectors() throws IOException {
        List<Map<String, Object>> vectors = (List<Map<String, Object>>) fixture().get("vectors");
        List<DynamicTest> tests = new ArrayList<>();
        for (Map<String, Object> v : vectors) {
            String name = (String) v.get("name");
            boolean expectValid = "valid".equals(v.get("expect"));
            byte[] bytes = Base64.getDecoder().decode((String) v.get("sig_file_base64"));
            tests.add(DynamicTest.dynamicTest(name, () -> {
                SignatureEnvelope.EnvelopeParseResult result = SignatureEnvelope.parseEnvelopeStrict(bytes);
                assertTrue(result.ok() == expectValid,
                        name + ": expected ok=" + expectValid + ", got ok=" + result.ok() + " reason=" + result.reason());
            }));
        }
        return tests;
    }

    // Direct unit tests for the "grace period" functions, in isolation from the
    // vector corpus — mirrors the non-corpus describe blocks of
    // test/signature-envelope.test.ts.

    @Test
    void gracePeriodIsUnconditionallyTrueToday() {
        assertTrue(SignatureEnvelope.gracePeriodActive());
    }

    @Test
    void gracePeriodWarningsForReturnsNullForARawSignatureFile() {
        assertEquals(null, SignatureEnvelope.gracePeriodWarningsFor("not json at all, a raw ed25519 signature file"));
    }

    @Test
    void gracePeriodWarningsForReturnsNullForNonObjectJson() {
        assertEquals(null, SignatureEnvelope.gracePeriodWarningsFor("[]"));
        assertEquals(null, SignatureEnvelope.gracePeriodWarningsFor("\"hello\""));
        assertEquals(null, SignatureEnvelope.gracePeriodWarningsFor("42"));
        assertEquals(null, SignatureEnvelope.gracePeriodWarningsFor("null"));
    }

    @Test
    void gracePeriodWarningsForReturnsNullForAStrictCleanEnvelope() throws IOException {
        assertEquals(null, SignatureEnvelope.gracePeriodWarningsFor(vectorText("valid-baseline")));
    }

    @Test
    void gracePeriodWarningsForNamesTheViolatedRule() throws IOException {
        List<String> missingKeyId = SignatureEnvelope.gracePeriodWarningsFor(vectorText("malformed-absent-key-id"));
        assertEquals(1, missingKeyId.size());
        assertTrue(missingKeyId.get(0).contains("RFC-0032 §3.3 rule 6"));
        assertTrue(missingKeyId.get(0).contains(SignatureEnvelope.GRACE_PERIOD_ENDS_IN_VERSION));

        List<String> duplicateMember = SignatureEnvelope.gracePeriodWarningsFor(vectorText("malformed-duplicate-member"));
        assertEquals(1, duplicateMember.size());
        assertTrue(duplicateMember.get(0).contains("RFC-0032 §3.3 rule 5"));
        assertTrue(duplicateMember.get(0).contains(SignatureEnvelope.GRACE_PERIOD_ENDS_IN_VERSION));
    }

    @SuppressWarnings("unchecked")
    private static String vectorText(String name) throws IOException {
        List<Map<String, Object>> vectors = (List<Map<String, Object>>) fixture().get("vectors");
        for (Map<String, Object> v : vectors) {
            if (name.equals(v.get("name"))) {
                return new String(Base64.getDecoder().decode((String) v.get("sig_file_base64")), java.nio.charset.StandardCharsets.UTF_8);
            }
        }
        throw new IllegalArgumentException("no such vector: " + name);
    }
}
