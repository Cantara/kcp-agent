package no.cantara.kcp.planner.verify;

import java.security.KeyFactory;
import java.security.PublicKey;
import java.security.Signature;
import java.security.spec.X509EncodedKeySpec;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.BooleanSupplier;

/**
 * Algorithm-agnostic signature registry and candidate dispatch — a Java port of
 * {@code src/signature-registry.ts} (pqc-design/design-v1.md §1.6 "Port 1",
 * §1.7 "Java specifics"; Port 4a wired registry + dispatch + capability
 * detection, mirroring TypeScript's Ports 1 and 3's DATA; this class now also
 * carries Port 4b: a real construction for {@code rfc10073-mldsa-ed25519}).
 *
 * <p>{@link #REGISTRY} claims both rows the vendored
 * {@code vectors/signature/registry/signature-algorithms.json} declares (see
 * {@code SignatureRegistryConformanceTest}). {@link #CONSTRUCTIONS} wires
 * {@code ed25519-pure} (an already-imported {@link PublicKey}). {@code
 * rfc10073-mldsa-ed25519} (Port 4b) is dispatched separately, by an explicit
 * name check in {@link #verifyCandidate} and {@link #isConstructionImplemented}
 * — deliberately NOT through a {@code Map.of(name, SomeClass::method)} entry
 * built once at class-init, the way {@link #CONSTRUCTIONS} is. Creating a
 * method reference to a class is enough to force the JVM to load and VERIFY
 * that class's bytecode there and then (every method, not only the one
 * referenced) — proven the hard way: an earlier version of this file put
 * {@code Rfc10073MlDsaEd25519Construction::verify} in a map field, and
 * merely loading {@code SignatureRegistry} (i.e. every EdDSA-only
 * verification too) then threw {@code NoClassDefFoundError} with Bouncy
 * Castle absent, from {@code SignatureRegistry.<clinit>}, before any hybrid
 * candidate was ever dispatched. The explicit-name branches below instead
 * call {@link Rfc10073MlDsaEd25519Construction}'s static methods directly,
 * each inside its own {@code try { ... } catch (Throwable t)} — so that
 * class is loaded (and can fail to link) only at the exact call site, on the
 * first hybrid-row lookup, never merely by loading this class. {@link
 * Rfc10073MlDsaEd25519Construction} is the ONLY class in this module that
 * references a Bouncy Castle type, so the rest of this verifier keeps
 * working with {@code bcprov-jdk18on} absent from the classpath (Q6:
 * {@code <optional>true</optional>} dependency of {@code kcp-planner}; see
 * that module's {@code pom.xml} and {@code BouncyCastleAbsentConstructionTest},
 * which proves it for real — with the jar excluded from the test classpath).
 * {@link #isAlgorithmImplemented} runs that construction's own known-answer
 * self-test (RFC-0033 §4.5) the first time {@code ML-DSA-65-Ed25519} is
 * looked up, and memoises the result — never a version check, never "the key
 * imported".</p>
 *
 * <p>{@code ManifestVerifier}'s LEGACY profile does NOT call {@link
 * #verifyCandidate}: that function's exact-length gate
 * ({@code publicKeyLen}/{@code signatureLen}) only matches the REGISTRY
 * profile's strict, already-SPKI-decoded candidates. LEGACY's lenient decoder
 * also accepts a raw 32-byte key with no SPKI wrapper (today's documented
 * behavior) — enforcing {@code publicKeyLen == 44} there would be a behavior
 * change this port must not make. Instead, LEGACY imports the key itself
 * exactly as before and calls {@code CONSTRUCTIONS.get("ed25519-pure")} — the
 * same construction function {@link #verifyCandidate} uses — directly with the
 * already-imported key. That is the "single Ed25519 call site per language"
 * design-v1.md §1.6 asks for.</p>
 */
public final class SignatureRegistry {

    private SignatureRegistry() {
    }

    /**
     * The production registry table. Field for field identical to the vendored
     * {@code vectors/signature/registry/signature-algorithms.json}
     * ({@code SignatureRegistryConformanceTest} compares every claimed row
     * against that file, and that {@code EdDSA} is always present).
     */
    public static final List<SignatureAlgorithmRow> REGISTRY = List.of(
            new SignatureAlgorithmRow(
                    "EdDSA",
                    false,
                    "302a300506032b6570032100",
                    44,
                    64,
                    "ed25519-pure",
                    Map.of()),
            new SignatureAlgorithmRow(
                    "ML-DSA-65-Ed25519",
                    true,
                    "308207d1300a06082b06010505070630038207c100",
                    2005,
                    3373,
                    "rfc10073-mldsa-ed25519",
                    Map.of(
                            "mldsa_parameter_set", "ML-DSA-65",
                            "mldsa_public_key_len", 1952,
                            "mldsa_signature_len", 3309,
                            "label", "COMPSIG-MLDSA65-Ed25519-SHA512",
                            "context", "KCP-MANIFEST-SIG-V1")));

    /** Look up a row by its registered name in {@code table}, or {@code null} if unregistered. */
    public static SignatureAlgorithmRow findRow(List<SignatureAlgorithmRow> table, String name) {
        for (SignatureAlgorithmRow row : table) {
            if (row.name().equals(name)) {
                return row;
            }
        }
        return null;
    }

    /** A signature candidate, already decoded to raw bytes (not yet imported as a key). */
    public record Candidate(String algorithm, byte[] publicKey, byte[] signature) {
    }

    /**
     * Whether an algorithm name is implemented (a known-answer self-test passed)
     * in this runtime. Production code always passes the real predicate
     * ({@link #isAlgorithmImplemented}); only tests pass a stand-in.
     */
    @FunctionalInterface
    public interface AlgorithmImplemented {
        boolean test(String algorithm);
    }

    /**
     * The raw cryptographic primitive only: given an ALREADY-IMPORTED key, exact
     * signature bytes, and exact message bytes, return whether they verify. No
     * decoding, no length checks, no key import — those are {@link
     * #verifyCandidate}'s job or the resolve layer's lenient LEGACY decoder.
     */
    @FunctionalInterface
    public interface Construction {
        boolean verify(PublicKey key, byte[] signature, byte[] message);
    }

    public static final Map<String, Construction> CONSTRUCTIONS =
            Map.of("ed25519-pure", SignatureRegistry::verifyEd25519Pure);

    /**
     * The registered construction name for {@code rfc10073-mldsa-ed25519}
     * (Port 4b, RFC-0033 §4) — a plain {@link String} constant, not a map
     * entry whose value is a reference to {@link Rfc10073MlDsaEd25519Construction}
     * (see this class's own class doc for why that distinction matters with
     * Bouncy Castle optional). {@link #verifyCandidate} and {@link
     * #isConstructionImplemented} both branch on {@code equals} against this
     * constant and then call that class's static methods directly, each
     * inside its own {@code try/catch (Throwable)}.
     */
    private static final String HYBRID_CONSTRUCTION = "rfc10073-mldsa-ed25519";

    /**
     * RFC 8032 Ed25519, pure mode, through the JDK. {@code initVerify} is where
     * the JDK decodes the point, and it throws {@link
     * java.security.InvalidKeyException} for a non-canonical encoding (RFC
     * 8032 §5.1.3: {@code y >= p}, or {@code x = 0} with the sign bit set) —
     * caught below, so such a key simply does not verify. On a current Node
     * (>= 24.19.0), the reference now rejects those same six too, for an
     * unrelated reason; it ALSO rejects the eight OTHER, canonical small-order
     * encodings that this JDK call does still accept — the JDK applies no
     * small-order-point check at all, on any Node version, because it never
     * asks Node anything. See {@link ManifestVerifier}'s class doc for both
     * differences, which direction each now runs, and why they are
     * deliberate.
     */
    private static boolean verifyEd25519Pure(PublicKey key, byte[] signature, byte[] message) {
        try {
            Signature verifier = Signature.getInstance("Ed25519");
            verifier.initVerify(key);
            verifier.update(message);
            return verifier.verify(signature);
        } catch (Exception e) {
            return false;
        }
    }

    /**
     * Import a row's public key bytes (already its exact registered encoding — a
     * full SubjectPublicKeyInfo, for every row Java has a construction for
     * today) as the key type its construction expects.
     */
    private static PublicKey importRowKey(SignatureAlgorithmRow row, byte[] publicKey) throws Exception {
        if ("ed25519-pure".equals(row.construction())) {
            return KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(publicKey));
        }
        throw new IllegalArgumentException("no key importer for construction '" + row.construction() + "'");
    }

    // ── capability detection (RFC-0032 §4.5, §4.6) ──────────────────────────────
    //
    // "Implemented in the current runtime" is decided ONLY by a known-answer
    // self-test, never by a version check or by whether a key merely imports.
    // EdDSA never consults this at all (see isRowImplemented). Port 4b wires
    // `rfc10073-mldsa-ed25519`'s real three-step self-test here (RFC-0033
    // §4.5) — see Rfc10073MlDsaEd25519Construction#selfTest. No map entry: see
    // this class's own class doc for why HYBRID_CONSTRUCTION is checked by
    // name instead.

    private static final Map<String, BooleanSupplier> CONSTRUCTION_SELF_TESTS = Map.of();

    private static final Map<String, Boolean> CAPABILITY_CACHE = new ConcurrentHashMap<>();

    private static boolean isConstructionImplemented(String construction) {
        return CAPABILITY_CACHE.computeIfAbsent(construction, c -> {
            if (HYBRID_CONSTRUCTION.equals(c)) {
                try {
                    return Rfc10073MlDsaEd25519Construction.selfTest();
                } catch (Throwable t) {
                    // RFC-0033 §4.5 / Q6: any failure, including a missing
                    // Bouncy Castle class (NoClassDefFoundError, an Error —
                    // caught here with Throwable, not merely Exception), is
                    // "not implemented", never an uncaught crash.
                    return false;
                }
            }
            BooleanSupplier selfTest = CONSTRUCTION_SELF_TESTS.get(c);
            return selfTest == null || selfTest.getAsBoolean();
        });
    }

    /**
     * True if {@code algorithm} is a registered name whose construction this
     * runtime can actually run. This is the REAL self-test predicate production
     * code passes as {@link AlgorithmImplemented} — never a stand-in.
     * {@code ML-DSA-65-Ed25519}'s construction ({@code rfc10073-mldsa-ed25519},
     * Port 4b) runs its real self-test ({@link
     * Rfc10073MlDsaEd25519Construction#selfTest}) and reports {@code true}
     * only if it passes — never a version check, never "the key imported"
     * (RFC-0033 §4.5). With Bouncy Castle absent from the classpath (Q6),
     * that self-test itself reports {@code false} (a caught
     * {@link NoClassDefFoundError}, never an uncaught crash here).
     */
    public static boolean isAlgorithmImplemented(String algorithm) {
        SignatureAlgorithmRow row = findRow(REGISTRY, algorithm);
        if (row == null) {
            return false;
        }
        if (!CONSTRUCTIONS.containsKey(row.construction()) && !HYBRID_CONSTRUCTION.equals(row.construction())) {
            return false;
        }
        return isConstructionImplemented(row.construction());
    }

    /**
     * Whether {@code row} is usable in this runtime. EdDSA needs no self-test —
     * there is no capability question for it, so {@code implemented} is never
     * consulted for this row, regardless of what it returns.
     */
    public static boolean isRowImplemented(SignatureAlgorithmRow row, AlgorithmImplemented implemented) {
        if ("EdDSA".equals(row.name())) {
            return true;
        }
        return implemented.test(row.name());
    }

    /**
     * The pure, algorithm-agnostic dispatch function (RFC-0032 §10 "dispatch
     * test" / §4.4-§4.6): given a table (production {@link #REGISTRY}, or in
     * tests only, a table with an extra or mutated row), a candidate, and the
     * exact message bytes, find the row by name, enforce its declared byte
     * lengths before any cryptography, check the row is implemented in this
     * runtime, and run its construction. An unregistered name, a length
     * mismatch, an unimplemented row, or a thrown error all verify to {@code
     * false} — never {@code true}, never thrown past this function.
     */
    public static boolean verifyCandidate(
            List<SignatureAlgorithmRow> table, Candidate candidate, byte[] message, AlgorithmImplemented implemented) {
        SignatureAlgorithmRow row = findRow(table, candidate.algorithm());
        if (row == null) {
            return false;
        }
        if (candidate.publicKey().length != row.publicKeyLen()) {
            return false;
        }
        if (candidate.signature().length != row.signatureLen()) {
            return false;
        }
        if (!isRowImplemented(row, implemented)) {
            return false;
        }
        // Port 4b: the hybrid construction is dispatched by an explicit name
        // check, calling Rfc10073MlDsaEd25519Construction directly — never
        // through importRowKey/PublicKey at all (it has no JDK KeyFactory for
        // the composite encoding). See this class's own class doc for why
        // this is a name check and a direct call, not a CONSTRUCTIONS-style
        // map entry. Falls through to the PublicKey-based CONSTRUCTIONS table
        // for every row Port 4a already handled (ed25519-pure), unchanged.
        if (HYBRID_CONSTRUCTION.equals(row.construction())) {
            try {
                return Rfc10073MlDsaEd25519Construction.verify(candidate.publicKey(), candidate.signature(), message);
            } catch (Throwable t) {
                // Throwable, not merely Exception: a missing Bouncy Castle
                // class at this call site (Q6) is a NoClassDefFoundError, an
                // Error — still just "does not verify" (RFC-0032 §5.2).
                return false;
            }
        }
        Construction construction = CONSTRUCTIONS.get(row.construction());
        if (construction == null) {
            return false;
        }
        try {
            PublicKey key = importRowKey(row, candidate.publicKey());
            return construction.verify(key, candidate.signature(), message);
        } catch (Exception e) {
            return false;
        }
    }

    /** {@link #verifyCandidate} with every algorithm treated as implemented — test/dispatch convenience. */
    public static boolean verifyCandidate(List<SignatureAlgorithmRow> table, Candidate candidate, byte[] message) {
        return verifyCandidate(table, candidate, message, name -> true);
    }
}
