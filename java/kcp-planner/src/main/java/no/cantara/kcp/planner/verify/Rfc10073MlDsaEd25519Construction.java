package no.cantara.kcp.planner.verify;

import java.io.ByteArrayOutputStream;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.Arrays;
import java.util.Base64;
import java.util.HexFormat;

import org.bouncycastle.crypto.params.MLDSAParameters;
import org.bouncycastle.crypto.params.MLDSAPublicKeyParameters;
import org.bouncycastle.crypto.params.ParametersWithContext;
import org.bouncycastle.crypto.signers.MLDSASigner;

/**
 * Construction {@code rfc10073-mldsa-ed25519} (RFC-0033 §4, this is Port 4b —
 * pqc-design/design-v1.md §1.7 "Java specifics", §3.2 "Q6"): Composite ML-DSA
 * as specified in RFC 10073 §3.3, traditional component Ed25519, pre-hash
 * SHA-512, over the KCP application context {@code KCP-MANIFEST-SIG-V1}.
 *
 * <p><b>Isolation (Q6, design-v1.md §3.2):</b> EVERY Bouncy Castle class
 * reference in this module lives in this one class. {@link SignatureRegistry},
 * {@link ManifestVerifier} and every other class in this package reference
 * only JDK types ({@code byte[]}, {@link java.security.PublicKey}) at the
 * bytecode level — never a Bouncy Castle type in a field type or method
 * descriptor, and critically, never a lambda/method reference pointing INTO
 * this class from a static field initializer (see {@code SignatureRegistry}'s
 * own class doc for why that distinction is load-bearing) — so they load and
 * the EdDSA-only path runs correctly even when {@code bcprov-jdk18on} is
 * absent from the classpath (the jar is an {@code <optional>true</optional>}
 * Maven dependency of {@code kcp-planner}; see that module's {@code pom.xml}).
 *
 * <p>With Bouncy Castle absent, the FIRST reference from outside this class —
 * from anywhere — to any method here fails class linking and throws {@link
 * NoClassDefFoundError} (an {@link Error}, not an {@link Exception}) AT THAT
 * CALL SITE, before any bytecode in this class ever runs; the {@code catch
 * (Throwable ...)} blocks inside {@link #verify}/{@link #verifyWithContext}
 * guard against OTHER runtime failures once this class is linked (malformed
 * input, an unexpected primitive-level exception) — they cannot and do not
 * need to catch the linking failure itself, because a method body that never
 * starts executing has no try block active yet. The one call site that
 * matters — {@code SignatureRegistry.verifyCandidate} /
 * {@code isConstructionImplemented}, the ONLY place in this module that ever
 * references this class — wraps that exact call in {@code catch (Throwable
 * ...)}, which is where the linking failure is actually caught and turned
 * into {@code false} ("not implemented" / "does not verify"), never an
 * unhandled crash. {@code BouncyCastleAbsentConstructionTest} proves this for
 * real, through that one call site, with {@code bcprov-jdk18on} excluded from
 * the test classpath.</p>
 *
 * <p>Mirrors knowledge-context-protocol's own shipped Java reference
 * ({@code bridge/java/src/main/java/no/cantara/kcp/mcp/KcpSignatureRegistry.java},
 * {@code verifyRfc10073MldsaEd25519}) — the authoritative implementation of
 * this construction (RFC-0033 §12.3): Bouncy Castle's <em>lightweight</em>
 * {@code org.bouncycastle.crypto.*} API only ({@link MLDSASigner} +
 * {@link ParametersWithContext}), never a {@code java.security.Security}
 * provider registration. Two explicit, auditable verify calls joined by a
 * boolean AND — never one opaque {@code verifyComposite()} — so a failure is
 * attributable to the component that failed (RFC-0033 §4.2: "which component
 * failed MUST NOT otherwise change the tier or the render output"). Bouncy
 * Castle's OWN composite {@code Signature}/{@code KeyFactory} SPI (also in
 * this dependency) is deliberately NOT called here — it is used only as a
 * test-only differential oracle
 * ({@code BouncyCastleCompositeOracleConformanceTest}), per RFC-0033 §4.2's
 * last bullet and §12.3.</p>
 */
final class Rfc10073MlDsaEd25519Construction {

    private Rfc10073MlDsaEd25519Construction() {
    }

    // --- RFC-0033 §3.1/§4.1 fixed constants for this row -----------------------

    private static final byte[] SPKI_PREFIX =
            HexFormat.of().parseHex("308207d1300a06082b06010505070630038207c100");
    private static final int PUBLIC_KEY_LEN = 2005;
    private static final int SIGNATURE_LEN = 3373;
    private static final int MLDSA_PUBLIC_KEY_LEN = 1952;
    private static final int MLDSA_SIGNATURE_LEN = 3309;

    /** RFC 10073 §2.2 "CompositeAlgorithmSignatures2025" — fixed by RFC 10073, not by KCP. */
    private static final byte[] RFC10073_PREFIX =
            "CompositeAlgorithmSignatures2025".getBytes(StandardCharsets.US_ASCII);

    /** RFC-0033 §4.1 {@code Label} — the FIPS 204 {@code ctx} argument passed to
     *  {@code ML-DSA.Verify} (§4.2 "Call 1"). This is NOT the KCP application
     *  context (§4.3's table: two different context values). */
    private static final byte[] LABEL =
            "COMPSIG-MLDSA65-Ed25519-SHA512".getBytes(StandardCharsets.US_ASCII);

    /** RFC-0033 §4.1 {@code ctx} — the KCP application context, folded into
     *  {@code M'}. The only context production dispatch ({@link #verify}) ever
     *  uses; {@link #verifyWithContext} exposes it as a parameter solely so
     *  tests can exercise the vendored vectors, which vary it on purpose. */
    private static final byte[] KCP_APPLICATION_CONTEXT =
            "KCP-MANIFEST-SIG-V1".getBytes(StandardCharsets.US_ASCII);

    /** The 12-byte SPKI (X.509 SubjectPublicKeyInfo) prefix for a raw 32-byte
     *  Ed25519 key — the same registry row's {@code spki_prefix_hex}, repeated
     *  here (not imported from {@link SignatureRegistry}) so this class's own
     *  bytecode never references anything beyond the JDK plus Bouncy Castle's
     *  lightweight package (Q6 isolation). */
    private static final byte[] ED25519_SPKI_PREFIX =
            HexFormat.of().parseHex("302a300506032b6570032100");

    // --- production entry point -------------------------------------------------

    /**
     * {@code SignatureRegistry.verifyCandidate}'s explicit-name dispatch for
     * this construction calls this method directly: always under the
     * registry row's own fixed {@link #KCP_APPLICATION_CONTEXT}. This is the
     * ONLY method reachable from a production verification path — never
     * {@link #verifyWithContext} with another context.
     *
     * @param publicKeyDer the full, already length/prefix-checked SubjectPublicKeyInfo bytes (2005 bytes)
     * @param signature    the full, already length-checked composite signature bytes (3373 bytes)
     * @param message      the exact manifest bytes {@code M} (RFC-0032 §3.4)
     */
    static boolean verify(byte[] publicKeyDer, byte[] signature, byte[] message) {
        return verifyWithContext(publicKeyDer, message, signature, KCP_APPLICATION_CONTEXT);
    }

    /**
     * The construction (RFC-0033 §4.2) with the application context as an
     * explicit parameter, so
     * {@code vectors/signature/ml-dsa-65-ed25519.json} — which varies
     * {@code context_b64} per vector on purpose, to exercise RFC 10073's own
     * published vectors and the cross-context rejections — can be run
     * directly against it, exactly as RFC-0033 §4.2 says a test must be able
     * to ("the checks are repeated in the construction because it is a
     * function that tests call directly"). Production code never varies it
     * (see {@link #verify}).
     */
    static boolean verifyWithContext(byte[] publicKeyDer, byte[] message, byte[] signature, byte[] applicationContext) {
        try {
            // RFC-0032 §5.1 already checks this before SignatureRegistry.verifyCandidate
            // ever reaches this construction; repeated here because this method is
            // also called directly by tests, bypassing that caller.
            if (publicKeyDer == null || signature == null || message == null || applicationContext == null
                    || !startsWith(publicKeyDer, SPKI_PREFIX)
                    || publicKeyDer.length != PUBLIC_KEY_LEN
                    || signature.length != SIGNATURE_LEN) {
                return false;
            }

            byte[] raw = Arrays.copyOfRange(publicKeyDer, SPKI_PREFIX.length, publicKeyDer.length);
            byte[] mldsaPublicKey = Arrays.copyOfRange(raw, 0, MLDSA_PUBLIC_KEY_LEN);
            byte[] ed25519PublicKey = Arrays.copyOfRange(raw, MLDSA_PUBLIC_KEY_LEN, raw.length);
            byte[] mldsaSignature = Arrays.copyOfRange(signature, 0, MLDSA_SIGNATURE_LEN);
            byte[] ed25519Signature = Arrays.copyOfRange(signature, MLDSA_SIGNATURE_LEN, signature.length);

            // RFC-0033 §4.1: M' = Prefix || Label || byte(len(ctx)) || ctx || SHA-512(M).
            MessageDigest sha512 = MessageDigest.getInstance("SHA-512");
            byte[] messageHash = sha512.digest(message);
            ByteArrayOutputStream mPrimeBuilder = new ByteArrayOutputStream();
            mPrimeBuilder.write(RFC10073_PREFIX);
            mPrimeBuilder.write(LABEL);
            // applicationContext.length fits one unsigned byte: RFC 10073's context is
            // capped at 255 bytes, and the KCP application context is 19.
            mPrimeBuilder.write(applicationContext.length);
            mPrimeBuilder.write(applicationContext);
            mPrimeBuilder.write(messageHash);
            byte[] messageRepresentative = mPrimeBuilder.toByteArray();

            // Call 1 (RFC-0033 §4.2): FIPS 204 ML-DSA.Verify, pure mode, over M', with
            // the FIPS 204 context argument set to the Label — never to the
            // application context (§4.3).
            boolean mldsaOk = verifyMldsa65Component(mldsaPublicKey, messageRepresentative, mldsaSignature);
            // Call 2 (RFC-0033 §4.2): RFC 8032 Ed25519 verification, pure mode, no
            // context, over the SAME M'.
            boolean ed25519Ok = verifyEd25519Component(ed25519PublicKey, messageRepresentative, ed25519Signature);

            // RFC-0033 §4.2: "A verifier MUST NOT accept when only one of them succeeds."
            return mldsaOk && ed25519Ok;
        } catch (Throwable t) {
            // RFC-0032 §5.2: every error, including a missing Bouncy Castle class
            // (NoClassDefFoundError, an Error, not an Exception — Q6/§3.2) is a
            // failed verification here, never an unhandled error.
            return false;
        }
    }

    /** RFC-0033 §4.2 Call 1: Bouncy Castle lightweight API, {@code ML-DSA-65},
     *  FIPS 204 pure mode, context = the Label (§4.1/§4.3; §12.3's chosen
     *  library/API — never a {@code java.security.Security} provider). */
    private static boolean verifyMldsa65Component(byte[] mldsaPublicKey, byte[] messageRepresentative, byte[] mldsaSignature) {
        try {
            MLDSASigner signer = new MLDSASigner();
            MLDSAPublicKeyParameters publicKeyParameters =
                    new MLDSAPublicKeyParameters(MLDSAParameters.ml_dsa_65, mldsaPublicKey);
            signer.init(false, new ParametersWithContext(publicKeyParameters, LABEL));
            signer.update(messageRepresentative, 0, messageRepresentative.length);
            return signer.verifySignature(mldsaSignature);
        } catch (Throwable t) {
            // Includes NoClassDefFoundError when Bouncy Castle is absent (Q6) —
            // never an unhandled error, never a reason to skip the other
            // component's own call.
            return false;
        }
    }

    /** RFC-0033 §4.2 Call 2: RFC 8032 Ed25519 verification, pure mode, no
     *  context, over the composite's 32-byte raw component key (wrapped in
     *  the same SPKI prefix the {@code EdDSA} row uses — the same RFC 8032 key
     *  encoding). Pure JDK; present even with Bouncy Castle absent, but still
     *  guarded the same way for uniformity and defense in depth.
     *
     *  <p>The same JDK primitive as the {@code EdDSA} row, with the same
     *  strict RFC 8032 §5.1.3 point decoding: a component key with {@code y >=
     *  p}, or {@code x = 0} with the sign bit set, makes {@code initVerify}
     *  throw, which is a failed component here. On a current Node (>=
     *  24.19.0) the reference now rejects those same encodings too, for an
     *  unrelated reason, and ALSO rejects the eight other, canonical
     *  small-order encodings that this JDK call still accepts, since the JDK
     *  implements no small-order-point check — two deliberate, documented
     *  differences, now running in opposite directions (see {@code
     *  ManifestVerifier}'s class doc), identical to the ones in plain EdDSA
     *  verification.</p> */
    private static boolean verifyEd25519Component(byte[] ed25519PublicKey, byte[] messageRepresentative, byte[] ed25519Signature) {
        try {
            byte[] spki = concat(ED25519_SPKI_PREFIX, ed25519PublicKey);
            PublicKey key = KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(spki));
            Signature verifier = Signature.getInstance("Ed25519");
            verifier.initVerify(key);
            verifier.update(messageRepresentative);
            return verifier.verify(ed25519Signature);
        } catch (Throwable t) {
            return false;
        }
    }

    // --- capability self-test (RFC-0033 §4.5) -----------------------------------

    /**
     * {@code SignatureRegistry.CONSTRUCTION_SELF_TESTS}'s entry for this
     * construction — the three-step known-answer self-test RFC-0033 §4.5
     * requires, run once and memoised by the caller:
     *
     * <ol>
     *   <li>the positive vector {@code kcp-valid} verifies;</li>
     *   <li>the same key/message with the ML-DSA component signed under an
     *       EMPTY primitive context ({@code mldsa-primitive-context-empty})
     *       does NOT verify — catches a runtime that imports the key fine and
     *       silently ignores the primitive's own {@code context} option;</li>
     *   <li>the positive vector with the Ed25519 component altered
     *       ({@code kcp-ed25519-half-flipped}) does NOT verify — this is what
     *       tells the construction's AND from an OR (RFC-0033 §4.4's first two
     *       rows).</li>
     * </ol>
     *
     * <p>Any other outcome, including a thrown error or a missing backend
     * (caught inside {@link #verify}/{@link #verifyWithContext} as
     * {@code false}, never propagated here), means the row is reported as not
     * implemented in this runtime — never as implemented-but-broken.</p>
     */
    static boolean selfTest() {
        try {
            boolean validVerifies =
                    verifyWithContext(SELF_TEST_PUBLIC_KEY, SELF_TEST_MESSAGE, SELF_TEST_VALID_SIGNATURE, KCP_APPLICATION_CONTEXT);
            boolean emptyMldsaContextRejected = !verifyWithContext(
                    SELF_TEST_PUBLIC_KEY, SELF_TEST_MESSAGE, SELF_TEST_EMPTY_CONTEXT_SIGNATURE, KCP_APPLICATION_CONTEXT);
            boolean flippedEd25519Rejected = !verifyWithContext(
                    SELF_TEST_PUBLIC_KEY, SELF_TEST_MESSAGE, SELF_TEST_ED25519_FLIPPED_SIGNATURE, KCP_APPLICATION_CONTEXT);
            return validVerifies && emptyMldsaContextRejected && flippedEd25519Rejected;
        } catch (Throwable t) {
            return false;
        }
    }

    // Self-test known-answer constants: vectors 'kcp-valid',
    // 'mldsa-primitive-context-empty' and 'kcp-ed25519-half-flipped' of the
    // vendored vectors/signature/ml-dsa-65-ed25519.json, copied verbatim (the
    // same three vector names RFC-0033 §4.5 names and knowledge-context-
    // protocol's own Java reference, KcpSignatureRegistry, uses for its
    // self-test). Generated once, programmatically, by extracting those three
    // vectors' public_key/message_b64/signature fields from that vendored
    // file — never hand-transcribed — so there is no copy-paste risk between
    // this file and the vector corpus it is pinned to. All three vectors
    // share this public key and message; only the signature differs.

    private static final byte[] SELF_TEST_PUBLIC_KEY = Base64.getDecoder().decode(
            "MIIH0TAKBggrBgEFBQcGMAOCB8EAWEDrsBs5SJr9tonuD7y9hmAuvBe7W0NhMmk1z+UaTwme6JkUhQfY2+hlLhnycqAyo2zMwljXTvYu3IjJkwuX9FUMFQ" +
            "rQszREXEtVkP3y9M9/mm5Clm79xbukHvB3rOjpRXGazUD342FoLLRzzFSD4KJJwlX/fyU25HKy9CvppoQW93qDPPhcLzeu02EHRBiXRMbHE3KrvVkzNm4T" +
            "aDHXyBYT+bnl9O7XmJ+3o2oDJ0tt43+852lfJ3Uf9+ayvks9Mz3WbV4ctd+YnZWN3AoB3h04jwtTsGImcw4YZdyD9aQtGzpneU6H7YGmF36ZoXLlDadYxg" +
            "rPKQyO2Fd3KgfXQrKQUnGn0XfwomJ3CyWHKy593uV+3WlLcfrJyHTgokFZBOmwSyUqfkMT7jo91x0aFuYfQLFKJ5LNxz3Tj54ZwAIzYE7MotNZ2CD8BTNb" +
            "tEz/5maUlmTNbdmjeXEDB+9/p1NxmVlYZBpJm3L7sAmXWSqfK3pJgRFaK3WYHCZzs0kmzS9p7CvpArZEK1XbFkhIc6XQqjFurkdxejPB75FgVwD/aG/yBy" +
            "tddgI10Otn6LA8rQeQJYpgLuQT6aCgv3L80zD4p/0YHOG19CH4yuuuN8o5Rxw6nN33ZR3RU/bjTpdZ76r7lbFo6UW+OFIBdcjSooLGxvmplJyDxXv1rvjA" +
            "Fh0PFYzxwaUr5xayf74+DaQESNpxchjSdc7CEbOitCzHooskEhvk76KwfcflOhbZeozk5jFlQiifAgMe0ON9Rfp8abdKfxKiyN7d0oB9Kjro/ZDTdCFG4I" +
            "svBpYZuADvDSlcp/YuEEa86zmZK+dNAjlpsFqJ9XZ/aqadDxjejx5px/mDKrUnv9LiFCFtv47PWoX4QweLoNsWSGepva+cVM4Fohwkl3QFOaQd/anNPLh9" +
            "0Z0M9KwVxTiGciNK91H5wYaFg+u/Fe5rYvUIkJo1v9p2RsL/j8TJx+jpRohKiCVQD13JIJAUD0ARHZoWm8NCtBsTcHppG59o6J1FIsgnZ386MMlNAjSFQy" +
            "8gbSF4L+JwEyi62C++RkSakCTxGbTxcwFExeeQJh0LE7ORG80AikjwpeoRDeIWDyCaIFHUNc6ndVsnO2+BmADWhfn+vfR6ikLZq16v4TJrwLAXVo2/YJBK" +
            "2sD2uznNzA3c/VPfWwIVz55z1ygswv7WfSvmsWmiUOeyVTc7mSjR+mE+DXNMUkoLovnGi8ILR2MF18GUuP6FTKoxlcoxaEjcsHUZcPbsvSwRJJ6iVPl1NN" +
            "1hIt76dp9EGaCjldmrTE8eRXG8J06mO95tnADYFcNJA8Be8ERLpVAI55nP/o6eb280ozu/7xwozBHXJinwwZfXG+lrpIvLFH0M/LsmKchdgBofg1SuRPfS" +
            "r/aE8xNHK8kYnfNI+YmuJtfQxhoedE2TP0z/FqlHtjsSvK281UwYpwLe3+jZDp2X1KPOKsO8UGT76idLzHNbiOl7QYneEfVDeAMNDgwkTpLppnc1lDBKpy" +
            "qOHMz+EhA0vUFWe4DY5+dM92mhELhvE/im0yxUL46U4uM9OKMcm0KHG7hJAsYZy/lvyHwsOo7AjbeG2qUypTtxwBuC9eyE9ZQouGzw1TQZNC9RvYPfClaK" +
            "vGNIn3cYNQBnKP8IDovTnZUcIdTcflUprQQeEGpzYaFEfgVXNrGkXBRqgQfbOB/E6SVJ63bQqBWFbbkc7Ef4VTEariWJanBg8kIp04fTzEc64G4T8WvjsL" +
            "WpoA117dw4MWAX3iXmKxH1Fbf5GYgsr188qMmlhrZtbDh0mKPF/cWgqWsi4WIq7y3EGzfCvXPGWvZukkB4HHv9/JhBnt4fc5pgsDnrMrGxlf+LoNrjwD8I" +
            "N53LMr7Mg+IUp71VgWcKG283dqDfM3Jk7hkmu3aD+bQiNDf5KDkaxulGKnTNXRM5e+numHSvgnXBY+ce+c5I3qaYXAHY4YLkJ9dO6O6awglKjvS9oe5zyj" +
            "Op9zgPMXXDGWgZUDkNCLP1SGJmCN2ILBAtjMqCmE5T5Fk7egej5FR6LkcSCdp+PsxGt9K7mlv1k3+AKosa0Y3hhWjLIemf8YOBFZlD1SWz5sGJb4KI5LxI" +
            "Q3XOCIxnnnNglhSf/HG2jyqtVzo0U4pitjaFyyFG/iU0QDZxlGfTt0IAJrUKSXyt+7zWjzMlfL63YlfUoLKGvrrLEz92S2flNibLyPswVt1laOlxMXrZIw" +
            "R/4MVQi/spciU5Ang+U6+IAgBqagpSG1qGLi6n3RTT9VuauEFptwR3vwa0eL0G6OLU2FJBwGedOCKhq2XOEE8+CTb9y4t0KUjpV+deLcB4LRs+IbqvB/Mu" +
            "wZLv7/GJYz16HlSt2bFT87fwpHYX4L8UcpuuvMwZNDYPy4ODQtAg+y5HZlTAIZlSP48/tyH0SY5eMlpkHYYMSsrAAtYtRbkew4zclTtEMpMokkmeTHyc68" +
            "AxjNh0X7akAHP+xfL29taKK9NWVCKR7VOwir+oZOfknv2N6w5y6tBgY6bFAwJnvDBmCnj3FrPZ95Oi4T3hbEyxWCfgp+i6x5h31B/X9k1E4uTIKoOQgoVj" +
            "J6CwnVdVvZafYf4PqAKfwgQLgt06wG/zQxgn2SN+z6TncRkkjmJkY+EQKxJcDko0ONOoj+bVVGMirg==");

    private static final byte[] SELF_TEST_MESSAGE = Base64.getDecoder().decode(
            "a2NwX3ZlcnNpb246ICIwLjYiCnByb2plY3Q6IGNvbmZvcm1hbmNlLXNlcnZpbmctY2xlYW4tc2lnbmVkCnZlcnNpb246IDEuMC4wCnVwZGF0ZWQ6ICIyMD" +
            "I2LTEyLTAzIgpsYW5ndWFnZTogZW4KbGljZW5zZTogIkFwYWNoZS0yLjAiCmluZGV4aW5nOiBvcGVuCgp1bml0czoKICAtIGlkOiBoYXNoZWQtZG9jCiAg" +
            "ICBwYXRoOiBkb2MubWQKICAgIGludGVudDogIkEga25vd2xlZGdlIHVuaXQgd2l0aCBhIGNvcnJlY3QgY29udGVudF9oYXNoLCB1bmRlciBhIHZhbGlkbH" +
            "kgc2lnbmVkIG1hbmlmZXN0LiIKICAgIHNjb3BlOiBnbG9iYWwKICAgIGF1ZGllbmNlOiBbaHVtYW4sIGFnZW50XQogICAgdHJpZ2dlcnM6IFtoYXNoZWRd" +
            "CiAgICBraW5kOiBrbm93bGVkZ2UKICAgIGNvbnRlbnRfaGFzaDoKICAgICAgYWxnb3JpdGhtOiBzaGEyNTYKICAgICAgdmFsdWU6ICIzYjZlMDM0ZTk3Zj" +
            "c2NjA2NDY3ZWVkMDRjMzg0MTZhNDEzNjk2MjA3M2YxODk3OWZhZWVlZjk4MTE4ZTBiZGRhIgo=");

    private static final byte[] SELF_TEST_VALID_SIGNATURE = Base64.getDecoder().decode(
            "2fnxURpOYKUecpqmfpKY9HvRr4eLwxWUwTJO03GYVMmy+9z5UjWLvIzZKO+WV6QiUjsYW13V4aeBluN3wgNA81xCYy8S5BPmgHm27JwgR9pK/ZgC0k/xJL" +
            "OmSkHPe84ItuF7EjWjZ4ScdRLPj8FCqIGr4XSAugGYiRELCyPgNB1gqgMi8cYs2Yp6iJ/tqPEvaVQulYLqSBHeZmpX/EG5mAHjvg5MoJEet6PjKIYaeRbb" +
            "c1O+nvxcIwKzOeIeyziiT5F2lsqm40aICT6ELQnC0m7tWFNHxGbnd5Eul78bmRhXuzrOKTnehBDFxoyZlJ2Xxc37KjbuvdYqWq9DEEJ3QTyUmA7pSgdnN8" +
            "O2UCdliBKpLghu+lcnHNqhWOGhplRGV/ec7hGJW0sdREdL2OCd2FqMehnGqKBfOltzBvNbYOMc/aerG2f69NcePNdByLF8FgzoJoHdyevZ8CmyDgj7s2OD" +
            "8cNE+bDgZNN3gN9qZymEUC6COOSJLDytoGV343A5MnKyYIm4xBgDjvk16ijVmlaFJesE/XHJprL1megONJMNEhxVQLWqGpznIlBMqzA7wYWt6SeXMv7SZc" +
            "93mZqvMdRFHYdzzo0pj15UfLwXGhDvCT1owJ7EBCUmiPU1jWx03NSUeJbPaUt60D0aUVGlcPgfBW92h/DqnozUQ7/jZ3zKIAk4xCAN5RFbaTl6s8V1BvqC" +
            "0fSf1u1GV+Au2rAYK7EAiCFD7voVYpys3eprH2lJGuMPi1AjolFMp9ZfU9mszMqY6AATLPEPOm54OS9II523IlYG9Zq67OuynaYBLg9mVkm3QU/Mq1jgmj" +
            "oU+E1nNB6Mu/Z/PMTXseGG6LDlmmASqPzvuWhIqgs1CSWYL8/+psa5cO0sEvZMfcxXeA/hI6nI+0fdgdXaChGLXKKTM0xLJzCui2ahrNVF9LN/whDglPRh" +
            "Q7jkHV0CPTUwXHN34h+LLRAqt8NvBxlLpJKE8rQBxP6KcpsXdlCFZDqrTg/KQ3cIL6U5PK7zldb9KBAuh9F0Vi7I/T5khXT1uU/9dQLHGcK3zrU0Fxinkf" +
            "Tq1bVuIdKFn8YFy8iQEwC1KKaUFGEXsWaByclfqGkFd7UyvoBEfweWbWWKHMoEZtF57l2UU9mGkeH9FClLeslMStFZYxfOldx0lgh+GRGg23bVc9f6lwPY" +
            "UQkJAHgX8e9Uh0URDwSYdi7MWPmtO22OmpVWLpzQUVhoRc3yOR4ayuoxlL6XTRuoy1dkQLTGyKOILoSTntuzUCzjxw6XcehUu02Hoo1GEfp0B6z5UFtiem" +
            "jQGGrMTjQYnPqKtttIGCA1TAjZ8+ovmoXrOuK/KN5mf5csYx9HBt6ku57bmMcQuYY/WJ1MS6IrlQpYaHQp9QBXjE0ejc20fNbIcFfZ4YnjGRVjAsjZT5fl" +
            "wkdoRFo3xuNRAAdQwQfGNiGGnebRToavAz241b+CjSwSuGTWZVR0wP+WZIHRetc2OyKN3ImsTWfjSYansonYaKKaD3KcAgK14D71JVQlKC42xPELsF8iST" +
            "JKatUfA+NOCExzeuQHxYj159N4+JqwIw0tiy7AaDZs8CzBWbYIQTBo28IaKCmTD5K3k7dyzBy40xvbEDvXFHqC1Z4pjTjOEc4nO5+byzF/9ubtQ2CLfjzW" +
            "Rl25I5Fugcp1KbXdemKHrX01qOEWQaHbeoqJRAgkivo0vj7Gyzpj+amxBz7Acf35v08+TUtZatPmmsm2yEq3rBmkJfw08ApGMY3BFoEzxKByBWj3ilhOQG" +
            "hiDc7UfKcEeal4/QpKHLv3lEurOkCGGJPJ0bJ4zkgUe5jr3rKTUZZzhCPmlclAplChvm2GzJRXWkrKrm17i+n0+vyZpcYMrteKPD6PXVwG+Kzlk0rhkmTF" +
            "ObVg0lM20FyqcwamvazG0f003iZap0CI5dZ7s2fxP3Ly++UiDACiLAY+9D5i/YXpQgayn3GRIywjDbypTacQ/NDnz46RlQL9PAO13UyzljWCZ3V1eINjYO" +
            "EHNUdUXQWRtl3iXLtH9rKbVQF/7brb98TQir22EQPq2p+lv3EfiUEqKj2c6QDQCCLNMNcYfuSt2aaRLURRa5Aa9aDvHvCr6TxKIiWs8Rozq/xuRrPinBqA" +
            "6uZYTsE2poLR9sfkR213eC/UrJviy7hSDmnjsbEea8RHVjCqjeuUy/qcIGeRQIDu++EbKvJNS54CR/0pCXi73F7sIQmn0bOL5U/I6JDd/KuW7Npgf59wBT" +
            "jOdM+af5EZNTKtRFDoTvEYddEowgAWOuCRXfmmXvBvTRxcwg3aAg0LqsvqC7jZ/mi+j7/FizPk6bdKfHl/o1Bry9sYTsVZbCvAbOipJHrWmT4a4+VGzNeQ" +
            "O3ZATohxcMr0p8NKeGayCYgn6UcMxTMytNmLS/ohhC5FtpjMV9GX0nS03jvvHKzSJ3VJoJzA6TIinON/3yWt1DFw1SAwx+m3g0A1tdtzfHOcL8pbEnQYJQ" +
            "0InTz5eRgGRRnWvz6JRvnfPaTxMyKjiNVr8OoTAGkXY2NJBxj1qMK/T2Afn+KkSpNihcNkijskYCRVQXHu+LgHNiTowbcn1t/4wP1GqAdj2M+jbpZi3rrA" +
            "9QtqI4E5+deNiko/Qybmwz8Lcuf4EPqrQ9Qa4jytRfi2mMNcbP2ZNnRRc9DgIFRpBsvMm98QOUQJas9Ux8UkwttR7x0ZEvZyzchIVUML2QQXLAV/N8dwvA" +
            "BWqd45utr/cmIdJKzZw2X/TAqUrucBx6gTUNurwlb3q0wAijYTw3GFwuWCmVztR5OUtPG3WVqAvjba90xmwYRxThu9ud8aE7c6eWG6AJDnuyEKTkac478c" +
            "2TTSWABfGAhRyfNwhnudjKG+TOmcMHFvxsjI6MRYUQ5zuqwCMjJVm2ICgaDwcRqOf2RsWd48DM7pQ9sri8GJS3Zw9jm8MErnWHis9mg54pPBmEbxUJTr/i" +
            "Gg+NpwXZEHpB4cJAOIYx6SGfno/G1NZfAFaW9K6kjfVl1EStVsF6rE0LlYBNuQQArLjS9ZXHEconf/IgKnDP9rtGrwXVbUa3lCokBXy3/Xtkmc0yl3Mlme" +
            "XR+Kh7zm5Z8D5Mj8hxzeR6PV6fBl5eTIqq4axd0XP8aUff0IteesW6ir/xoHqZS9tOyqNqrhdIJeMWUvebUInRGfoPCdo+01YkcOnh3O3rutk0Vb5ZWRd6" +
            "NFVD91dMhrExCtkjUYq76xz6SlvOMIDB4aUwt+45FDYL6JuEmvwEpez78mrScV9v52elOV0EGL3FFbiAmmxRbdvS4CpxK/quKCjzLi4JAWvHL7Icc+i8Ew" +
            "5Eaddv2CPzVlY+gjGAHsXmAGpof4iEvxh8/63j7XWOdFbH2CpU2JzSQcIZ5nhG8GZPAl5JL26YJ7sBbkimAlgNd5QY3oOsC+icFxIokGXxXK2wg9Eq208T" +
            "ZcKw4qbzCCEqdxpWk80hp8DMHe5+no+mvnA8Q3e/Lh+KrTMbAXhXZKaTdYWmiYbcz4uPosHp5i8+KE2iPi5sEZlk53w/Ei7Tdr3GiloRu+gMTsKj8jH9Tg" +
            "avDBVVFXWYV+O8YN9e9K6W8sXCh73+yf6KkLIYB6i+juVokBm2UAmcX9BloN9DT7aHCpqLmmvcLhSswiVKZ1Su1a4e6Bd0P70Nsu2BBZsPCKMXLxgBCui1" +
            "9UW+j/O90HNQr266lggg3kHRnZZzmeTTYcSN4V+QMKwwpoDFlYS7iSfmrjWsQIzTZv2OrEfJNBS/x5HOjU0zYwvocIFrz+O4tpD5UUVk0KGNnktIKMcxWb" +
            "RPykBhV+2bHDWPhO75nCf4vFQDnrZS2AACdn2YPk/xtwHAzYDnBYw8kwL84K9tnn1NtSQd1fM8D8Kr7ampaYCbZL8uv6PIVrSgfWaMtm504uiJ79IUMrD4" +
            "sbFCuKmi4q57bWpWC69rZnFuyUNHdr9LjYAaztI/qLm7Hf4su2vTVGeWS5VvQc1O1Rq2SLvOxHLqfXdf4aug/+RyuSNRWJ5ZC8zwmQCix6NmSwOpLtJdhJ" +
            "cdifsdq35sdUnaA0sooeEc65KwpB6Ra0SnQO2KnjcF3++AXn4KBgE8oZSciCjrgC5jtJserRJoAd/d/OoThMLkn/8URQUGEgML7v2CkWcbggebCy0v3Eh3" +
            "+KU36xPgD4kUS/z/1dfGGoKCXuDj2EG0u/VKOhQHy8b5v91Yh4ZaZAa9IMAr1fPXd61U7lIVivTy4HYrrYaZAcAk/0rBD0BpF++FQqTT4rQDAQ9LY/1uw3" +
            "KX0ERPTpb0koGiRjU6xEhomPHhfih6Ez4gu+F5IdHoLOZDPRKTUU5HlsG8SC0PAQe0gj2qmlpVDqGYg4wspBUFVxgq71+QcLs77j+AdHbY4lLS5HY2hql6" +
            "LBw8bN3yJQW3+Ij67I5untCDs8R4eNoMQAAAAACA4SICszxbFJJ59oioPBcx3oRNqNF6RSLm/Bf4Q2fWgyZALW2K3ycvUIlEzWA4wIezBJ574k6EQN33on" +
            "D/RnQJWo2fftDA==");

    private static final byte[] SELF_TEST_EMPTY_CONTEXT_SIGNATURE = Base64.getDecoder().decode(
            "r/M8OAAUWJtDx8ESWaBhs2FiLA7qvfW2yxzirmDzcyZUTmwxl37VtbmH0en047GVkNBlyCYM4QMpfbjBVAgaN/xzrhNdhnc+uEzmsCMlbE2h6yQkwWmolN" +
            "Os2MKz/Fo5d0/k6KFKikmTBM/R9UC91CBfTKyOEgMksa/Usi1sRXJl+oa1NmKC7ZDBguTH6RhhSwAptF0PB3O3SmaPZcqTV9jIMJJCmUtRQc+j5I9tbNk5" +
            "DbNr4DJJ0BAN5CmUk/W5223AqhbGj3Ey3gtFs4zJDZZOPZZsZCaBLwTJ5+EpRYO9RoLf4IqNCLq82Y9jJLqTI54Pm6cSdDjuQ29Hkf5yo55WJGEEqWMk4q" +
            "qu8dQD4mk/aBuLBRl17On/pw3MlaT5tlpYDOCt3yrgp0gvc6XOb5Py3w/GH/AyZifsapifzx/tPl/4frv9dn0jjPbLYEdi2P0ca35vFE4sxt5oOzld/+gT" +
            "szWP49cFyf7lE8GYOMRsrjRXifRnytjqIMhKU4BsRq2Bn6BcQpB8/KZgbR5rQF9h9kSHTqVdV+kcQW6Dt9bT56e/GPOpIqFiWih9UKGzXHOtDTAPcs3vwc" +
            "yFTEM3J5qMeMT8yBIxzPBfF3SC7TTJ2s0dXE5RUJBtYfvrnlDkiUbMVfCqliBG2lTRRCxtPO5Tdh4h8TpaxXtVUbD8UJW8wHRFdJjS5O8qrmE1Z8JyZivI" +
            "K2bm10p6TIzmjd/LMcYazHXX43vA+bH0DBUFc9G559px9wwa1l0SthU8H8zcR5y7ayWelQev6OsDEkEapzkR9PrBxTIZ1FF5nmXpcascUJK/L5HZXEFdUX" +
            "pSPAoa+4389glon9q3oD8o9FvO5IWXlD4J2+2ufQ1xBZ7O94aTwv1q3N2qDfSDg/BHHPqD1mU6ObAVs8ahCMLYVXcI5EfpZcsdRjR89r9gBopkGzpfF9Ky" +
            "BzDPDoJ77pSH3nZ+ZNbhip3WUNml+Bh/H/5B+tL8azyqZIOTgWWS5/H486aJ0h4GGkeEzhl2xsEUU1I+each4VuUxhhoAwRTYRte7UX7JSWf5hCzSGUQVK" +
            "9Rx1bxXJRRLTmagfs3HHwvy3l1eEHO8L2NxfA/wRP6Zfddte2mlXokVnof7PLy0alMewM2ZWHjekKZuiyqNQRjibJSkIf/eqemc4Sa4DcnbzhZyRkjTPjf" +
            "euhkVUG9wPqkvWX/pf+4s6/+3AVQizHV3gb+fufVgfltblv6yPgy+aQjENvCNNuI8jlWZRkk+uDmMtLVcgkxA1wB8RqVZolbMwLL8VJNjJfTlr+SpdpZaK" +
            "GTh0Tf/80Bemdp6D6+cyPnNeY7U0bTitGow/NsW4RZVy1hyh5Poom6dOU5eoHsV0Qyir9r7MD38MvcisW5fprzrtFsGDSftr9jammMdh3Mg15TIYbdtEX4" +
            "9UuBuinhduPUlPwD6Sst42Hv+y6lhdrdypYIKawgYarI38aJluf/2eZiZ4kwyC31kci8Yy5b9alF6yJ8/4AREjjVcGVH39gW+U6auI6TzFBLUB0jzh30Ty" +
            "Y/qwLSMByltoE8CHBl13vLwMMZaVmJTE+1z/9MSTzgLK5OM2tunGwpDuRaprOaOkil3gZVWH1ZooB5afrk2GpxeDCMRXt6CsvZyEOMOP/UsDy/OR2dfENl" +
            "2aPIl5s5dplcluItmLqDbHRVIgCRD6j4qiO3/7o8o4tWqwphEqI/TTCtELzihBLZq/NfSR6HL8FjO+tvk4DXwD7WGfzyPl9EtI6eeHrpNM5Jl8n+cm61bt" +
            "MjtngWGIVqDFkOEcRsI8D7NzjE9TWjhSaqTHvLocCkGRf+IT523l6awWQsuxCgla9uYHJxuar4h+UH94DoZNup9cxQbngvQENetc2QXd2rSmbtzBkkFx7h" +
            "oqIs1vCLY38Wl/IQSbuvrEk9UFt0NXSnktkUWmHYo2ilHas4ccT6jYIs8D9RlMEYbfzJkgZ6++7Sp+7aF721prIeVCwWiUukuoWETG6l6yL8Fin/cJB1YV" +
            "Am1ioR8Z0qBTSCSZgp+yxN2hhJkzABJSK/iAf4gt3YRTduikeYGBsHpb9zRsGAHo/XzRpZIjn3a6xO+rrDwpAOzoUrsPcJMo9v21KMDr8gYvmlFt9wMLLO" +
            "QkbxRoZ3sLf1BuUCwOyskS0TNU56sb14CvzOv8A3EM5Q3ZtBTZcvLBoeWcoepOUFAx+PzVv+KDsZjlYrBIkgr62WGRYHEVJ5HnuJLBEns7HfqfDtdC5ktK" +
            "kByXmjQvOx0t0eG+Ud0y0x/o8kbBouVTgG2/Y6BA1Yajojq/nCxxHnXNx2jde6EsaGyukefeNdV5w8cVm/ENTUNCQj0ggwpYDHmTjaGSvpT1TPl2n+tpw/" +
            "jufdBTr6tRvAG1m+d3gn9oWixUmsSnNeu1uVQuf/k7Xl/G16jM+FW4bC1Yg1eFO6JXlBBQr9Gi/jOLBSVOsTnJ2Zi/s+s9yi8/vzUaSNBioBIr0Q1eMNJa" +
            "g+I30iQYJl8bJptwXlEnmOOB5/7ebshzgIUYsZNod1uNZXtkM3Fuvc3bI+2m9r83hUowLC0rY8oNwcZm4mglXeoC28VBgUHscYebn8JxDbOMNbK97iEqHD" +
            "peQ2pSv1QJCKZIw7OTxZM/6KRh7zgq/+c4Cze8+1Iqsigt2c1gvpCP9KntSMoDbMyBhCA4qw3dYns+NwGow8Cri0y7HPnKSFNUBycBJKO6rNMBvyWRrNar" +
            "1bqnRfxUyPz5hkZ8TsZG/kpIikN3T2BbKI9fXwfxy5oF+rkDyk/+S1AKJ0dfmoqgweGFMOQccUgNEpLRo5HWwzjS8ajSuOOaaxPOyQZKRoXpyB6iJNhCYH" +
            "2ZC9IteRcnBn85w8Jqp1q/bSk8w48jFF8y+/ni1SW1jVKNEP2anL9sKUBqFP7amiPntcyyeD9GXJlTZbgZ28gmbl/pT0jdzUmQolDBfB/vqYhLJg/CW0+x" +
            "OE/TGwx7SYLraCR7caBNcdu1JY/gXXuW94JJ/jbjt0zF9vJVcf+xZQ9Gtr1IYwulcdxGspDgT6io65bZXs9wpB/Nr9GSLPBf4sicb2HXmF2lQagnRwKb67" +
            "9j7d171UUEWtD0HkECCjjQv3lTIiCjWHaCMcLowx0vtCkkbUtrFo7rALY0ESu7wj+6d4ZIt8uWeECBuLyl2SvrxnDkOS1J12RYokpRAIuOCoSvC+VvrE8R" +
            "ZBVIijMNRTSJ99UryEWGxbUChQYvAfrG+Rf8fufxcIIIHz2/KWQbfQz3j6Y+QbG9+65nZMED0XED3w+ZexCEePXNwof6FgzkwzkcvLXjobL/ATp5TzOM9v" +
            "eM4+0jwMk6n0ooeWjcEQzHnuO8wX0ksA6dJuo/DNysUoQ6WKbld99SEtm/nippLHlCFeS4HJEMjlJ5XKd8cmGapEDGk7//c58CmOAado2DMRLTzngc3CO1" +
            "2pGOPyrlDZ9EIIocDEF3Jmz1SpznoSmyyzfRpUs0mp315WaWXTf0werg94+Qm7U1srcLdv07mvwFQ+oBfqTkyIW3JbuQY23gyx3g5pPBQMduhVvpbaa9nv" +
            "U8Qa2m2/HCMWljtnztp/9Q95+5DL7cUtxPK7oZIqdBG6L3GzKrAZjnGw9Q0sdpNWgk2wYhcdX78nKxoOWABDOPB9c0uqoqW45C8l5JisWz/trsl+YTY+Zb" +
            "kgbwzDX2zYbUl9DoiD2E+X9vgNjRxdv2pD05PIrUKv1bGnKNdpaGC6PYfP5bD+RD5bSuh+TioDYnjY/WRZXUTkE71wJgcdnnqpLdsz4Xt2tjlkJZs4Mm42" +
            "rhSUa+Xduiwr4BG0ijeYgTT6Lp7cM8go8pRcDuGIgFk2vLsyUuWm/c2cpNO0KaIPWOIQr0csEr6eV1vNS/55BjFy5uU7nvyhaPR4QdU33kEPje+Q7Rg2lE" +
            "KH5mNyjjqa/831bgBCNOi+b6g9jv/08GhVuQZoaich9ym6uRpqDnDW1MIRivBnDx3Zk8iK7+eq+B3KoH+BzkzduIChUQEaQYdYnRB4Y5PLer/hxVReU7oQ" +
            "NVAR093WPULmmlo8vpES3Qp+LvgjHHY5H5GhoVeY+oDyrfI2ITcpMbrBh4S87gpROGdxKxfNQTNHWoLymTcqbSB2ivxTiOP3xZ0dRG+hqd+g7Xi+BWeKBH" +
            "N43jLZOwaY+av/v+T7nsJv+HLXj55CTcPXZzP5hYrh1u+RC6bVyDHms4zSf7aIDk6seT6/3lWbLi3Ovo3U8GUtXykq7WFd7fc+AVzY1bulV0x85nhMMGC4" +
            "1gBhBUKISXWzlz/Ux+QCfKvMH+ypwVfkpZrf4GAEqRuSDigf0OLf3or2PYHra1qxNiSYp25PEujBzdmRKvEMHSdAQl+rytLTCwwgL1J4nLP+CxIsdcbapK" +
            "mt6/YYgJptt8bhAAAAAAAAAAAAAAAAAAAAAAAAChMZHiElxbFJJ59oioPBcx3oRNqNF6RSLm/Bf4Q2fWgyZALW2K3ycvUIlEzWA4wIezBJ574k6EQN33on" +
            "D/RnQJWo2fftDA==");

    private static final byte[] SELF_TEST_ED25519_FLIPPED_SIGNATURE = Base64.getDecoder().decode(
            "2fnxURpOYKUecpqmfpKY9HvRr4eLwxWUwTJO03GYVMmy+9z5UjWLvIzZKO+WV6QiUjsYW13V4aeBluN3wgNA81xCYy8S5BPmgHm27JwgR9pK/ZgC0k/xJL" +
            "OmSkHPe84ItuF7EjWjZ4ScdRLPj8FCqIGr4XSAugGYiRELCyPgNB1gqgMi8cYs2Yp6iJ/tqPEvaVQulYLqSBHeZmpX/EG5mAHjvg5MoJEet6PjKIYaeRbb" +
            "c1O+nvxcIwKzOeIeyziiT5F2lsqm40aICT6ELQnC0m7tWFNHxGbnd5Eul78bmRhXuzrOKTnehBDFxoyZlJ2Xxc37KjbuvdYqWq9DEEJ3QTyUmA7pSgdnN8" +
            "O2UCdliBKpLghu+lcnHNqhWOGhplRGV/ec7hGJW0sdREdL2OCd2FqMehnGqKBfOltzBvNbYOMc/aerG2f69NcePNdByLF8FgzoJoHdyevZ8CmyDgj7s2OD" +
            "8cNE+bDgZNN3gN9qZymEUC6COOSJLDytoGV343A5MnKyYIm4xBgDjvk16ijVmlaFJesE/XHJprL1megONJMNEhxVQLWqGpznIlBMqzA7wYWt6SeXMv7SZc" +
            "93mZqvMdRFHYdzzo0pj15UfLwXGhDvCT1owJ7EBCUmiPU1jWx03NSUeJbPaUt60D0aUVGlcPgfBW92h/DqnozUQ7/jZ3zKIAk4xCAN5RFbaTl6s8V1BvqC" +
            "0fSf1u1GV+Au2rAYK7EAiCFD7voVYpys3eprH2lJGuMPi1AjolFMp9ZfU9mszMqY6AATLPEPOm54OS9II523IlYG9Zq67OuynaYBLg9mVkm3QU/Mq1jgmj" +
            "oU+E1nNB6Mu/Z/PMTXseGG6LDlmmASqPzvuWhIqgs1CSWYL8/+psa5cO0sEvZMfcxXeA/hI6nI+0fdgdXaChGLXKKTM0xLJzCui2ahrNVF9LN/whDglPRh" +
            "Q7jkHV0CPTUwXHN34h+LLRAqt8NvBxlLpJKE8rQBxP6KcpsXdlCFZDqrTg/KQ3cIL6U5PK7zldb9KBAuh9F0Vi7I/T5khXT1uU/9dQLHGcK3zrU0Fxinkf" +
            "Tq1bVuIdKFn8YFy8iQEwC1KKaUFGEXsWaByclfqGkFd7UyvoBEfweWbWWKHMoEZtF57l2UU9mGkeH9FClLeslMStFZYxfOldx0lgh+GRGg23bVc9f6lwPY" +
            "UQkJAHgX8e9Uh0URDwSYdi7MWPmtO22OmpVWLpzQUVhoRc3yOR4ayuoxlL6XTRuoy1dkQLTGyKOILoSTntuzUCzjxw6XcehUu02Hoo1GEfp0B6z5UFtiem" +
            "jQGGrMTjQYnPqKtttIGCA1TAjZ8+ovmoXrOuK/KN5mf5csYx9HBt6ku57bmMcQuYY/WJ1MS6IrlQpYaHQp9QBXjE0ejc20fNbIcFfZ4YnjGRVjAsjZT5fl" +
            "wkdoRFo3xuNRAAdQwQfGNiGGnebRToavAz241b+CjSwSuGTWZVR0wP+WZIHRetc2OyKN3ImsTWfjSYansonYaKKaD3KcAgK14D71JVQlKC42xPELsF8iST" +
            "JKatUfA+NOCExzeuQHxYj159N4+JqwIw0tiy7AaDZs8CzBWbYIQTBo28IaKCmTD5K3k7dyzBy40xvbEDvXFHqC1Z4pjTjOEc4nO5+byzF/9ubtQ2CLfjzW" +
            "Rl25I5Fugcp1KbXdemKHrX01qOEWQaHbeoqJRAgkivo0vj7Gyzpj+amxBz7Acf35v08+TUtZatPmmsm2yEq3rBmkJfw08ApGMY3BFoEzxKByBWj3ilhOQG" +
            "hiDc7UfKcEeal4/QpKHLv3lEurOkCGGJPJ0bJ4zkgUe5jr3rKTUZZzhCPmlclAplChvm2GzJRXWkrKrm17i+n0+vyZpcYMrteKPD6PXVwG+Kzlk0rhkmTF" +
            "ObVg0lM20FyqcwamvazG0f003iZap0CI5dZ7s2fxP3Ly++UiDACiLAY+9D5i/YXpQgayn3GRIywjDbypTacQ/NDnz46RlQL9PAO13UyzljWCZ3V1eINjYO" +
            "EHNUdUXQWRtl3iXLtH9rKbVQF/7brb98TQir22EQPq2p+lv3EfiUEqKj2c6QDQCCLNMNcYfuSt2aaRLURRa5Aa9aDvHvCr6TxKIiWs8Rozq/xuRrPinBqA" +
            "6uZYTsE2poLR9sfkR213eC/UrJviy7hSDmnjsbEea8RHVjCqjeuUy/qcIGeRQIDu++EbKvJNS54CR/0pCXi73F7sIQmn0bOL5U/I6JDd/KuW7Npgf59wBT" +
            "jOdM+af5EZNTKtRFDoTvEYddEowgAWOuCRXfmmXvBvTRxcwg3aAg0LqsvqC7jZ/mi+j7/FizPk6bdKfHl/o1Bry9sYTsVZbCvAbOipJHrWmT4a4+VGzNeQ" +
            "O3ZATohxcMr0p8NKeGayCYgn6UcMxTMytNmLS/ohhC5FtpjMV9GX0nS03jvvHKzSJ3VJoJzA6TIinON/3yWt1DFw1SAwx+m3g0A1tdtzfHOcL8pbEnQYJQ" +
            "0InTz5eRgGRRnWvz6JRvnfPaTxMyKjiNVr8OoTAGkXY2NJBxj1qMK/T2Afn+KkSpNihcNkijskYCRVQXHu+LgHNiTowbcn1t/4wP1GqAdj2M+jbpZi3rrA" +
            "9QtqI4E5+deNiko/Qybmwz8Lcuf4EPqrQ9Qa4jytRfi2mMNcbP2ZNnRRc9DgIFRpBsvMm98QOUQJas9Ux8UkwttR7x0ZEvZyzchIVUML2QQXLAV/N8dwvA" +
            "BWqd45utr/cmIdJKzZw2X/TAqUrucBx6gTUNurwlb3q0wAijYTw3GFwuWCmVztR5OUtPG3WVqAvjba90xmwYRxThu9ud8aE7c6eWG6AJDnuyEKTkac478c" +
            "2TTSWABfGAhRyfNwhnudjKG+TOmcMHFvxsjI6MRYUQ5zuqwCMjJVm2ICgaDwcRqOf2RsWd48DM7pQ9sri8GJS3Zw9jm8MErnWHis9mg54pPBmEbxUJTr/i" +
            "Gg+NpwXZEHpB4cJAOIYx6SGfno/G1NZfAFaW9K6kjfVl1EStVsF6rE0LlYBNuQQArLjS9ZXHEconf/IgKnDP9rtGrwXVbUa3lCokBXy3/Xtkmc0yl3Mlme" +
            "XR+Kh7zm5Z8D5Mj8hxzeR6PV6fBl5eTIqq4axd0XP8aUff0IteesW6ir/xoHqZS9tOyqNqrhdIJeMWUvebUInRGfoPCdo+01YkcOnh3O3rutk0Vb5ZWRd6" +
            "NFVD91dMhrExCtkjUYq76xz6SlvOMIDB4aUwt+45FDYL6JuEmvwEpez78mrScV9v52elOV0EGL3FFbiAmmxRbdvS4CpxK/quKCjzLi4JAWvHL7Icc+i8Ew" +
            "5Eaddv2CPzVlY+gjGAHsXmAGpof4iEvxh8/63j7XWOdFbH2CpU2JzSQcIZ5nhG8GZPAl5JL26YJ7sBbkimAlgNd5QY3oOsC+icFxIokGXxXK2wg9Eq208T" +
            "ZcKw4qbzCCEqdxpWk80hp8DMHe5+no+mvnA8Q3e/Lh+KrTMbAXhXZKaTdYWmiYbcz4uPosHp5i8+KE2iPi5sEZlk53w/Ei7Tdr3GiloRu+gMTsKj8jH9Tg" +
            "avDBVVFXWYV+O8YN9e9K6W8sXCh73+yf6KkLIYB6i+juVokBm2UAmcX9BloN9DT7aHCpqLmmvcLhSswiVKZ1Su1a4e6Bd0P70Nsu2BBZsPCKMXLxgBCui1" +
            "9UW+j/O90HNQr266lggg3kHRnZZzmeTTYcSN4V+QMKwwpoDFlYS7iSfmrjWsQIzTZv2OrEfJNBS/x5HOjU0zYwvocIFrz+O4tpD5UUVk0KGNnktIKMcxWb" +
            "RPykBhV+2bHDWPhO75nCf4vFQDnrZS2AACdn2YPk/xtwHAzYDnBYw8kwL84K9tnn1NtSQd1fM8D8Kr7ampaYCbZL8uv6PIVrSgfWaMtm504uiJ79IUMrD4" +
            "sbFCuKmi4q57bWpWC69rZnFuyUNHdr9LjYAaztI/qLm7Hf4su2vTVGeWS5VvQc1O1Rq2SLvOxHLqfXdf4aug/+RyuSNRWJ5ZC8zwmQCix6NmSwOpLtJdhJ" +
            "cdifsdq35sdUnaA0sooeEc65KwpB6Ra0SnQO2KnjcF3++AXn4KBgE8oZSciCjrgC5jtJserRJoAd/d/OoThMLkn/8URQUGEgML7v2CkWcbggebCy0v3Eh3" +
            "+KU36xPgD4kUS/z/1dfGGoKCXuDj2EG0u/VKOhQHy8b5v91Yh4ZaZAa9IMAr1fPXd61U7lIVivTy4HYrrYaZAcAk/0rBD0BpF++FQqTT4rQDAQ9LY/1uw3" +
            "KX0ERPTpb0koGiRjU6xEhomPHhfih6Ez4gu+F5IdHoLOZDPRKTUU5HlsG8SC0PAQe0gj2qmlpVDqGYg4wspBUFVxgq71+QcLs77j+AdHbY4lLS5HY2hql6" +
            "LBw8bN3yJQW3+Ij67I5untCDs8R4eNoMQAAAAACA4SICszxLFJJ59oioPBcx3oRNqNF6RSLm/Bf4Q2fWgyZALW2K3ycvUIlEzWA4wIezBJ574k6EQN33on" +
            "D/RnQJWo2fftDA==");

    // --- internal helpers --------------------------------------------------------

    private static boolean startsWith(byte[] data, byte[] prefix) {
        if (data.length < prefix.length) {
            return false;
        }
        for (int i = 0; i < prefix.length; i++) {
            if (data[i] != prefix[i]) {
                return false;
            }
        }
        return true;
    }

    private static byte[] concat(byte[] a, byte[] b) {
        byte[] out = new byte[a.length + b.length];
        System.arraycopy(a, 0, out, 0, a.length);
        System.arraycopy(b, 0, out, a.length, b.length);
        return out;
    }
}
