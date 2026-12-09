package no.cantara.kcp.planner.verify;

/**
 * Everything {@link ManifestVerifier#verifyResolved} needs, already resolved
 * (or already failed to resolve) by the I/O layer ({@link ManifestVerifier#verify}).
 * Mirrors {@code ResolvedMaterial} in {@code src/verify.ts}
 * (pqc-design/design-v1.md §1.1).
 *
 * <p>This is the split's whole point: the pure core below takes only this record
 * plus the manifest text, so a conformance vector can drive it directly, with no
 * file I/O, no network calls, and no fetcher stub.</p>
 *
 * @param rawSignature  the signature file's raw text ({@code String}), or why it
 *                      could not be loaded ({@link LoadError}) — never {@code null}
 * @param declaredKey   {@code signing.public_key}, resolved to a {@code String} or a
 *                      {@link LoadError} — {@code null} when no declared key was
 *                      consulted (including when a key is pinned; see
 *                      {@link ManifestVerifier#verify})
 * @param pinnedKey     {@code --trust-key}, resolved to a {@code String} or a
 *                      {@link LoadError} — {@code null} when none was given
 * @param manifestKeyId {@code signing.key_id}, before any override from the
 *                      signature envelope's own {@code key_id}
 * @param schemeHint    {@code signing.scheme}, as a hint only — never used for dispatch
 */
public record ResolvedMaterial(
        Object rawSignature,
        Object declaredKey,
        Object pinnedKey,
        String manifestKeyId,
        String schemeHint) {
}
