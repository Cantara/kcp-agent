package no.cantara.kcp.planner.conformance;

import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;

import no.cantara.kcp.planner.verify.SignatureAlgorithmRow;
import no.cantara.kcp.planner.verify.SignatureRegistry;
import no.cantara.kcp.planner.verify.SignatureRegistry.Candidate;

import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

/**
 * Dispatch test (RFC-0032 §10, §4.6), against the vendored {@code
 * vectors/signature/dispatch-synthetic-row.json}. Proves {@code
 * SignatureRegistry.verifyCandidate} dispatches on the algorithm NAME via a
 * passed-in table (never the baked-in production {@code REGISTRY} only) and
 * actually enforces a row's declared byte lengths rather than hardcoding them.
 * Mirrors TypeScript's {@code test/signature-dispatch.test.ts}.
 */
class SignatureDispatchConformanceTest {

    @SuppressWarnings("unchecked")
    private static Map<String, Object> fixture() throws IOException {
        var path = ConformanceVectors.vectorsDir().resolve("signature").resolve("dispatch-synthetic-row.json");
        return (Map<String, Object>) ConformanceVectors.parseJson(Files.readString(path));
    }

    private static SignatureAlgorithmRow rowFrom(Map<String, Object> r) {
        @SuppressWarnings("unchecked")
        Map<String, Object> params = (Map<String, Object>) r.get("params");
        return new SignatureAlgorithmRow(
                (String) r.get("name"),
                Boolean.TRUE.equals(r.get("quantum_safe")),
                (String) r.get("spki_prefix_hex"),
                ((Number) r.get("public_key_len")).intValue(),
                ((Number) r.get("signature_len")).intValue(),
                (String) r.get("construction"),
                params);
    }

    @Test
    void theSyntheticRowNeverLeaksIntoTheProductionTable() throws IOException {
        Map<String, Object> fixture = fixture();
        @SuppressWarnings("unchecked")
        Map<String, Object> testOnlyRow = (Map<String, Object>) fixture.get("test_only_registry_row");
        String syntheticName = (String) testOnlyRow.get("name");
        assertFalse(SignatureRegistry.REGISTRY.stream().anyMatch(r -> r.name().equals(syntheticName)));
    }

    @TestFactory
    @SuppressWarnings("unchecked")
    List<DynamicTest> dispatchCases() throws IOException {
        Map<String, Object> fixture = fixture();
        Map<String, Object> testOnlyRowRaw = (Map<String, Object>) fixture.get("test_only_registry_row");
        SignatureAlgorithmRow testOnlyRow = rowFrom(testOnlyRowRaw);

        Map<String, Object> candidateRaw = (Map<String, Object>) fixture.get("candidate");
        Candidate candidate = new Candidate(
                (String) candidateRaw.get("algorithm"),
                Base64.getDecoder().decode((String) candidateRaw.get("public_key")),
                Base64.getDecoder().decode((String) candidateRaw.get("signature")));
        byte[] message = Base64.getDecoder().decode((String) fixture.get("message_b64"));

        List<Map<String, Object>> cases = (List<Map<String, Object>>) fixture.get("cases");
        List<DynamicTest> tests = new ArrayList<>();
        for (Map<String, Object> c : cases) {
            String name = (String) c.get("name");
            String table = (String) c.get("table");
            boolean expectValid = "valid".equals(c.get("expect"));
            tests.add(DynamicTest.dynamicTest(name, () -> {
                List<SignatureAlgorithmRow> rows;
                if ("test_only_registry_row".equals(table)) {
                    rows = List.of(testOnlyRow);
                } else if ("production_registry_file".equals(table)) {
                    rows = SignatureRegistry.REGISTRY;
                } else if (table.startsWith("test_only_registry_row with signature_len changed")) {
                    rows = List.of(new SignatureAlgorithmRow(
                            testOnlyRow.name(), testOnlyRow.quantumSafe(), testOnlyRow.spkiPrefixHex(),
                            testOnlyRow.publicKeyLen(), 63, testOnlyRow.construction(), testOnlyRow.params()));
                } else {
                    throw new IllegalArgumentException("unrecognized table reference: " + table);
                }
                boolean verified = SignatureRegistry.verifyCandidate(rows, candidate, message);
                assertTrue(verified == expectValid, name + ": expected " + expectValid + ", got " + verified);
            }));
        }
        return tests;
    }
}
