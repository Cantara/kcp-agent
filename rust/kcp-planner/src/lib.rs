//! `kcp-planner` — a Rust port of the deterministic KCP planner (the LLM-free
//! core of [kcp-agent](https://github.com/Cantara/kcp-agent)).
//!
//! Given a task and a `knowledge.yaml`, [`plan`] produces an inspectable load
//! plan: which units to load and in what order, which to skip and exactly why,
//! how sub-manifests are selected, and what the whole thing costs. Pure — no
//! I/O, no model, no clock (the point-in-time is the injected `as_of`).
//!
//! The behavior is defined by the TypeScript reference implementation and pinned
//! by the shared conformance vectors (`vectors/*.json`); see the `conformance`
//! integration test. Two implementations that agree on every vector validate the
//! spec, not just the code.

pub mod assess;
pub mod budget;
#[cfg(feature = "network")]
pub mod client;
pub mod diff;
#[cfg(feature = "network")]
pub mod fetch;
#[cfg(feature = "network")]
pub mod follow;
pub mod format;
#[cfg(feature = "network")]
pub mod mcp;
pub mod json;
pub mod model;
pub mod plan_io;
pub mod planner;
#[cfg(feature = "network")]
pub mod replay;
#[cfg(feature = "network")]
pub mod session;
#[cfg(feature = "verify-ed25519")]
pub mod signature_envelope;
#[cfg(feature = "verify-mldsa")]
pub mod signature_mldsa;
pub mod signature_registry;
pub mod signature_requirement;
#[cfg(feature = "verify-mldsa")]
pub mod signature_selftest;
#[cfg(feature = "network")]
pub mod synthesize;
pub mod trace;
pub mod validate;
pub mod verify;
pub mod vectors;

pub use assess::{
    assess, extract_self_report, Aggregate, AssessInput, AssessOptions, ConfidenceEvaluator, ConfidenceSignal,
    ConfidenceVerdict, GroundUnit, SignalSource,
};
pub use diff::{diff_plans, PlanDiff};
#[cfg(feature = "network")]
pub use client::load_manifest_text;
#[cfg(feature = "network")]
pub use fetch::{guarded_fetch_text, is_private_address, FetchGuard};
#[cfg(feature = "network")]
pub use follow::{node_to_json, plan_tree, plans, FollowOptions, PlanNode};
#[cfg(feature = "network")]
pub use mcp::{handle_message, serve_mcp};
#[cfg(feature = "network")]
pub use session::dedupe_loaded;
#[cfg(feature = "network")]
pub use synthesize::{load_planned_units, LoadedUnit};
#[cfg(feature = "network")]
pub use replay::{replay_artifact, ReplayReport};
pub use format::{format_diff, format_plan, format_trace, format_validation, Colors};
pub use json::{plan_to_json, plan_to_value, trace_to_json, versioned};
pub use model::{parse_manifest, Manifest, Unit};
pub use plan_io::plan_from_artifact;
pub use planner::{evaluate_routing, plan, score_unit, terms, AgentPlan, PlanOptions, RoutingEvaluation, ScoreResult};
pub use trace::{trace, trace_outcome, DecisionTrace, GateName, TraceOutcome, GATE_ORDER};
pub use signature_requirement::SignatureRequirement;
pub use validate::{validate_location, validate_manifest, Finding, ValidationReport};
pub use verify::{verify_manifest_text, verify_manifest_text_trusted, AdditionalSignatureStatus, SignatureResult};
#[cfg(feature = "verify-ed25519")]
pub use verify::{verify_resolved, Loaded, ResolvedMaterial};
#[cfg(feature = "network")]
pub use verify::{verify_manifest_text_net, VerifyOptions};
pub use vectors::{outcome_of, run_vector, ConformanceVector, VectorOutcome};
