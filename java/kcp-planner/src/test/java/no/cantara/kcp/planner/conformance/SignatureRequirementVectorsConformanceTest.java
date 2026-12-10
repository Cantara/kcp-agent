package no.cantara.kcp.planner.conformance;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;
import java.util.stream.Stream;

import no.cantara.kcp.planner.ManifestParser;
import no.cantara.kcp.planner.model.Manifest;
import no.cantara.kcp.planner.verify.AdditionalSignatureStatus;
import no.cantara.kcp.planner.verify.LoadError;
import no.cantara.kcp.planner.verify.ManifestVerifier;
import no.cantara.kcp.planner.verify.ResolvedMaterial;
import no.cantara.kcp.planner.verify.SignatureRegistry;
import no.cantara.kcp.planner.verify.SignatureRequirement;
import no.cantara.kcp.planner.verify.SignatureResult;
import no.cantara.kcp.planner.verify.VerifyOptions;

import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

/**
 * Conformance vectors for the {@code --require-signature[=<level>]} policy
 * (pqc-design/design-v1.md §4, Port 6). Each vector in {@code
 * vectors/require-signature/} is a frozen {@code (requirement, SignatureResult)
 * -&gt; error-or-null} fixture generated against the TypeScript reference's
 * {@code signatureRequirementError}. Mirrors TypeScript's {@code
 * test/require-signature-vectors.test.ts} and Rust's {@code
 * require_signature_vectors_conformance.rs}.
 *
 * <p>The policy is a pure function of a verification RESULT, so the vectors
 * carry results. What ties them to real verification is checked here too: a
 * vector naming a {@code verifyVector} is re-derived by running {@link
 * ManifestVerifier#verifyResolved} on that {@code vectors/verify/} fixture in
 * this JVM, and the requirement is applied to what actually came out.</p>
 *
 * <p>The Java port has no command-line tool, so the four scenarios the
 * TypeScript and Rust suites drive through their binaries are driven here
 * through the public library path ({@link ManifestVerifier#verify} + {@link
 * SignatureRequirement#error}) on the same committed examples.</p>
 */
class SignatureRequirementVectorsConformanceTest {

    private static Path vectorsDir() {
        return ConformanceVectors.vectorsDir().resolve("require-signature");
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
            out.add(Map.entry(f.getFileName().toString(), (Map<String, Object>) ConformanceVectors.parseJson(Files.readString(f))));
        }
        return out;
    }

    @SuppressWarnings("unchecked")
    private static SignatureResult toResult(Map<String, Object> raw) {
        Set<String> known = Set.of("status", "detail", "keyId", "algorithm", "quantumSafe", "additional", "warnings");
        assertTrue(known.containsAll(raw.keySet()), "a result field this port does not model: " + raw.keySet());
        List<Map<String, Object>> additional = (List<Map<String, Object>>) raw.get("additional");
        return new SignatureResult(
                (String) raw.get("status"),
                (String) raw.get("detail"),
                (String) raw.get("keyId"),
                (String) raw.get("algorithm"),
                (Boolean) raw.get("quantumSafe"),
                additional == null ? null : additional.stream()
                        .map(a -> new AdditionalSignatureStatus((String) a.get("keyId"), (String) a.get("algorithm"), (String) a.get("status")))
                        .collect(Collectors.toList()),
                (List<String>) raw.get("warnings"));
    }

    private static SignatureRequirement requirement(Map<String, Object> v) {
        return SignatureRequirement.parse((String) v.get("requirement"))
                .orElseThrow(() -> new AssertionError(v.get("name") + ": unknown requirement " + v.get("requirement")));
    }

    private static String check(SignatureRequirement requirement, SignatureResult result) {
        return requirement.error(result).orElse(null);
    }

    @Test
    void shipsANonTrivialCorpusCoveringBothLevels() throws IOException {
        List<Map.Entry<String, Map<String, Object>>> vectors = loadVectors();
        assertTrue(vectors.size() >= 20, "expected >= 20 vectors");
        for (SignatureRequirement level : SignatureRequirement.values()) {
            assertTrue(vectors.stream().anyMatch(e -> level.level().equals(e.getValue().get("requirement"))), "no vector for " + level.level());
        }
    }

    @Test
    void everyVectorNameMatchesItsFilename() throws IOException {
        for (Map.Entry<String, Map<String, Object>> e : loadVectors()) {
            assertEquals(e.getKey(), e.getValue().get("name") + ".json");
        }
    }

    @TestFactory
    List<DynamicTest> everyVectorProducesTheFrozenOutcome() throws IOException {
        List<DynamicTest> tests = new ArrayList<>();
        for (Map.Entry<String, Map<String, Object>> e : loadVectors()) {
            Map<String, Object> v = e.getValue();
            tests.add(DynamicTest.dynamicTest(v.get("name") + ": " + v.get("description"), () -> runVector(v)));
        }
        return tests;
    }

    @SuppressWarnings("unchecked")
    private void runVector(Map<String, Object> v) throws IOException {
        String name = (String) v.get("name");
        SignatureRequirement level = requirement(v);
        SignatureResult frozen = toResult((Map<String, Object>) v.get("signature"));
        Map<String, Object> expect = (Map<String, Object>) v.get("expect");
        Map<String, Map<String, Object>> unsupported = (Map<String, Map<String, Object>>) v.get("expect_if_unsupported");

        // 1. The frozen policy outcome(s), runtime-independent.
        assertEquals(expect.get("error"), check(level, frozen), name);
        if (unsupported != null) {
            for (Map.Entry<String, Map<String, Object>> u : unsupported.entrySet()) {
                assertEquals(u.getValue().get("error"), check(level, toResult((Map<String, Object>) u.getValue().get("signature"))),
                        name + " (without " + u.getKey() + ")");
            }
        }

        String from = (String) v.get("verifyVector");
        if (from == null) {
            return;
        }
        // 2. The frozen result is the verify corpus's own, not a copy that can drift.
        Map<String, Object> src = (Map<String, Object>) ConformanceVectors.parseJson(
                Files.readString(ConformanceVectors.vectorsDir().resolve("verify").resolve(from + ".json")));
        assertEquals(src.get("expect"), v.get("signature"), name + ": `signature` is not " + from + "'s `expect`");

        // 3. End to end in THIS JVM: verify for real, then apply the requirement.
        Map<String, Object> m = (Map<String, Object>) src.get("material");
        ResolvedMaterial material = new ResolvedMaterial(toLoaded(m.get("rawSignature")), toLoaded(m.get("declaredKey")),
                toLoaded(m.get("pinnedKey")), (String) m.get("manifestKeyId"), (String) m.get("schemeHint"));
        SignatureResult live = ManifestVerifier.verifyResolved((String) src.get("text"), material, SignatureRegistry::isAlgorithmImplemented);
        Object expected = expect.get("error");
        if (unsupported != null) {
            for (Map.Entry<String, Map<String, Object>> u : unsupported.entrySet()) {
                if (!SignatureRegistry.isAlgorithmImplemented(u.getKey())) {
                    expected = u.getValue().get("error");
                    break;
                }
            }
        }
        assertEquals(expected, check(level, live), name + ": live result " + live);
    }

    private static Object toLoaded(Object v) {
        if (v instanceof Map<?, ?> m) {
            return new LoadError((String) m.get("error"));
        }
        return v;
    }

    @Test
    @SuppressWarnings("unchecked")
    void quantumSafeIsStrictlyStricterThanAny() throws IOException {
        for (Map.Entry<String, Map<String, Object>> e : loadVectors()) {
            SignatureResult r = toResult((Map<String, Object>) e.getValue().get("signature"));
            boolean verified = SignatureRequirement.ANY.isSatisfiedBy(r);
            boolean quantumSafe = SignatureRequirement.QUANTUM_SAFE.isSatisfiedBy(r);
            assertEquals(r.verified(), verified, e.getKey());
            assertEquals(r.verified() && Boolean.TRUE.equals(r.quantumSafe()), quantumSafe, e.getKey());
            assertTrue(!quantumSafe || verified, e.getKey() + ": quantum-safe accepted what any rejects");
        }
    }

    @Test
    void anInvalidResultNeverSatisfiesEitherLevelEvenNamingAQuantumSafeAlgorithm() {
        SignatureResult forged = new SignatureResult(SignatureResult.INVALID, "x", null, "ML-DSA-65-Ed25519", true, null, null);
        assertEquals("signature required but invalid: x", check(SignatureRequirement.ANY, forged));
        assertEquals("quantum-safe signature required but invalid: x", check(SignatureRequirement.QUANTUM_SAFE, forged));
    }

    @Test
    void parseAcceptsExactlyTheDocumentedLevels() {
        assertEquals(Optional.of(SignatureRequirement.ANY), SignatureRequirement.parse("any"));
        assertEquals(Optional.of(SignatureRequirement.QUANTUM_SAFE), SignatureRequirement.parse("quantum-safe"));
        for (String bad : new String[] {"", "true", "Quantum-Safe", "quantum_safe", "pqc", "none", "verified", "Any", null}) {
            assertEquals(Optional.empty(), SignatureRequirement.parse(bad), String.valueOf(bad));
        }
    }

    // ── the four scenarios, on the committed examples, through the library path ──

    private static final String NOT_QUANTUM_SAFE =
            "quantum-safe signature required but the manifest verified with EdDSA, which is not quantum-safe";

    private static Path example(String name) {
        return ConformanceVectors.vectorsDir().getParent().resolve("examples").resolve(name);
    }

    private static SignatureResult verifyExample(String name, String trustedKey) throws IOException {
        Path file = Files.isDirectory(example(name)) ? example(name).resolve("knowledge.yaml") : example(name);
        String text = Files.readString(file);
        Manifest manifest = ManifestParser.parse(text, file.toString());
        return ManifestVerifier.verify(text, manifest.signing(), file.toString(), new VerifyOptions(trustedKey, null));
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Object> envelope(String name) throws IOException {
        return (Map<String, Object>) ConformanceVectors.parseJson(Files.readString(example(name).resolve("knowledge.yaml.sig")));
    }

    @SuppressWarnings("unchecked")
    private static String hybridKey() throws IOException {
        Map<String, Object> additional = ((List<Map<String, Object>>) envelope("sealed-hybrid").get("additional_signatures")).get(0);
        assertEquals("ML-DSA-65-Ed25519", additional.get("algorithm"));
        return (String) additional.get("public_key");
    }

    @Test
    void aClassicalOnlyVerifiedManifestDoesNotSatisfyQuantumSafe() throws IOException {
        SignatureResult sealed = verifyExample("sealed", null);
        assertTrue(sealed.verified());
        assertTrue(check(SignatureRequirement.QUANTUM_SAFE, sealed).startsWith(NOT_QUANTUM_SAFE), check(SignatureRequirement.QUANTUM_SAFE, sealed));

        SignatureResult pinned = verifyExample("sealed", (String) envelope("sealed").get("public_key"));
        assertTrue(pinned.verified());
        assertTrue(check(SignatureRequirement.QUANTUM_SAFE, pinned).startsWith(NOT_QUANTUM_SAFE));

        // RFC-0033 R3: dual-signed, no pinned hybrid key — the classical signature determines the result.
        SignatureResult dual = verifyExample("sealed-hybrid", null);
        assertTrue(dual.verified());
        assertEquals("EdDSA", dual.algorithm());
        assertTrue(check(SignatureRequirement.QUANTUM_SAFE, dual).startsWith(NOT_QUANTUM_SAFE));
        // ...and the refusal says what would make it pass — only when the hybrid
        // additional signature actually verified in this runtime.
        String hint = "(a verified ML-DSA-65-Ed25519 additional signature is present; pin its key with --trust-key to have it determine the result)";
        assertEquals(SignatureRegistry.isAlgorithmImplemented("ML-DSA-65-Ed25519"),
                check(SignatureRequirement.QUANTUM_SAFE, dual).endsWith(hint), check(SignatureRequirement.QUANTUM_SAFE, dual));
        assertFalse(check(SignatureRequirement.QUANTUM_SAFE, sealed).contains("--trust-key"));
    }

    @Test
    void bHybridVerifiedManifestSatisfiesQuantumSafe() throws IOException {
        SignatureResult hybrid = verifyExample("sealed-hybrid", hybridKey());
        if (SignatureRegistry.isAlgorithmImplemented("ML-DSA-65-Ed25519")) {
            assertTrue(hybrid.verified(), hybrid.toString());
            assertEquals("ML-DSA-65-Ed25519", hybrid.algorithm());
            assertEquals(Boolean.TRUE, hybrid.quantumSafe());
            assertEquals(null, check(SignatureRequirement.QUANTUM_SAFE, hybrid));
        } else {
            // Bouncy Castle absent: fails closed, never open.
            assertTrue(check(SignatureRequirement.QUANTUM_SAFE, hybrid).startsWith("quantum-safe signature required but unverifiable"));
        }
    }

    @Test
    void cTheAnyLevelIsUnchangedOnBothKinds() throws IOException {
        assertEquals(null, check(SignatureRequirement.ANY, verifyExample("sealed", null)));
        assertEquals(null, check(SignatureRequirement.ANY, verifyExample("sealed-hybrid", null)));
        if (SignatureRegistry.isAlgorithmImplemented("ML-DSA-65-Ed25519")) {
            assertEquals(null, check(SignatureRequirement.ANY, verifyExample("sealed-hybrid", hybridKey())));
        }
        String unsigned = check(SignatureRequirement.ANY, verifyExample("fjordwire", null));
        assertEquals("signature required but unsigned: manifest declares no signature", unsigned);
        assertFalse(unsigned.contains("quantum-safe"));
    }

    @Test
    void dUnsignedAndInvalidManifestsFailQuantumSafe() throws IOException {
        assertEquals("quantum-safe signature required but unsigned: manifest declares no signature",
                check(SignatureRequirement.QUANTUM_SAFE, verifyExample("fjordwire", null)));

        SignatureResult tampered = verifyExample("governed-skills/knowledge.tampered.yaml", null);
        assertEquals(SignatureResult.INVALID, tampered.status());
        assertTrue(check(SignatureRequirement.QUANTUM_SAFE, tampered).startsWith("quantum-safe signature required but invalid: "));

        SignatureResult wrongPin = verifyExample("sealed", "0boPh4gTKW/HJYdcKlUtvEP4IAl/XPhzMLsEAzxu2Og=");
        assertEquals(SignatureResult.INVALID, wrongPin.status());
        assertTrue(check(SignatureRequirement.QUANTUM_SAFE, wrongPin).startsWith("quantum-safe signature required but invalid: "));
    }
}
