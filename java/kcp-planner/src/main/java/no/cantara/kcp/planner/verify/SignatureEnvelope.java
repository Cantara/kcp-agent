package no.cantara.kcp.planner.verify;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Strict signature envelope parsing — a Java port of {@code
 * src/signature-envelope.ts} (pqc-design/design-v1.md §1.2, §1.6 "Port 2";
 * §1.7 "Java specifics": "a small strict JSON reader in the module", JDK-only,
 * the way the main repo's {@code KcpSignatureEnvelope.java} is). This is the
 * REGISTRY profile's own parser: RFC-0032 §3.3 (strict parsing of the top-level
 * envelope) and §6.2 (shape rules for {@code additional_signatures}). It is a
 * pure function of raw bytes to a well-typed envelope or a precise reason the
 * bytes are malformed — no I/O, no cryptography, no registry lookups beyond
 * what {@link #classifyProfile} needs to decide routing.
 *
 * <p>{@code ManifestVerifier}'s own LEGACY parsing (today's SnakeYAML-based,
 * "starts with {" check) is untouched and does not call anything here.</p>
 *
 * <p>Why this needs its own recursive-descent reader instead of a general
 * JSON/YAML library: RFC-0032 §3.3 rule 5 requires rejecting a JSON object
 * that repeats a member name, and rule 3 requires rejecting trailing content
 * after the value — neither SnakeYAML (used only by LEGACY) nor a typical
 * lenient JSON library distinguishes "repeated member" from "fine" the way
 * {@link #classifyProfile}'s own lenient parse must (last occurrence wins,
 * exactly as {@code JSON.parse} does), while the strict parser below must
 * instead detect and reject the duplicate outright. One hand-rolled reader
 * that preserves every member occurrence (an ordered list, not a
 * de-duplicating map) serves both: duplicate detection is a simple scan over
 * it, and {@link #classifyProfile} folds it into a last-wins map itself.</p>
 */
public final class SignatureEnvelope {

    private SignatureEnvelope() {
    }

    // ── a minimal JSON value tree that preserves duplicate object members ──────

    /** A parsed JSON value. Object members are an ORDERED LIST (not a map), so
     *  a repeated member name is detectable rather than silently collapsed. */
    static final class JsonNode {
        enum Kind { OBJECT, ARRAY, STRING, NUMBER, BOOLEAN, NULL }

        final Kind kind;
        final List<Map.Entry<String, JsonNode>> members; // OBJECT only
        final List<JsonNode> items; // ARRAY only
        final String stringValue; // STRING only
        final boolean booleanValue; // BOOLEAN only

        private JsonNode(Kind kind, List<Map.Entry<String, JsonNode>> members, List<JsonNode> items,
                String stringValue, boolean booleanValue) {
            this.kind = kind;
            this.members = members;
            this.items = items;
            this.stringValue = stringValue;
            this.booleanValue = booleanValue;
        }

        static JsonNode object(List<Map.Entry<String, JsonNode>> members) {
            return new JsonNode(Kind.OBJECT, members, null, null, false);
        }

        static JsonNode array(List<JsonNode> items) {
            return new JsonNode(Kind.ARRAY, null, items, null, false);
        }

        static JsonNode string(String s) {
            return new JsonNode(Kind.STRING, null, null, s, false);
        }

        static JsonNode number() {
            return new JsonNode(Kind.NUMBER, null, null, null, false);
        }

        static JsonNode bool(boolean b) {
            return new JsonNode(Kind.BOOLEAN, null, null, null, b);
        }

        static JsonNode nul() {
            return new JsonNode(Kind.NULL, null, null, null, false);
        }
    }

    /** Thrown by {@link #parseJsonDocument} on any grammar violation. Never escapes this class. */
    static final class JsonSyntaxException extends RuntimeException {
        JsonSyntaxException(String message) {
            super(message);
        }
    }

    /**
     * RFC 8259 grammar, by hand: duplicate object members are preserved (not
     * merged) so the caller can detect them; whitespace is exactly RFC 8259's
     * four characters; no comments, no trailing commas, no bare top-level
     * scalars-with-garbage-after. Throws {@link JsonSyntaxException} on any
     * violation.
     */
    static JsonNode parseJsonDocument(String text) {
        return new JsonReader(text).parseDocument();
    }

    private static final class JsonReader {
        private final String text;
        private final int n;
        private int i = 0;

        JsonReader(String text) {
            this.text = text;
            this.n = text.length();
        }

        JsonNode parseDocument() {
            JsonNode value = parseValue();
            skipWs();
            if (i != n) {
                fail("trailing content after the JSON value");
            }
            return value;
        }

        private JsonNode parseValue() {
            skipWs();
            if (i >= n) {
                fail("unexpected end of input");
            }
            char c = text.charAt(i);
            if (c == '{') {
                return parseObject();
            }
            if (c == '[') {
                return parseArray();
            }
            if (c == '"') {
                return JsonNode.string(parseString());
            }
            if (c == 't') {
                expectLiteral("true");
                return JsonNode.bool(true);
            }
            if (c == 'f') {
                expectLiteral("false");
                return JsonNode.bool(false);
            }
            if (c == 'n') {
                expectLiteral("null");
                return JsonNode.nul();
            }
            if (c == '-' || (c >= '0' && c <= '9')) {
                return parseNumber();
            }
            fail("unexpected character '" + c + "'");
            throw new AssertionError("unreachable");
        }

        private void expectLiteral(String lit) {
            if (!text.regionMatches(i, lit, 0, lit.length())) {
                fail("expected '" + lit + "'");
            }
            i += lit.length();
        }

        private JsonNode parseObject() {
            i++; // '{'
            List<Map.Entry<String, JsonNode>> members = new ArrayList<>();
            skipWs();
            if (i < n && text.charAt(i) == '}') {
                i++;
                return JsonNode.object(members);
            }
            for (;;) {
                skipWs();
                if (i >= n || text.charAt(i) != '"') {
                    fail("expected a string member name");
                }
                String key = parseString();
                skipWs();
                if (i >= n || text.charAt(i) != ':') {
                    fail("expected ':'");
                }
                i++;
                JsonNode value = parseValue();
                members.add(Map.entry(key, value));
                skipWs();
                if (i < n && text.charAt(i) == ',') {
                    i++;
                    continue;
                }
                if (i < n && text.charAt(i) == '}') {
                    i++;
                    break;
                }
                fail("expected ',' or '}'");
            }
            return JsonNode.object(members);
        }

        private JsonNode parseArray() {
            i++; // '['
            List<JsonNode> items = new ArrayList<>();
            skipWs();
            if (i < n && text.charAt(i) == ']') {
                i++;
                return JsonNode.array(items);
            }
            for (;;) {
                items.add(parseValue());
                skipWs();
                if (i < n && text.charAt(i) == ',') {
                    i++;
                    continue;
                }
                if (i < n && text.charAt(i) == ']') {
                    i++;
                    break;
                }
                fail("expected ',' or ']'");
            }
            return JsonNode.array(items);
        }

        private String parseString() {
            i++; // opening quote
            StringBuilder out = new StringBuilder();
            for (;;) {
                if (i >= n) {
                    fail("unterminated string");
                }
                char c = text.charAt(i);
                if (c == '"') {
                    i++;
                    break;
                }
                if (c == '\\') {
                    i++;
                    if (i >= n) {
                        fail("unterminated escape");
                    }
                    char e = text.charAt(i);
                    switch (e) {
                        case '"' -> out.append('"');
                        case '\\' -> out.append('\\');
                        case '/' -> out.append('/');
                        case 'b' -> out.append('\b');
                        case 'f' -> out.append('\f');
                        case 'n' -> out.append('\n');
                        case 'r' -> out.append('\r');
                        case 't' -> out.append('\t');
                        case 'u' -> {
                            if (i + 4 >= n) {
                                fail("invalid unicode escape");
                            }
                            String hex = text.substring(i + 1, i + 5);
                            if (!hex.matches("[0-9a-fA-F]{4}")) {
                                fail("invalid unicode escape");
                            }
                            out.append((char) Integer.parseInt(hex, 16));
                            i += 4;
                        }
                        default -> fail("invalid escape '\\" + e + "'");
                    }
                    i++;
                } else if (c < 0x20) {
                    fail("unescaped control character in string");
                } else {
                    out.append(c);
                    i++;
                }
            }
            return out.toString();
        }

        private JsonNode parseNumber() {
            if (text.charAt(i) == '-') {
                i++;
            }
            if (i < n && text.charAt(i) == '0') {
                i++;
            } else {
                if (i >= n || !(text.charAt(i) >= '1' && text.charAt(i) <= '9')) {
                    fail("invalid number");
                }
                while (i < n && Character.isDigit(text.charAt(i))) {
                    i++;
                }
            }
            if (i < n && text.charAt(i) == '.') {
                i++;
                if (i >= n || !Character.isDigit(text.charAt(i))) {
                    fail("invalid number");
                }
                while (i < n && Character.isDigit(text.charAt(i))) {
                    i++;
                }
            }
            if (i < n && (text.charAt(i) == 'e' || text.charAt(i) == 'E')) {
                i++;
                if (i < n && (text.charAt(i) == '+' || text.charAt(i) == '-')) {
                    i++;
                }
                if (i >= n || !Character.isDigit(text.charAt(i))) {
                    fail("invalid number");
                }
                while (i < n && Character.isDigit(text.charAt(i))) {
                    i++;
                }
            }
            return JsonNode.number();
        }

        private void skipWs() {
            while (i < n && isWs(text.charAt(i))) {
                i++;
            }
        }

        private static boolean isWs(char c) {
            return c == ' ' || c == '\t' || c == '\n' || c == '\r';
        }

        private void fail(String msg) {
            throw new JsonSyntaxException(msg + " at position " + i);
        }
    }

    private static boolean hasDuplicateKeys(JsonNode obj) {
        Set<String> seen = new HashSet<>();
        for (Map.Entry<String, JsonNode> m : obj.members) {
            if (!seen.add(m.getKey())) {
                return true;
            }
        }
        return false;
    }

    private static JsonNode objectGet(JsonNode obj, String key) {
        for (Map.Entry<String, JsonNode> m : obj.members) {
            if (m.getKey().equals(key)) {
                return m.getValue();
            }
        }
        return null;
    }

    /**
     * RFC-0032 §3.3 rule 7's own test, applied verbatim: decode, re-encode, and
     * require byte-for-byte identity with the original string. This rejects
     * whitespace, the URL-safe alphabet, missing padding, and trailing garbage
     * without needing a separate alphabet regex.
     */
    public static boolean isCanonicalBase64(String s) {
        try {
            byte[] decoded = Base64.getDecoder().decode(s);
            return Base64.getEncoder().encodeToString(decoded).equals(s);
        } catch (IllegalArgumentException e) {
            return false;
        }
    }

    // ── the envelope shape ──────────────────────────────────────────────────────

    /** One element of {@code additional_signatures} (RFC-0032 §6.2). */
    public record AdditionalSignatureEntry(String keyId, String algorithm, String publicKey, String signature) {
    }

    /** A strictly-parsed, well-formed signature envelope (RFC-0032 §3.3, §6.2). */
    public record ParsedEnvelope(
            String keyId,
            String algorithm,
            String publicKey,
            String signature,
            List<AdditionalSignatureEntry> additionalSignatures) {
    }

    /** The result of {@link #parseEnvelopeStrict}: either a well-formed envelope, or the first violated rule. */
    public record EnvelopeParseResult(boolean ok, ParsedEnvelope envelope, String reason) {
        static EnvelopeParseResult ok(ParsedEnvelope envelope) {
            return new EnvelopeParseResult(true, envelope, null);
        }

        static EnvelopeParseResult fail(String reason) {
            return new EnvelopeParseResult(false, null, reason);
        }
    }

    private static final int MAX_ENVELOPE_BYTES = 65536;

    /**
     * Strict parse of a {@code <manifest>.sig} file's raw bytes (RFC-0032 §3.3,
     * §6.2). Never throws: every violation is returned as a failed {@link
     * EnvelopeParseResult}.
     */
    public static EnvelopeParseResult parseEnvelopeStrict(byte[] bytes) {
        if (bytes.length > MAX_ENVELOPE_BYTES) {
            return EnvelopeParseResult.fail(
                    "RFC-0032 §3.3 rule 1: envelope is " + bytes.length + " bytes, larger than " + MAX_ENVELOPE_BYTES);
        }
        if (bytes.length >= 3
                && (bytes[0] & 0xFF) == 0xEF
                && (bytes[1] & 0xFF) == 0xBB
                && (bytes[2] & 0xFF) == 0xBF) {
            return EnvelopeParseResult.fail("RFC-0032 §3.3 rule 2: starts with a UTF-8 byte order mark");
        }

        String text;
        try {
            CharsetDecoder decoder = StandardCharsets.UTF_8.newDecoder()
                    .onMalformedInput(CodingErrorAction.REPORT)
                    .onUnmappableCharacter(CodingErrorAction.REPORT);
            text = decoder.decode(ByteBuffer.wrap(bytes)).toString();
        } catch (CharacterCodingException e) {
            return EnvelopeParseResult.fail("RFC-0032 §3.3 rule 2: not valid UTF-8");
        }
        // Defensive, in addition to the byte-level check above: a BOM that
        // reaches here as a decoded code point is still rejected.
        if (!text.isEmpty() && text.codePointAt(0) == 0xFEFF) {
            return EnvelopeParseResult.fail("RFC-0032 §3.3 rule 2: starts with a UTF-8 byte order mark");
        }

        JsonNode root;
        try {
            root = parseJsonDocument(text);
        } catch (JsonSyntaxException e) {
            return EnvelopeParseResult.fail("RFC-0032 §3.3 rule 3: not exactly one JSON value (" + e.getMessage() + ")");
        }
        if (root.kind != JsonNode.Kind.OBJECT) {
            return EnvelopeParseResult.fail("RFC-0032 §3.3 rule 4: the JSON value is not an object");
        }
        if (hasDuplicateKeys(root)) {
            return EnvelopeParseResult.fail("RFC-0032 §3.3 rule 5: a member name appears twice");
        }

        JsonNode keyIdV = objectGet(root, "key_id");
        JsonNode algorithmV = objectGet(root, "algorithm");
        JsonNode publicKeyV = objectGet(root, "public_key");
        JsonNode signatureV = objectGet(root, "signature");

        if (keyIdV == null || keyIdV.kind != JsonNode.Kind.STRING || keyIdV.stringValue.isEmpty()) {
            return EnvelopeParseResult.fail("RFC-0032 §3.3 rule 6: key_id is absent, not a string, or empty");
        }
        if (algorithmV == null || algorithmV.kind != JsonNode.Kind.STRING) {
            return EnvelopeParseResult.fail("RFC-0032 §3.3 rule 6: algorithm is absent or not a string");
        }
        if (publicKeyV == null || publicKeyV.kind != JsonNode.Kind.STRING) {
            return EnvelopeParseResult.fail("RFC-0032 §3.3 rule 6: public_key is absent or not a string");
        }
        if (signatureV == null || signatureV.kind != JsonNode.Kind.STRING) {
            return EnvelopeParseResult.fail("RFC-0032 §3.3 rule 6: signature is absent or not a string");
        }
        if (!isCanonicalBase64(publicKeyV.stringValue)) {
            return EnvelopeParseResult.fail("RFC-0032 §3.3 rule 7: public_key is not canonical base64");
        }
        if (!isCanonicalBase64(signatureV.stringValue)) {
            return EnvelopeParseResult.fail("RFC-0032 §3.3 rule 7: signature is not canonical base64");
        }

        List<AdditionalSignatureEntry> additional = new ArrayList<>();
        JsonNode additionalV = objectGet(root, "additional_signatures");
        if (additionalV != null) {
            // RFC-0032 §6.2, closing sentence: an empty array is permitted and is
            // the same as an absent member, so it skips every §6.2 shape rule.
            boolean isEmptyArray = additionalV.kind == JsonNode.Kind.ARRAY && additionalV.items.isEmpty();
            if (!isEmptyArray) {
                if (!"EdDSA".equals(algorithmV.stringValue)) {
                    return EnvelopeParseResult.fail(
                            "RFC-0032 §6.2 rule 1: additional_signatures present under a non-EdDSA top-level algorithm");
                }
                if (additionalV.kind != JsonNode.Kind.ARRAY) {
                    return EnvelopeParseResult.fail("RFC-0032 §6.2 rule 2: additional_signatures is not an array");
                }
                if (additionalV.items.size() > 4) {
                    return EnvelopeParseResult.fail("RFC-0032 §6.2 rule 2: additional_signatures has more than 4 elements");
                }
                Set<String> allowed = Set.of("key_id", "algorithm", "public_key", "signature");
                for (JsonNode item : additionalV.items) {
                    if (item.kind != JsonNode.Kind.OBJECT) {
                        return EnvelopeParseResult.fail("RFC-0032 §6.2 rule 3: an additional_signatures element is not a JSON object");
                    }
                    if (hasDuplicateKeys(item)) {
                        return EnvelopeParseResult.fail("RFC-0032 §6.2 rule 5: an additional_signatures element has a duplicate member name");
                    }
                    for (Map.Entry<String, JsonNode> m : item.members) {
                        if (!allowed.contains(m.getKey())) {
                            return EnvelopeParseResult.fail(
                                    "RFC-0032 §6.2 rule 4: an additional_signatures element has a member other than key_id/algorithm/public_key/signature ('"
                                            + m.getKey() + "')");
                        }
                    }
                    JsonNode eKeyId = objectGet(item, "key_id");
                    JsonNode eAlgorithm = objectGet(item, "algorithm");
                    JsonNode ePublicKey = objectGet(item, "public_key");
                    JsonNode eSignature = objectGet(item, "signature");
                    if (eKeyId == null || eAlgorithm == null || ePublicKey == null || eSignature == null) {
                        return EnvelopeParseResult.fail("RFC-0032 §6.2 rule 4: an additional_signatures element is missing a required member");
                    }
                    if (eKeyId.kind != JsonNode.Kind.STRING
                            || eAlgorithm.kind != JsonNode.Kind.STRING
                            || ePublicKey.kind != JsonNode.Kind.STRING
                            || eSignature.kind != JsonNode.Kind.STRING) {
                        return EnvelopeParseResult.fail("RFC-0032 §6.2 rule 4: an additional_signatures element member is not a string");
                    }
                    if (eKeyId.stringValue.isEmpty()) {
                        return EnvelopeParseResult.fail("RFC-0032 §6.2 rule 5: an additional_signatures element has an empty key_id");
                    }
                    if (!isCanonicalBase64(ePublicKey.stringValue)) {
                        return EnvelopeParseResult.fail("RFC-0032 §6.2 rule 5: an additional_signatures element's public_key is not canonical base64");
                    }
                    if (!isCanonicalBase64(eSignature.stringValue)) {
                        return EnvelopeParseResult.fail("RFC-0032 §6.2 rule 5: an additional_signatures element's signature is not canonical base64");
                    }
                    additional.add(new AdditionalSignatureEntry(
                            eKeyId.stringValue, eAlgorithm.stringValue, ePublicKey.stringValue, eSignature.stringValue));
                }
            }
        }

        return EnvelopeParseResult.ok(new ParsedEnvelope(
                keyIdV.stringValue, algorithmV.stringValue, publicKeyV.stringValue, signatureV.stringValue, additional));
    }

    // ── LEGACY vs REGISTRY routing (design-v1.md §1.2, Decision D1) ────────────

    public enum EnvelopeProfile { LEGACY, REGISTRY }

    private static final Pattern LEGACY_ALGORITHM_PATTERN = Pattern.compile("^(ed25519|eddsa)$", Pattern.CASE_INSENSITIVE);

    /**
     * Decide which profile governs a signature file's raw text, per
     * design-v1.md §1.2:
     *
     * <pre>
     *   not a JSON object                                    -&gt; LEGACY
     *   JSON object, `additional_signatures` member present   -&gt; REGISTRY
     *   JSON object, algorithm absent or /^(ed25519|eddsa)$/i -&gt; LEGACY
     *   JSON object, algorithm present and a registered name  -&gt; REGISTRY
     *   anything else (an unregistered, non-legacy algorithm) -&gt; LEGACY
     * </pre>
     *
     * <p>This uses a LENIENT parse — the same "is this even JSON" test LEGACY
     * has always applied — never {@link #parseEnvelopeStrict}, so the decision
     * can be made before deciding whether the envelope is well-formed. Member
     * presence/value is resolved last-occurrence-wins (folded into a {@code
     * LinkedHashMap} here), exactly matching the standard JSON object
     * semantics {@code JSON.parse} gives the TypeScript reference — never
     * {@link #parseEnvelopeStrict}'s own first-match {@code objectGet}, whose
     * callers only ever reach it after duplicates have already been rejected.</p>
     *
     * <p>GRACE PERIOD (design-v1.md "grace period" decision, 2026-12-09): the
     * second case above matches the one and only registered legacy-shaped name,
     * {@code EdDSA}, case-insensitively — not just the pre-RFC-0032 lowercase
     * spellings it was written for. So an ordinary, single-signature envelope
     * with {@code algorithm: "EdDSA"} (today's exact, common shape) and no
     * {@code additional_signatures} is still routed to LEGACY by this function;
     * {@link #parseEnvelopeStrict} still never runs as part of classification
     * or of LEGACY's own status/detail logic. What the grace period adds
     * ({@code ManifestVerifier}'s LEGACY profile, not this function): every
     * envelope LEGACY accepts this way is now ALSO run through RFC-0032 §3.3's
     * strict rules, via {@link #gracePeriodWarningsFor} below. A violation
     * never changes the result while {@link #gracePeriodActive} is {@code
     * true} (today, unconditionally); it is surfaced as an additive {@code
     * SignatureResult.warnings} entry instead.</p>
     */
    public static EnvelopeProfile classifyProfile(String rawSignatureText) {
        JsonNode value;
        try {
            value = parseJsonDocument(rawSignatureText);
        } catch (JsonSyntaxException e) {
            return EnvelopeProfile.LEGACY; // not a JSON object -> raw signature file
        }
        if (value.kind != JsonNode.Kind.OBJECT) {
            return EnvelopeProfile.LEGACY;
        }
        Map<String, JsonNode> flat = new LinkedHashMap<>();
        for (Map.Entry<String, JsonNode> m : value.members) {
            flat.put(m.getKey(), m.getValue()); // later occurrence wins, as JSON.parse's object literal would
        }
        if (flat.containsKey("additional_signatures")) {
            return EnvelopeProfile.REGISTRY;
        }
        JsonNode algV = flat.get("algorithm");
        if (algV == null || algV.kind != JsonNode.Kind.STRING) {
            return EnvelopeProfile.LEGACY; // absent, JSON null, or a non-string value
        }
        if (LEGACY_ALGORITHM_PATTERN.matcher(algV.stringValue).matches()) {
            return EnvelopeProfile.LEGACY;
        }
        if (SignatureRegistry.findRow(SignatureRegistry.REGISTRY, algV.stringValue) != null) {
            return EnvelopeProfile.REGISTRY;
        }
        return EnvelopeProfile.LEGACY;
    }

    // ── RFC-0032 §3.3 grace period (design-v1.md "grace period" decision, 2026-12-09) ──

    /**
     * The kcp-agent version at which the grace period ends and a strict-rule
     * violation on an ordinary EdDSA envelope starts reporting {@code invalid}
     * instead of {@code verified} with a warning.
     *
     * <p>TODO(release planning): set this to the actual version this grace
     * period ends in. No version has been decided yet — this is a placeholder
     * marking that a decision is pending, not a committed target. Whoever sets
     * a real value here should also make {@link #gracePeriodActive} compare it
     * against the running version instead of returning {@code true}
     * unconditionally.</p>
     */
    public static final String GRACE_PERIOD_ENDS_IN_VERSION = "a future kcp-agent version (target not yet decided)";

    /**
     * The grace-period gate: {@code true} for as long as the grace period is
     * active. Kept as its own method (rather than inlining {@code true} at
     * each call site) so that future change is one-line and easy to find.
     */
    public static boolean gracePeriodActive() {
        return true;
    }

    /**
     * Evaluate RFC-0032 §3.3/§6.2 strict parsing against an envelope that
     * {@link #classifyProfile} still routes to LEGACY, for the grace-period
     * warning only — never for classification or for LEGACY's own
     * status/detail.
     *
     * <p>Returns {@code null} when there is nothing to warn about: the text is
     * not a JSON object at all (a raw signature file), the envelope is
     * strict-clean, or the grace period's gate is off. Otherwise returns
     * exactly one warning string, naming the first rule {@link
     * #parseEnvelopeStrict} finds violated and {@link
     * #GRACE_PERIOD_ENDS_IN_VERSION}.</p>
     */
    public static List<String> gracePeriodWarningsFor(String rawSignatureText) {
        if (!gracePeriodActive()) {
            return null;
        }
        JsonNode value;
        try {
            value = parseJsonDocument(rawSignatureText);
        } catch (JsonSyntaxException e) {
            return null; // not JSON at all -> a raw signature file, no envelope to evaluate
        }
        if (value.kind != JsonNode.Kind.OBJECT) {
            return null;
        }
        EnvelopeParseResult result = parseEnvelopeStrict(rawSignatureText.getBytes(StandardCharsets.UTF_8));
        if (result.ok()) {
            return null;
        }
        return List.of(result.reason() + " — will be rejected as malformed starting " + GRACE_PERIOD_ENDS_IN_VERSION);
    }
}
