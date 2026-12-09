package no.cantara.kcp.planner.conformance;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.util.List;
import java.util.Map;

import no.cantara.kcp.planner.verify.SignatureAlgorithmRow;
import no.cantara.kcp.planner.verify.SignatureRegistry;

import org.junit.jupiter.api.Test;

/**
 * Registry conformance (RFC-0032 §4.5, pqc-design/design-v1.md §1.6/§2): every
 * row {@code SignatureRegistry.REGISTRY} claims must equal, field for field,
 * the matching row in the vendored {@code
 * vectors/signature/registry/signature-algorithms.json}, and {@code EdDSA}
 * must always be present. Mirrors TypeScript's {@code
 * test/signature-registry.test.ts}. Port 4a claims both vendored rows (Java
 * wires a real construction only for {@code EdDSA}'s — see {@code
 * SignatureRegistry}'s class doc for why {@code ML-DSA-65-Ed25519} is claimed
 * as DATA without being implemented).
 */
class SignatureRegistryConformanceTest {

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> vendoredRows() throws IOException {
        var path = ConformanceVectors.vectorsDir().resolve("signature").resolve("registry").resolve("signature-algorithms.json");
        return (List<Map<String, Object>>) ConformanceVectors.parseJson(Files.readString(path));
    }

    @Test
    void alwaysIncludesEdDSA() {
        assertTrue(SignatureRegistry.REGISTRY.stream().anyMatch(r -> r.name().equals("EdDSA")));
    }

    @Test
    void claimsBothVendoredRows() {
        assertEquals(List.of("EdDSA", "ML-DSA-65-Ed25519"),
                SignatureRegistry.REGISTRY.stream().map(SignatureAlgorithmRow::name).toList());
    }

    @Test
    void everyClaimedRowMatchesTheVendoredFileFieldForField() throws IOException {
        List<Map<String, Object>> vendored = vendoredRows();
        for (SignatureAlgorithmRow claimed : SignatureRegistry.REGISTRY) {
            Map<String, Object> v = vendored.stream()
                    .filter(r -> claimed.name().equals(r.get("name")))
                    .findFirst()
                    .orElse(null);
            assertTrue(v != null, "'" + claimed.name() + "' must exist in the vendored registry file");
            assertEquals(v.get("name"), claimed.name(), claimed.name() + ".name");
            assertEquals(v.get("quantum_safe"), claimed.quantumSafe(), claimed.name() + ".quantum_safe");
            assertEquals(v.get("spki_prefix_hex"), claimed.spkiPrefixHex(), claimed.name() + ".spki_prefix_hex");
            assertEquals(((Number) v.get("public_key_len")).intValue(), claimed.publicKeyLen(), claimed.name() + ".public_key_len");
            assertEquals(((Number) v.get("signature_len")).intValue(), claimed.signatureLen(), claimed.name() + ".signature_len");
            assertEquals(v.get("construction"), claimed.construction(), claimed.name() + ".construction");
            @SuppressWarnings("unchecked")
            Map<String, Object> vParams = (Map<String, Object>) v.get("params");
            assertEquals(vParams.size(), claimed.params().size(), claimed.name() + ".params size");
            for (Map.Entry<String, Object> e : vParams.entrySet()) {
                Object claimedValue = claimed.params().get(e.getKey());
                Object vendoredValue = e.getValue();
                if (vendoredValue instanceof Number n && claimedValue instanceof Number cn) {
                    assertEquals(n.longValue(), cn.longValue(), claimed.name() + ".params." + e.getKey());
                } else {
                    assertEquals(vendoredValue, claimedValue, claimed.name() + ".params." + e.getKey());
                }
            }
        }
    }
}
