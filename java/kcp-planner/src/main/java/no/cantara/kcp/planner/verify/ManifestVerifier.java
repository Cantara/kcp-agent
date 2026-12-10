package no.cantara.kcp.planner.verify;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.security.PublicKey;
import java.security.KeyFactory;
import java.security.spec.X509EncodedKeySpec;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.HexFormat;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import no.cantara.kcp.planner.model.Signing;
import no.cantara.kcp.planner.verify.SignatureEnvelope.AdditionalSignatureEntry;
import no.cantara.kcp.planner.verify.SignatureEnvelope.EnvelopeParseResult;
import no.cantara.kcp.planner.verify.SignatureEnvelope.EnvelopeProfile;
import no.cantara.kcp.planner.verify.SignatureEnvelope.ParsedEnvelope;
import no.cantara.kcp.planner.verify.SignatureRegistry.AlgorithmImplemented;
import no.cantara.kcp.planner.verify.SignatureRegistry.Candidate;
import no.cantara.kcp.planner.verify.SignatureRegistry.Construction;

import org.snakeyaml.engine.v2.api.Load;
import org.snakeyaml.engine.v2.api.LoadSettings;

/**
 * Manifest signature verification — a faithful port of {@code src/verify.ts},
 * including its post-quantum-readiness port (pqc-design/design-v1.md): "Port
 * 4a" wired registry/dispatch, the strict RFC-0032 envelope, and the
 * grace-period warning, mirroring TypeScript's Ports 1, 2, 2b; "Port 4b"
 * (this revision) adds the real Bouncy Castle {@code ML-DSA-65-Ed25519}
 * hybrid construction ({@link SignatureRegistry}, {@link
 * Rfc10073MlDsaEd25519Construction}), mirroring TypeScript's Port 3.
 *
 * <p>Split in two, per design-v1.md §1.1 (the enabling refactor; this is a
 * behavior-preserving restructuring of what was one method):</p>
 *
 * <ul>
 *   <li><b>resolve layer</b> — {@link #verify}, below: all I/O (fetch/read,
 *       inline detection). Builds a {@link ResolvedMaterial} and never throws
 *       past itself: a load failure becomes a {@link LoadError} value.</li>
 *   <li><b>pure core</b> — {@link #verifyResolved}: profile classification,
 *       parsing, key selection, and the cryptographic check. No file I/O, no
 *       network calls, no clock; deterministic given {@code text} and {@code
 *       material}. This is what {@code vectors/verify/} pins.</li>
 * </ul>
 *
 * <p>{@link #verifyResolved} dispatches between two profiles, by the raw
 * signature text alone ({@link SignatureEnvelope#classifyProfile}), before
 * either profile's own parser ever runs (design-v1.md §1.2, Decision D1):</p>
 *
 * <ul>
 *   <li><b>LEGACY</b> ({@link #verifyLegacyProfile}) — exactly today's
 *       behavior, frozen: Ed25519 only, the signature file may be a JSON
 *       envelope ({@code {algorithm, public_key, signature, key_id}}) parsed
 *       with SnakeYAML (unchanged — see design-v1.md §1.7: "The LEGACY path
 *       keeps SnakeYAML until Port 0-J decides whether that drift is fixed
 *       toward TS") or raw base64/hex signature bytes; keys may be PEM SPKI,
 *       base64 DER SPKI, or a raw 32-byte base64/hex key. Its one
 *       cryptographic call is rerouted through {@link
 *       SignatureRegistry#CONSTRUCTIONS}'s {@code ed25519-pure} construction
 *       (the registry's single Ed25519 call site), and — the "grace period"
 *       decision, 2026-12-09 — a cryptographically-{@code verified} result is
 *       also checked against RFC-0032 §3.3's strict rules for an additive,
 *       optional {@code warnings} entry; see {@link
 *       SignatureEnvelope#gracePeriodWarningsFor}.</li>
 *   <li><b>REGISTRY</b> ({@link #verifyRegistryProfile}) — RFC-0032 §3-§6 as
 *       written: strict envelope parsing ({@link
 *       SignatureEnvelope#parseEnvelopeStrict}), {@code additional_signatures},
 *       and the key-selection rules of design-v1.md §1.4 Decision D3. Reachable
 *       only for an envelope {@link SignatureEnvelope#classifyProfile} itself
 *       routes here. {@code ML-DSA-65-Ed25519} is a registered name, and as of
 *       Port 4b {@link SignatureRegistry} wires a real Bouncy Castle
 *       construction for it ({@code rfc10073-mldsa-ed25519}), so an envelope
 *       naming it verifies or fails cryptographically exactly like
 *       {@code EdDSA} — unless Bouncy Castle is absent from the classpath (Q6,
 *       {@code kcp-planner}'s optional dependency), in which case it is
 *       reported {@code unverifiable}, "not implemented in this runtime",
 *       never a crash and never a false accept.</li>
 * </ul>
 *
 * <p>Verification is fail-closed throughout: a signature that is present but
 * wrong is always {@link SignatureResult#INVALID}; a signature that cannot be
 * fetched is {@link SignatureResult#UNVERIFIABLE} and left to policy.</p>
 *
 * <p><b>Known, deliberate differences from the reference: degenerate Ed25519
 * public keys.</b> Every Ed25519 verification in this module — LEGACY,
 * REGISTRY {@code EdDSA}, and the Ed25519 half of the hybrid — goes through the
 * JDK's {@code Ed25519} {@link java.security.Signature}, which decodes the
 * public key as RFC 8032 §5.1.3 requires: "if the resulting value is &gt;= p,
 * decoding fails" and "if x = 0, and x_0 = 1, decoding fails", and otherwise
 * applies no further check — in particular, no check for a small-order point.
 * There are fourteen byte encodings of the eight small-order points on the
 * curve; six of the fourteen are non-canonical by that RFC 8032 rule (y = p
 * and y = p + 1, either sign bit; y = 1 and y = p - 1 with the sign bit set),
 * and the JDK rejects exactly those six, as "signature does not match
 * manifest bytes" — never an error, never "unverifiable". The other eight are
 * canonical, decode cleanly, and a forged (R small-order, S = 0) signature
 * under any of them verifies under the JDK's Ed25519 the same as it would
 * under any implementation that applies no small-order check.</p>
 *
 * <p>What the Rust port ({@code ed25519-dalek}'s non-strict {@code verify})
 * and the TypeScript reference (OpenSSL through {@code node:crypto}) do with
 * these fourteen encodings is NOT one fixed fact independent of version —
 * and the two differences that follow are the reason this class doc now
 * describes them separately instead of as a single six-key list:</p>
 *
 * <ul>
 *   <li>The Rust port applies no small-order check either (as of this
 *       writing), so it accepts all fourteen, on any Rust/{@code
 *       ed25519-dalek} version — a fixed fact, same direction as before.</li>
 *   <li>The TypeScript reference's behavior changed under it, mid-way through
 *       this very PR's review, because of a Node.js release: Node &lt; 24.19.0
 *       accepted all fourteen (OpenSSL applied no small-order check, same as
 *       Rust and, for the eight canonical ones, same as Java) — this is what
 *       the ORIGINAL version of this class doc described, and what made the
 *       six non-canonical encodings the one and only difference. Node &gt;=
 *       24.19.0 (<a href="https://github.com/nodejs/node/pull/64026">nodejs/node#64026</a>,
 *       "crypto: reject small-order EdDSA points during verify", merged to
 *       Node's main line for v26.5.0 and backported to the v24.x LTS line)
 *       instead rejects ALL FOURTEEN, canonical or not, at decode/validation
 *       time, before the signature equation is even evaluated — a different,
 *       broader rule than RFC 8032 §5.1.3's. CI's {@code java-conformance}
 *       job runs whatever current Node 24.x patch {@code actions/setup-node}
 *       resolves {@code node-version: 24} to, which has been &gt;= 24.19.0
 *       since that version's release, so the committed differential fixture
 *       ({@code TypeScriptDifferentialTest}) is pinned to the NEW behavior,
 *       not the old one. A machine regenerating that fixture with an older
 *       Node would get a different, equally "live-verified" answer — this is
 *       the one documented divergence here that is not a fixed cross-language
 *       fact but a statement about a specific Node release range.</li>
 * </ul>
 *
 * <p>The practical result, on the Node version CI and this fixture are
 * pinned to:</p>
 *
 * <ul>
 *   <li>The six RFC-8032-non-canonical encodings: Java and the reference now
 *       AGREE — both {@link SignatureResult#INVALID}, byte for byte. This is
 *       the difference the earlier version of this PR documented; on current
 *       Node it has converged rather than remaining open.</li>
 *   <li>The other eight (canonical small-order) encodings: a NEW, opposite
 *       difference. Java still verifies (the JDK implements no small-order
 *       check, independent of Node and unaffected by this fix); the reference
 *       now fails closed instead (Node's new check). So on this axis Java is
 *       now the LENIENT side and the reference is the strict one — the
 *       reverse of the original six-key difference's direction.</li>
 * </ul>
 *
 * <p>Neither difference is "fixed" toward the other here on purpose. For the
 * six: Java's outcome is the fail-closed one, the affected encodings are
 * never produced by a key generator, each encodes a small-order point under
 * which a "valid" signature can be made by anyone for any message, and there
 * is no leniency switch on the JDK primitive (Bouncy Castle's Ed25519 is
 * stricter still, and is optional here), so matching a lenient reference
 * would mean replacing the JDK's Ed25519 with hand-written curve arithmetic
 * that exists only to accept what RFC 8032 says must fail to decode;
 * re-encoding the key canonically first would not give parity either, since
 * the key bytes are hashed into the signature equation and a re-encoded key
 * verifies a different set of signatures. For the eight: closing the JDK's
 * small-order gap — the way Node's own crypto now does — is a real,
 * separate question (it is, after all, an actual weakness the JDK's Ed25519
 * primitive has that a current Node + OpenSSL no longer does), but it is
 * independent of matching any particular reference implementation's
 * behavior, and this fix does not attempt it; it only makes the test suite
 * state the current, accurate picture instead of the no-longer-accurate one.
 * {@code TypeScriptDifferentialTest} pins both differences to exactly those
 * encodings, against the reference's actual, live-replayed output.</p>
 */
public final class ManifestVerifier {

    private ManifestVerifier() {
    }

    /** The 12-byte SPKI (X.509 SubjectPublicKeyInfo) prefix that wraps a raw 32-byte Ed25519 key. */
    private static final byte[] ED25519_SPKI_PREFIX =
            HexFormat.of().parseHex("302a300506032b6570032100");

    private static final Pattern SCHEME = Pattern.compile("^(ed25519|eddsa)$", Pattern.CASE_INSENSITIVE);
    private static final Pattern PEM = Pattern.compile("-----BEGIN [^-]+-----([\\s\\S]*?)-----END [^-]+-----");
    private static final Pattern HEX = Pattern.compile("^[0-9a-fA-F\\s]+$");
    private static final Pattern B64 = Pattern.compile("^[A-Za-z0-9+/=\\s]+$");
    private static final Pattern HTTP = Pattern.compile("^https?://.*", Pattern.CASE_INSENSITIVE);

    /**
     * Verify manifest text against its signing block. Resolve layer only —
     * does I/O, then delegates every decision to {@link #verifyResolved}.
     *
     * @param text    the exact manifest bytes as text
     * @param signing the manifest's signing block, or {@code null}
     * @param source  the path or URL the manifest was loaded from (anchors relative locations), or {@code null}
     * @param options verification options
     * @return the verdict
     */
    public static SignatureResult verify(String text, Signing signing, String source, VerifyOptions options) {
        if (signing == null) {
            return new SignatureResult(SignatureResult.UNSIGNED, "manifest declares no signature", null);
        }
        // A signing block without a locatable signature is a declaration we cannot
        // act on, not an unsigned manifest — report it loudly (fail-closed).
        if (signing.signature() == null) {
            return new SignatureResult(SignatureResult.UNVERIFIABLE,
                    "manifest declares a signing block but no signature location — treating as unverified", signing.keyId());
        }
        // design-v1.md §1.4: "The gate accepts the legacy regex or an exact
        // registered name" — today REGISTRY has both `EdDSA` (already matching
        // the legacy regex) and `ML-DSA-65-Ed25519`, so a manifest naming the
        // hybrid row as `signing.scheme` is not rejected here before REGISTRY
        // ever sees it.
        if (signing.scheme() != null
                && !SCHEME.matcher(signing.scheme()).matches()
                && SignatureRegistry.findRow(SignatureRegistry.REGISTRY, signing.scheme()) == null) {
            return new SignatureResult(SignatureResult.UNVERIFIABLE,
                    "unsupported signing scheme '" + signing.scheme() + "'", signing.keyId());
        }
        TextFetcher fetch = options.fetchText() != null ? options.fetchText() : ManifestVerifier::readLocal;

        Object rawSignature = resolveText(signing.signature(), source, fetch);
        Object declaredKey = null;
        Object pinnedKey = null;
        // Mutually exclusive, exactly as before: a pinned key means the declared
        // key is never even fetched. Also skip both when the signature itself
        // failed to load — verifyResolved returns unverifiable immediately in
        // that case, so fetching a key that can never be used would be a new,
        // unnecessary I/O call.
        if (!(rawSignature instanceof LoadError)) {
            if (options.trustedKey() != null) {
                pinnedKey = resolveText(options.trustedKey(), null, fetch);
            } else if (signing.publicKey() != null) {
                declaredKey = resolveText(signing.publicKey(), source, fetch);
            }
        }
        ResolvedMaterial material = new ResolvedMaterial(rawSignature, declaredKey, pinnedKey, signing.keyId(), signing.scheme());
        return verifyResolved(text, material, SignatureRegistry::isAlgorithmImplemented);
    }

    /** Verify with default options (local-file fetching, no pinned key). */
    public static SignatureResult verify(String text, Signing signing, String source) {
        return verify(text, signing, source, VerifyOptions.defaults());
    }

    /**
     * The pure verification core: profile classification, parsing, key
     * selection, and the cryptographic check, given already-resolved material.
     * No file I/O, no network calls, no clock — deterministic in {@code text}
     * and {@code material}. This is what the {@code vectors/verify/} corpus
     * pins (pqc-design/design-v1.md §1.1, §1.8).
     *
     * @param implemented the real self-test predicate ({@link
     *                     SignatureRegistry#isAlgorithmImplemented}) in
     *                     production; only tests pass a stand-in
     */
    public static SignatureResult verifyResolved(String text, ResolvedMaterial material, AlgorithmImplemented implemented) {
        if (material.rawSignature() instanceof LoadError le) {
            return new SignatureResult(SignatureResult.UNVERIFIABLE, "cannot load signature: " + le.error(), null);
        }
        String rawSig = (String) material.rawSignature();
        if (SignatureEnvelope.classifyProfile(rawSig) == EnvelopeProfile.REGISTRY) {
            return verifyRegistryProfile(text, rawSig, material, implemented);
        }
        return verifyLegacyProfile(text, rawSig, material, implemented);
    }

    /**
     * The end-of-file normalization both profiles retry verification with:
     * every trailing {@code U+000A} removed, then exactly one appended — the
     * TypeScript reference's {@code text.replace(/\n*$/, "\n")} (a single,
     * non-global replace anchored at the very end of the text) and the Rust
     * port's {@code format!("{}\n", text.trim_end_matches('\n'))}.
     *
     * <p>Deliberately NOT a regular expression. The obvious transliteration,
     * {@code text.replaceAll("\\n*$", "\n")}, is a different function in Java,
     * for two independent reasons:</p>
     * <ul>
     *   <li>{@code replaceAll} is global: after replacing a non-empty run of
     *       trailing newlines it matches the empty string left at the end and
     *       replaces that too, so {@code "a\n"} became {@code "a\n\n"} and
     *       {@code "a\n\n\n"} became {@code "a\n\n"};</li>
     *   <li>without {@code MULTILINE}, Java's {@code $} also matches just
     *       before a final line terminator, and Java counts six of those
     *       ({@code \n}, {@code \r\n}, {@code \r}, U+0085, U+2028, U+2029),
     *       so {@code "a\r\n"} became {@code "a\n\r\n\n"}. JavaScript's
     *       {@code $} without the {@code m} flag matches only at the very
     *       end.</li>
     * </ul>
     * <p>Only {@code U+000A} is ever touched: a trailing {@code \r}, blank,
     * tab or Unicode line separator is content the signature covers.
     * {@code TypeScriptDifferentialTest} holds this to the reference's actual
     * output.</p>
     */
    static String normalizeTrailingNewlines(String text) {
        int end = text.length();
        while (end > 0 && text.charAt(end - 1) == '\n') {
            end--;
        }
        return text.substring(0, end) + "\n";
    }

    // --- LEGACY profile (design-v1.md §1.2): exactly today's behavior, frozen ---
    //
    // This method's body is the pre-Port-4a `verify` unchanged (modulo reading
    // already-resolved I/O from `material` instead of fetching inline): every
    // case this reaches produces the identical SignatureResult it always has,
    // plus the additive, optional grace-period `warnings` field.

    private static SignatureResult verifyLegacyProfile(
            String text, String rawSig, ResolvedMaterial material, AlgorithmImplemented implemented) {
        String keyId = material.manifestKeyId();

        // Locate the signature (and possibly an embedded key + key id).
        String signatureMaterial;
        String embeddedKey = null;
        try {
            if (rawSig.trim().startsWith("{")) {
                // allowDuplicateKeys(true): SnakeYAML's default rejects a
                // repeated member name outright (throws), but TS's `JSON.parse`
                // — what LEGACY's lenient envelope decoding has always matched —
                // never does (last occurrence silently wins). A duplicate-member
                // LEGACY envelope is squarely a REGISTRY-profile concern
                // (RFC-0032 §3.3 rule 5, enforced in parseEnvelopeStrict and
                // surfaced here only as a grace-period warning, never a parse
                // failure) — so this LEGACY path must tolerate it exactly as
                // TS/Rust do, not reject it on SnakeYAML's own, stricter default.
                Map<?, ?> envelope = (Map<?, ?>) new Load(LoadSettings.builder().setAllowDuplicateKeys(true).build())
                        .loadFromString(rawSig);
                signatureMaterial = envelope.get("signature") != null ? envelope.get("signature").toString() : "";
                embeddedKey = envelope.get("public_key") != null ? envelope.get("public_key").toString() : null;
                if (envelope.get("key_id") != null) {
                    keyId = envelope.get("key_id").toString();
                }
                String alg = envelope.get("algorithm") != null ? envelope.get("algorithm").toString() : null;
                if (alg != null && !SCHEME.matcher(alg).matches()) {
                    return new SignatureResult(SignatureResult.UNVERIFIABLE,
                            "unsupported signature algorithm '" + alg + "'", keyId);
                }
            } else {
                signatureMaterial = rawSig; // raw base64/hex signature file
            }
        } catch (Exception e) {
            return new SignatureResult(SignatureResult.UNVERIFIABLE, "cannot load signature: " + message(e), keyId);
        }
        byte[] sigBytes = decodeBytes(signatureMaterial);
        if (sigBytes == null || sigBytes.length != 64) {
            return new SignatureResult(SignatureResult.INVALID, "signature is not 64 ed25519 signature bytes", keyId);
        }

        // Locate the public key: a pinned key wins; then signing.public_key; then
        // the key embedded in the signature envelope (self-attesting — last resort).
        String keyMaterial;
        String via;
        if (material.pinnedKey() != null) {
            if (material.pinnedKey() instanceof LoadError le) {
                return new SignatureResult(SignatureResult.UNVERIFIABLE, "cannot load public key: " + le.error(), keyId);
            }
            keyMaterial = (String) material.pinnedKey();
            via = "pinned key";
        } else if (material.declaredKey() != null) {
            if (material.declaredKey() instanceof LoadError le) {
                if (embeddedKey != null) {
                    // Declared key unreachable; fall back to the envelope's own
                    // embedded key — but still reported as "(declared key)",
                    // matching TS/vectors/verify/declared-key-load-error-falls-
                    // back-to-embedded-key.json's documented, intentionally-kept
                    // text ("today's exact, slightly misleading, text — pinned so
                    // a future port doesn't accidentally fix and thereby change
                    // it"). Pre-Port-4a Java said "envelope key" here instead —
                    // a real drift from TS this vector corpus caught; corrected
                    // to match, since conformance with the frozen corpus is this
                    // port's job, not a reason to keep an unintentional divergence.
                    keyMaterial = embeddedKey;
                    via = "declared key";
                } else {
                    return new SignatureResult(SignatureResult.UNVERIFIABLE, "cannot load public key: " + le.error(), keyId);
                }
            } else {
                keyMaterial = (String) material.declaredKey();
                via = "declared key";
            }
        } else if (embeddedKey != null) {
            keyMaterial = embeddedKey;
            via = "envelope key";
        } else {
            return new SignatureResult(SignatureResult.UNVERIFIABLE, "no public key available", keyId);
        }

        PublicKey key;
        try {
            key = importPublicKey(keyMaterial);
        } catch (Exception e) {
            return new SignatureResult(SignatureResult.UNVERIFIABLE, "cannot import public key: " + message(e), keyId);
        }

        // The registry's EdDSA row and `ed25519-pure` construction (Port 1 /
        // design-v1.md §1.6): the single Ed25519 call site. `isRowImplemented`
        // never actually consults `implemented` for EdDSA, so this is
        // unconditional in practice.
        SignatureAlgorithmRow eddsaRow = SignatureRegistry.findRow(SignatureRegistry.REGISTRY, "EdDSA");
        Construction construction = SignatureRegistry.CONSTRUCTIONS.get(eddsaRow.construction());
        if (SignatureRegistry.isRowImplemented(eddsaRow, implemented)) {
            // Verify the exact bytes; retry with a single trailing newline normalized,
            // which survives editor/git end-of-file differences without weakening the check.
            for (String candidate : new String[] {text, normalizeTrailingNewlines(text)}) {
                if (construction.verify(key, sigBytes, candidate.getBytes(StandardCharsets.UTF_8))) {
                    // Grace period (design-v1.md "grace period" decision): the
                    // cryptographic signature verifies, so status/detail are
                    // exactly today's — but the same envelope is also checked
                    // against RFC-0032 §3.3's strict rules, and a violation is
                    // surfaced as a warning rather than silently left unreported.
                    List<String> warnings = SignatureEnvelope.gracePeriodWarningsFor(rawSig);
                    return new SignatureResult(SignatureResult.VERIFIED, "ed25519 signature verified (" + via + ")",
                            keyId, null, null, null, warnings);
                }
            }
        }
        return new SignatureResult(SignatureResult.INVALID, "ed25519 signature does not match manifest bytes", keyId);
    }

    // --- REGISTRY profile (design-v1.md §1.2-§1.4, §1.6) ------------------------

    /**
     * REGISTRY profile (design-v1.md §1.2): RFC-0032 §3-§6 as written. Strict
     * envelope parsing ({@link SignatureEnvelope}), every candidate ({@code
     * additional_signatures} included) verified through {@link
     * SignatureRegistry#verifyCandidate}, and the key-selection rules of
     * Decision D3. Outcomes are mapped onto kcp-agent's four-status vocabulary
     * per Decision D2 (design-v1.md §1.3).
     */
    private static SignatureResult verifyRegistryProfile(
            String text, String rawSig, ResolvedMaterial material, AlgorithmImplemented implemented) {
        EnvelopeParseResult parsed = SignatureEnvelope.parseEnvelopeStrict(rawSig.getBytes(StandardCharsets.UTF_8));
        if (!parsed.ok()) {
            return new SignatureResult(SignatureResult.INVALID, "malformed signature envelope: " + parsed.reason(), material.manifestKeyId());
        }
        ParsedEnvelope envelope = parsed.envelope();
        String keyId = envelope.keyId();

        // D2: the top-level candidate is never skipped (RFC-0032 §5.1) — an
        // unregistered or unimplemented top-level algorithm is fatal
        // immediately, unlike the same situation for an *additional* candidate.
        SignatureAlgorithmRow topRow = SignatureRegistry.findRow(SignatureRegistry.REGISTRY, envelope.algorithm());
        if (topRow == null) {
            return new SignatureResult(SignatureResult.UNVERIFIABLE, "unsupported signature algorithm '" + envelope.algorithm() + "'", keyId);
        }
        if (!SignatureRegistry.isRowImplemented(topRow, implemented)) {
            return new SignatureResult(SignatureResult.UNVERIFIABLE,
                    "signature algorithm '" + envelope.algorithm() + "' is not implemented in this runtime", keyId);
        }

        // A pinned key that cannot be loaded is fail-closed with no fallback,
        // exactly as LEGACY.
        if (material.pinnedKey() instanceof LoadError le) {
            return new SignatureResult(SignatureResult.UNVERIFIABLE, "cannot load public key: " + le.error(), keyId);
        }

        // D3 rule 4: without a pinned key, a *declared* key (signing.public_key)
        // applies to the top-level candidate only, and only when it decodes to
        // the top-level algorithm's exact registered encoding; otherwise the
        // envelope's own embedded key is used, same as today's "envelope key"
        // fallback. Never consulted when a key is pinned.
        byte[] topPublicKey = Base64.getDecoder().decode(envelope.publicKey());
        String topVia = "envelope key";
        if (material.pinnedKey() == null && material.declaredKey() != null && !(material.declaredKey() instanceof LoadError)) {
            byte[] declaredBytes = decodeBytes((String) material.declaredKey());
            if (declaredBytes != null && declaredBytes.length == topRow.publicKeyLen() && hasSpkiPrefix(declaredBytes, topRow.spkiPrefixHex())) {
                topPublicKey = declaredBytes;
                topVia = "declared key";
            }
        }

        // RFC-0032 §3.4 / Q4: the whole envelope is evaluated against one
        // message at a time — the trailing-newline tolerance is a property of
        // how kcp-agent obtains the signed bytes, not of an algorithm, so it is
        // kept for REGISTRY exactly as LEGACY already has it.
        byte[][] messages = new byte[][] {
            text.getBytes(StandardCharsets.UTF_8),
            normalizeTrailingNewlines(text).getBytes(StandardCharsets.UTF_8),
        };

        // The top-level candidate: never skipped, already confirmed registered and implemented above.
        byte[] topSig = Base64.getDecoder().decode(envelope.signature());
        if (topPublicKey.length != topRow.publicKeyLen() || topSig.length != topRow.signatureLen()) {
            return new SignatureResult(SignatureResult.INVALID, topRow.name() + " key or signature does not have the registered encoding", keyId);
        }
        if (!verifiesAny(topRow, topPublicKey, topSig, messages, implemented)) {
            return new SignatureResult(SignatureResult.INVALID, topRow.name() + " signature does not match manifest bytes", keyId);
        }

        // Additional candidates (RFC-0032 §6): each independently verified. One
        // whose algorithm this runtime doesn't implement is recorded as
        // unsupported and surfaced below — never dropped (§6.3) — but any
        // implemented candidate that fails, on encoding or cryptographically,
        // is fatal for the whole envelope, exactly like the top level.
        Set<AdditionalSignatureEntry> verifiedAdditional = new HashSet<>();
        for (AdditionalSignatureEntry a : envelope.additionalSignatures()) {
            SignatureAlgorithmRow row = SignatureRegistry.findRow(SignatureRegistry.REGISTRY, a.algorithm());
            if (row == null || !SignatureRegistry.isRowImplemented(row, implemented)) {
                continue; // unsupported; recorded via `additional` below
            }
            byte[] pk = Base64.getDecoder().decode(a.publicKey());
            byte[] sig = Base64.getDecoder().decode(a.signature());
            if (pk.length != row.publicKeyLen() || sig.length != row.signatureLen()) {
                return new SignatureResult(SignatureResult.INVALID, row.name() + " key or signature does not have the registered encoding", keyId);
            }
            if (!verifiesAny(row, pk, sig, messages, implemented)) {
                return new SignatureResult(SignatureResult.INVALID, row.name() + " signature does not match manifest bytes", keyId);
            }
            verifiedAdditional.add(a);
        }

        List<AdditionalSignatureStatus> additionalField = null;
        if (!envelope.additionalSignatures().isEmpty()) {
            additionalField = new ArrayList<>();
            for (AdditionalSignatureEntry a : envelope.additionalSignatures()) {
                additionalField.add(new AdditionalSignatureStatus(a.keyId(), a.algorithm(),
                        verifiedAdditional.contains(a) ? SignatureResult.VERIFIED : AdditionalSignatureStatus.UNSUPPORTED));
            }
        }

        // D3 rules 1-3: a pinned key never changes which key verifies a
        // candidate's own signature (every check above already used each
        // candidate's own envelope key) — it only decides *standing*, i.e.
        // whether the result is reported as verified "(pinned key)" at all.
        if (material.pinnedKey() != null) {
            String pinnedKeyStr = (String) material.pinnedKey(); // LoadError already handled above
            byte[] pinnedBytes = decodeBytes(pinnedKeyStr);
            SignatureAlgorithmRow pinnedRow = pinnedBytes != null ? classifyKeyRow(pinnedBytes) : null;
            if (pinnedBytes == null || pinnedRow == null) {
                return new SignatureResult(SignatureResult.UNVERIFIABLE, "cannot import public key: unrecognized public key encoding", keyId);
            }
            List<PinCandidate> sameAlgorithm = new ArrayList<>();
            sameAlgorithm.add(new PinCandidate(envelope.keyId(), envelope.algorithm(), envelope.publicKey()));
            for (AdditionalSignatureEntry a : envelope.additionalSignatures()) {
                sameAlgorithm.add(new PinCandidate(a.keyId(), a.algorithm(), a.publicKey()));
            }
            List<PinCandidate> withStanding = new ArrayList<>();
            for (PinCandidate c : sameAlgorithm) {
                if (!c.algorithm().equals(pinnedRow.name())) {
                    continue;
                }
                byte[] pk = Base64.getDecoder().decode(c.publicKeyBase64());
                if (pk.length == pinnedBytes.length && Arrays.equals(pk, pinnedBytes)) {
                    withStanding.add(c);
                }
            }
            if (withStanding.isEmpty()) {
                return new SignatureResult(SignatureResult.INVALID,
                        "pinned " + pinnedRow.name() + " key does not match any signature in the envelope", keyId);
            }
            if (!SignatureRegistry.isRowImplemented(pinnedRow, implemented)) {
                return new SignatureResult(SignatureResult.UNVERIFIABLE,
                        "pinned key requires '" + pinnedRow.name() + "', which is not implemented in this runtime", keyId);
            }
            // design-v1.md §1.4 rule 5: the determining candidate — the first
            // verified candidate with standing (envelope order: top level, then
            // additional_signatures in order) — decides both `algorithm` and
            // `keyId`, not necessarily the top-level envelope's own key_id.
            PinCandidate determining = withStanding.get(0);
            return new SignatureResult(SignatureResult.VERIFIED, pinnedRow.name() + " signature verified (pinned key)",
                    determining.keyId(), pinnedRow.name(), pinnedRow.quantumSafe(), additionalField, null);
        }

        // D3 rule 5 (no pinned key): there is no "standing" concept without a
        // pin, so the determining candidate is always the top level.
        return new SignatureResult(SignatureResult.VERIFIED, topRow.name() + " signature verified (" + topVia + ")",
                keyId, topRow.name(), topRow.quantumSafe(), additionalField, null);
    }

    /** One other candidate, filtered down to what pinned-key standing needs (design-v1.md §1.4). */
    private record PinCandidate(String keyId, String algorithm, String publicKeyBase64) {
    }

    private static boolean verifiesAny(
            SignatureAlgorithmRow row, byte[] publicKey, byte[] signature, byte[][] messages, AlgorithmImplemented implemented) {
        for (byte[] m : messages) {
            Candidate candidate = new Candidate(row.name(), publicKey, signature);
            if (SignatureRegistry.verifyCandidate(SignatureRegistry.REGISTRY, candidate, m, implemented)) {
                return true;
            }
        }
        return false;
    }

    /**
     * Classify key bytes against the registry by exact encoding (design-v1.md
     * §1.4 Decision D3, rule 1): a raw 32-byte key is an {@code EdDSA} key, as
     * today's lenient decoder already treats it; any other length must match
     * some row's exact {@code spkiPrefixHex} + {@code publicKeyLen}. Used only
     * for the pinned key ({@code --trust-key}) — it is consumer configuration,
     * not attacker input, so it alone gets this carve-out.
     */
    private static SignatureAlgorithmRow classifyKeyRow(byte[] bytes) {
        if (bytes.length == 32) {
            return SignatureRegistry.findRow(SignatureRegistry.REGISTRY, "EdDSA");
        }
        for (SignatureAlgorithmRow row : SignatureRegistry.REGISTRY) {
            if (bytes.length == row.publicKeyLen() && hasSpkiPrefix(bytes, row.spkiPrefixHex())) {
                return row;
            }
        }
        return null;
    }

    private static boolean hasSpkiPrefix(byte[] bytes, String prefixHex) {
        byte[] prefix = HexFormat.of().parseHex(prefixHex);
        if (bytes.length < prefix.length) {
            return false;
        }
        for (int i = 0; i < prefix.length; i++) {
            if (bytes[i] != prefix[i]) {
                return false;
            }
        }
        return true;
    }

    // --- helpers (ported from src/verify.ts) ---

    /** Resolve a possibly-relative signature/key location against the manifest's source. */
    public static String resolveLocation(String base, String loc) {
        if (HTTP.matcher(loc).matches()) {
            return loc;
        }
        if (base != null && HTTP.matcher(base).matches()) {
            return java.net.URI.create(base).resolve(loc).toString();
        }
        if (base != null && !Path.of(loc).isAbsolute()) {
            Path parent = Path.of(base).getParent();
            return (parent != null ? parent.resolve(loc) : Path.of(loc)).toString();
        }
        return loc;
    }

    private static String readLocal(String location) throws IOException {
        if (HTTP.matcher(location).matches()) {
            throw new IOException("URL fetching requires a configured fetcher (use ManifestClient)");
        }
        return Files.readString(Path.of(location));
    }

    /** Load a key/signature location's text: inline material as-is, otherwise fetched/read —
     *  captured as a {@link LoadError} value, never thrown. */
    private static Object resolveText(String value, String base, TextFetcher fetch) {
        try {
            return looksInline(value) ? value : fetch.fetch(resolveLocation(base, value));
        } catch (Exception e) {
            return new LoadError(message(e));
        }
    }

    /** The telltale sizes (bytes) of inline key/signature material: the legacy
     *  32-byte raw (non-SPKI) ed25519 key carve-out, plus every registered
     *  row's {@code publicKeyLen}/{@code signatureLen} (design-v1.md §1.4:
     *  "looksInline ... gains the registered sizes from the table"). Derived
     *  from the registry itself rather than hardcoded, so a later port's row
     *  is picked up automatically instead of needing a hand-edit here. */
    private static final Set<Integer> INLINE_MATERIAL_SIZES = computeInlineMaterialSizes();

    private static Set<Integer> computeInlineMaterialSizes() {
        Set<Integer> sizes = new HashSet<>();
        sizes.add(32); // legacy carve-out: a bare ed25519 key with no SPKI wrapper
        for (SignatureAlgorithmRow row : SignatureRegistry.REGISTRY) {
            sizes.add(row.publicKeyLen());
            sizes.add(row.signatureLen());
        }
        return sizes;
    }

    /** Is this value inline key/signature material rather than a URL/path? */
    private static boolean looksInline(String value) {
        if (HTTP.matcher(value).matches()) {
            return false;
        }
        if (value.contains("-----BEGIN")) {
            return true;
        }
        byte[] bytes = decodeBytes(value);
        return bytes != null && INLINE_MATERIAL_SIZES.contains(bytes.length);
    }

    /** Decode key/signature material from PEM, hex, or base64. */
    private static byte[] decodeBytes(String material) {
        String s = material.trim();
        Matcher pem = PEM.matcher(s);
        if (pem.find()) {
            return tryBase64(pem.group(1).replaceAll("\\s+", ""));
        }
        String stripped = s.replaceAll("\\s+", "");
        if (HEX.matcher(s).matches() && stripped.length() % 2 == 0 && stripped.length() >= 64) {
            try {
                return HexFormat.of().parseHex(stripped);
            } catch (IllegalArgumentException e) {
                return null;
            }
        }
        if (B64.matcher(s).matches()) {
            return tryBase64(stripped);
        }
        return null;
    }

    private static byte[] tryBase64(String s) {
        try {
            return Base64.getDecoder().decode(s);
        } catch (IllegalArgumentException e) {
            return null;
        }
    }

    private static PublicKey importPublicKey(String material) throws Exception {
        byte[] bytes = decodeBytes(material);
        if (bytes == null) {
            throw new IllegalArgumentException("unrecognized public key encoding");
        }
        byte[] spki;
        if (bytes.length == 32) {
            spki = new byte[ED25519_SPKI_PREFIX.length + 32];
            System.arraycopy(ED25519_SPKI_PREFIX, 0, spki, 0, ED25519_SPKI_PREFIX.length);
            System.arraycopy(bytes, 0, spki, ED25519_SPKI_PREFIX.length, 32);
        } else {
            spki = bytes; // 44-byte DER SPKI (or PEM-decoded SPKI)
        }
        return KeyFactory.getInstance("Ed25519").generatePublic(new X509EncodedKeySpec(spki));
    }

    private static String message(Exception e) {
        String m = e.getMessage();
        return m != null ? m : e.getClass().getSimpleName();
    }
}
