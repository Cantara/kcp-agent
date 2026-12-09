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
 * §1.7 "Java specifics"; this class is Java's "Port 4a": registry + dispatch +
 * capability detection, mirroring TypeScript's Ports 1 and 3's DATA, but not
 * Port 3's hybrid cryptography).
 *
 * <p>{@link #REGISTRY} claims both rows the vendored
 * {@code vectors/signature/registry/signature-algorithms.json} declares (see
 * {@code SignatureRegistryConformanceTest}), but {@link #CONSTRUCTIONS} wires a
 * real construction only for {@code ed25519-pure}. {@code
 * rfc10073-mldsa-ed25519} (the real Bouncy Castle ML-DSA-65+Ed25519 hybrid
 * verification, RFC-0033 §4) is Port 4b's addition, not this one's. Until Port
 * 4b lands, {@link #isAlgorithmImplemented} correctly reports {@code
 * ML-DSA-65-Ed25519} as not implemented in this runtime — never a crash, never
 * a false accept — purely because {@code CONSTRUCTIONS} has no entry for its
 * construction name; no self-test is even attempted (RFC-0032 §4.5, §4.6).</p>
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
    // No row Java implements today needs one (EdDSA never consults this at all —
    // see isRowImplemented); CONSTRUCTION_SELF_TESTS is empty and the cache is
    // kept so Port 4b can add `rfc10073-mldsa-ed25519`'s real self-test here
    // without reshaping this class again.

    private static final Map<String, BooleanSupplier> CONSTRUCTION_SELF_TESTS = Map.of();

    private static final Map<String, Boolean> CAPABILITY_CACHE = new ConcurrentHashMap<>();

    private static boolean isConstructionImplemented(String construction) {
        return CAPABILITY_CACHE.computeIfAbsent(construction, c -> {
            BooleanSupplier selfTest = CONSTRUCTION_SELF_TESTS.get(c);
            return selfTest == null || selfTest.getAsBoolean();
        });
    }

    /**
     * True if {@code algorithm} is a registered name whose construction this
     * runtime can actually run. This is the REAL self-test predicate production
     * code passes as {@link AlgorithmImplemented} — never a stand-in.
     * {@code ML-DSA-65-Ed25519} has no construction wired in Java yet (Port 4b),
     * so this correctly returns {@code false} for it: reported as "not
     * implemented in this runtime", never a crash, never a false accept.
     */
    public static boolean isAlgorithmImplemented(String algorithm) {
        SignatureAlgorithmRow row = findRow(REGISTRY, algorithm);
        if (row == null) {
            return false;
        }
        if (!CONSTRUCTIONS.containsKey(row.construction())) {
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
