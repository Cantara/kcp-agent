/**
 * The deterministic KCP planner for the JVM — a Java port of the kcp-agent
 * reference core, validated against the shared conformance vectors.
 *
 * <p>{@link no.cantara.kcp.planner.KcpPlanner#plan} turns a {@code knowledge.yaml}
 * manifest and a task into an inspectable load plan. The core is pure computation:
 * no LLM, no I/O.</p>
 */
module no.cantara.kcp.planner {
    requires org.snakeyaml.engine.v2;
    requires java.net.http;
    // Port 4b (RFC-0033 §4, §12.3): Bouncy Castle lightweight API for the
    // ML-DSA-65-Ed25519 hybrid construction (Rfc10073MlDsaEd25519Construction
    // — the only class in this module that touches it). `static` because the
    // dependency is `<optional>true</optional>` in this module's own pom
    // (Q6, pqc-design/design-v1.md §3.2): a consumer that never adds
    // bcprov-jdk18on to ITS OWN module graph must still be able to resolve
    // this module without that module present at all, with the hybrid row
    // correctly, safely reported as "not implemented in this runtime"
    // (BouncyCastleAbsentConstructionTest proves this for real, with the jar
    // excluded from the classpath — not the module path — but the module
    // directive makes the same optionality explicit for a modular consumer).
    requires static org.bouncycastle.provider;

    exports no.cantara.kcp.planner;
    exports no.cantara.kcp.planner.model;
    exports no.cantara.kcp.planner.trace;
    exports no.cantara.kcp.planner.diff;
    exports no.cantara.kcp.planner.verify;
    exports no.cantara.kcp.planner.client;
    exports no.cantara.kcp.planner.json;
    exports no.cantara.kcp.planner.mcp;
    exports no.cantara.kcp.planner.validate;
    exports no.cantara.kcp.planner.content;
    exports no.cantara.kcp.planner.replay;
    exports no.cantara.kcp.planner.assess;
}
