package no.cantara.kcp.planner.verify;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.KeyFactory;
import java.security.Provider;
import java.security.PublicKey;
import java.security.Security;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import java.util.Map;

import no.cantara.kcp.planner.conformance.ConformanceVectors;

import org.bouncycastle.jcajce.spec.ContextParameterSpec;
import org.bouncycastle.jce.provider.BouncyCastleProvider;
import org.junit.jupiter.api.DynamicTest;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.TestFactory;

/**
 * Port 4b (RFC-0033 §4): function-level vectors for the construction
 * {@code rfc10073-mldsa-ed25519}, run directly against
 * {@link Rfc10073MlDsaEd25519Construction} — the vendored, 26-vector
 * {@code vectors/signature/ml-dsa-65-ed25519.json} corpus (the same vectors
 * knowledge-context-protocol's own Java reference, Rust, and TypeScript all
 * run; see that file's own {@code "$schema_note"}: {@code context_b64} is a
 * TEST INPUT ONLY — production dispatch always uses the registry row's fixed
 * {@code KCP-MANIFEST-SIG-V1} context, exercised separately by {@link
 * #endToEndThroughProductionDispatch()}).
 *
 * <p>{@link #everyVectorAgreesWithBouncyCastlesOwnCompositeImplementation()}
 * is the differential-oracle cross-check RFC-0033 §12.3 asks for: Bouncy
 * Castle's OWN composite {@code Signature}/{@code KeyFactory} SPI (an
 * implementation of the whole construction nobody in this repository, nor
 * knowledge-context-protocol, wrote) must agree with the two-call procedure
 * on all 26 vectors. That SPI is NEVER used on the production path — see
 * {@link Rfc10073MlDsaEd25519Construction}'s own class doc.</p>
 *
 * <p>{@link #mutationTestingSeparatesAndFromOr()} mutates a byte of a REAL,
 * freshly-decoded valid signature itself (not a pre-made vector) in each
 * component in turn, proving the AND-semantics hold independently of the
 * vendored corpus's own {@code kcp-mldsa-half-flipped}/
 * {@code kcp-ed25519-half-flipped} vectors (which {@link #constructionVectors()}
 * already runs).</p>
 */
class Rfc10073MlDsaEd25519ConstructionTest {

    private static final Path VECTORS_FILE =
            ConformanceVectors.vectorsDir().resolve("signature").resolve("ml-dsa-65-ed25519.json");

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> readVectors() throws IOException {
        Map<String, Object> root = (Map<String, Object>) ConformanceVectors.parseJson(Files.readString(VECTORS_FILE));
        return (List<Map<String, Object>>) root.get("vectors");
    }

    private static Map<String, Object> byName(String name) throws IOException {
        for (Map<String, Object> v : readVectors()) {
            if (name.equals(v.get("name"))) {
                return v;
            }
        }
        throw new IllegalStateException("vector not found: " + name);
    }

    private static byte[] b64(Map<String, Object> v, String field) {
        return Base64.getDecoder().decode((String) v.get(field));
    }

    @Test
    void shipsAllTwentySixVectors() throws IOException {
        assertEquals(26, readVectors().size());
    }

    /**
     * Every vector, called directly against {@link
     * Rfc10073MlDsaEd25519Construction#verifyWithContext} with its own {@code
     * context_b64} — the two-call AND-semantics procedure RFC-0033 §4.2
     * specifies, exercised exactly as §4.2 says a test must be able to: "the
     * checks are repeated in the construction because it is a function that
     * tests call directly."
     */
    @TestFactory
    List<DynamicTest> constructionVectors() throws IOException {
        List<DynamicTest> tests = new ArrayList<>();
        for (Map<String, Object> v : readVectors()) {
            String name = (String) v.get("name");
            boolean expectValid = "valid".equals(v.get("expect"));
            tests.add(DynamicTest.dynamicTest(name, () -> {
                byte[] publicKey = b64(v, "public_key");
                byte[] signature = b64(v, "signature");
                byte[] message = b64(v, "message_b64");
                byte[] context = b64(v, "context_b64");
                boolean actual = Rfc10073MlDsaEd25519Construction.verifyWithContext(publicKey, message, signature, context);
                assertEquals(expectValid, actual, "vector '" + name + "'");
            }));
        }
        return tests;
    }

    /**
     * Confirms the one shared production dispatch path end to end —
     * {@code SignatureRegistry.REGISTRY} → {@code verifyCandidate}'s
     * explicit-name branch → {@link Rfc10073MlDsaEd25519Construction#verify}
     * — under the registry
     * row's real, fixed context, and that {@code
     * isAlgorithmImplemented("ML-DSA-65-Ed25519")} now reports {@code true}
     * (the self-test passes): this is exactly the signal {@code
     * SignatureVerifyVectorsConformanceTest} reads to pick a vector's {@code
     * expect} branch instead of {@code expect_if_unsupported}.
     */
    @Test
    void endToEndThroughProductionDispatch() throws IOException {
        assertTrue(SignatureRegistry.isAlgorithmImplemented("ML-DSA-65-Ed25519"),
                "self-test must pass and report the algorithm as implemented");

        Map<String, Object> valid = byName("kcp-valid");
        Map<String, Object> wrongMessage = byName("kcp-wrong-message");

        SignatureRegistry.Candidate validCandidate =
                new SignatureRegistry.Candidate("ML-DSA-65-Ed25519", b64(valid, "public_key"), b64(valid, "signature"));
        assertTrue(SignatureRegistry.verifyCandidate(SignatureRegistry.REGISTRY, validCandidate, b64(valid, "message_b64")),
                "kcp-valid must verify through the full production dispatch path");

        SignatureRegistry.Candidate wrongMessageCandidate = new SignatureRegistry.Candidate(
                "ML-DSA-65-Ed25519", b64(wrongMessage, "public_key"), b64(wrongMessage, "signature"));
        assertFalse(SignatureRegistry.verifyCandidate(SignatureRegistry.REGISTRY, wrongMessageCandidate, b64(wrongMessage, "message_b64")),
                "kcp-wrong-message must be rejected through the full production dispatch path");
    }

    /**
     * RFC-0033 §12.3: Bouncy Castle's own composite {@code Signature}/
     * {@code KeyFactory} must agree with the two-call procedure on all 26
     * vectors. Uses the {@link Provider} overloads of {@code getInstance}
     * (not the provider-name-string ones) — mirrors
     * knowledge-context-protocol's own {@code KcpMlDsa65Ed25519ConstructionTest}
     * for the same reason it documents there (a {@code Signature$Delegate}
     * quirk of this oracle's SPI, with no bearing on the production path,
     * which never touches this SPI at all).
     */
    @Test
    void everyVectorAgreesWithBouncyCastlesOwnCompositeImplementation() throws Exception {
        Provider bc = new BouncyCastleProvider();
        Security.addProvider(bc);
        for (Map<String, Object> v : readVectors()) {
            String name = (String) v.get("name");
            byte[] publicKey = b64(v, "public_key");
            byte[] signature = b64(v, "signature");
            byte[] message = b64(v, "message_b64");
            byte[] context = b64(v, "context_b64");

            boolean ours = Rfc10073MlDsaEd25519Construction.verifyWithContext(publicKey, message, signature, context);
            boolean bouncyCastles = verifyWithBouncyCastleComposite(bc, publicKey, message, signature, context);
            assertEquals(ours, bouncyCastles,
                    "vector '" + name + "': our two-call result disagrees with Bouncy Castle's composite SPI");
        }
    }

    private static boolean verifyWithBouncyCastleComposite(
            Provider bc, byte[] publicKeyDer, byte[] message, byte[] signature, byte[] context) {
        try {
            KeyFactory keyFactory = KeyFactory.getInstance("COMPOSITE", bc);
            PublicKey publicKey = keyFactory.generatePublic(new X509EncodedKeySpec(publicKeyDer));
            Signature verifier = Signature.getInstance("MLDSA65-Ed25519-SHA512", bc);
            verifier.initVerify(publicKey);
            verifier.setParameter(new ContextParameterSpec(context));
            verifier.update(message);
            return verifier.verify(signature);
        } catch (Exception e) {
            // Same fail-closed rule as the production path: any oracle-side
            // error (rejected key encoding, rejected OID, etc.) means "not
            // valid", not a test error — several vectors (bad lengths/
            // prefix/OID) are expected to throw here exactly as they are
            // expected to return false from our own checks.
            return false;
        }
    }

    /**
     * Mutation testing the AND-semantics directly (not via the vendored
     * corpus's own pre-made {@code kcp-mldsa-half-flipped}/
     * {@code kcp-ed25519-half-flipped} vectors, which {@link
     * #constructionVectors()} already runs): take {@code kcp-valid}'s real
     * signature, flip one bit in ONLY the ML-DSA component, confirm
     * rejection; flip one bit in ONLY the Ed25519 component (of the
     * unmodified original signature), confirm rejection.
     */
    @Test
    void mutationTestingSeparatesAndFromOr() throws IOException {
        Map<String, Object> valid = byName("kcp-valid");
        byte[] publicKey = b64(valid, "public_key");
        byte[] message = b64(valid, "message_b64");
        byte[] context = b64(valid, "context_b64");
        byte[] signature = b64(valid, "signature");
        assertEquals(3373, signature.length, "sanity: kcp-valid's signature must be the full composite length");

        // Sanity: the unmodified signature verifies, so the two mutations
        // below are proven to break something that was genuinely working.
        assertTrue(Rfc10073MlDsaEd25519Construction.verifyWithContext(publicKey, message, signature, context),
                "the unmutated kcp-valid signature must verify first");

        // ML-DSA component is signature[0, 3309); flip one bit well inside it.
        byte[] mldsaFlipped = signature.clone();
        mldsaFlipped[1500] ^= 0x01;
        assertFalse(Rfc10073MlDsaEd25519Construction.verifyWithContext(publicKey, message, mldsaFlipped, context),
                "flipping one bit of ONLY the ML-DSA component must reject (AND, not OR)");

        // Ed25519 component is signature[3309, 3373); flip one bit well inside it.
        byte[] ed25519Flipped = signature.clone();
        ed25519Flipped[3309 + 32] ^= 0x01;
        assertFalse(Rfc10073MlDsaEd25519Construction.verifyWithContext(publicKey, message, ed25519Flipped, context),
                "flipping one bit of ONLY the Ed25519 component must reject (AND, not OR)");
    }
}
