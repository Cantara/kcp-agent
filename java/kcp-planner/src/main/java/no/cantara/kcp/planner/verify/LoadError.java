package no.cantara.kcp.planner.verify;

/**
 * An I/O failure, carried as data instead of thrown, so the pure verification
 * core ({@link ManifestVerifier#verifyResolved}) can decide fallback/fail-closed
 * behavior without catching exceptions itself. Mirrors {@code LoadError} in
 * {@code src/verify.ts}.
 *
 * <p>A {@link ResolvedMaterial} field that is a successfully loaded string is
 * carried as a plain {@code String}; one that failed to load is a {@code
 * LoadError} instead — Java has no {@code string | LoadError} union type, so
 * this mirrors the TypeScript shape by hand, the same way {@code isLoadError}
 * there does with {@code instanceof}.</p>
 *
 * @param error a human-readable description of why the location could not be loaded
 */
public record LoadError(String error) {
}
