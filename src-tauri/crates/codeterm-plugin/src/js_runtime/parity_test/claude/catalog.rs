//! One manifest seed, two runtimes: the bundled JS plugin and the native
//! provider must expose the identical Claude alias catalog, at seed and after
//! a genuine live contribution. Hermetic: no user file reads/writes, no
//! process-global `claude` overlay.

use super::*;

mod restricted_runtime_errors {
    use crate::js_runtime::vm::{call_runtime_hook, PluginVm};
    use serde_json::{json, Value};
    use std::time::{Duration, Instant};

    fn claude_bundle_vm() -> PluginVm {
        PluginVm::from_source_with(
            "claude",
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/../../../plugins/provider-claude/plugin.js"
            ))
            .into(),
            Some(
                include_str!(concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/../../../plugins/provider-claude/plugin.json"
                ))
                .into(),
            ),
        )
        .unwrap()
    }

    #[test]
    fn claude_bundle_refused_submit_preserves_prewrite_proof_in_restricted_host() {
        for model in ["claude-opus-5-6", "unlisted-model"] {
            let vm = claude_bundle_vm();
            let step = call_runtime_hook::<Value>(&vm, "runtimeResponse", &[
                json!({"tabId":"tab","threadId":"thread","activeTurnId":"turn","settings":{"model":model}}),
                json!({"kind":"submitTurn","threadId":"thread","activeTurnId":"turn","sendId":"send",
                    "input":{"text":"opaque","attachments":[]},"settings":{"model":model}}),
                Value::Null,
                json!({"kind":"error","error":{"code":-32096,"message":"opaque refusal"}}),
            ], Instant::now() + Duration::from_secs(60)).unwrap();
            assert_eq!(step["kind"], "refused");
            assert_eq!(step["reason"]["code"], "provider_refused");
            assert_eq!(step["beforeAcceptance"], true);
            let message = step["reason"]["message"].as_str().unwrap();
            if model == "unlisted-model" {
                assert_eq!(message, "opaque refusal");
            } else {
                assert!(message.starts_with("opaque refusal\n"));
                assert!(message.contains("2.1.354"));
            }
        }
    }

    #[test]
    fn claude_bundle_error_frames_remain_visible_in_restricted_host() {
        for model in ["claude-opus-5-6", "unlisted-model"] {
            for method in ["turn/completed", "error"] {
                let vm = claude_bundle_vm();
                let reduction = call_runtime_hook::<Value>(
                    &vm,
                    "runtimeReduce",
                    &[
                        json!({"tabId":"tab","threadId":"thread","settings":{"model":model}}),
                        Value::Null,
                        json!([{"kind":"notification","method":method,"params":{
                        "threadId":"thread","turnId":"turn","status":"failed",
                        "error":"opaque refusal","message":"opaque refusal"}}]),
                    ],
                    Instant::now() + Duration::from_secs(60),
                )
                .unwrap();
                let events = reduction["events"].as_array().unwrap();
                assert!(events.iter().any(|event| event["kind"] == "chatItem"
                    && event["item"]["content"]
                        .as_str()
                        .is_some_and(|text| text.starts_with("opaque refusal"))));
            }
        }
    }
}

fn manifest_expectation() -> (Vec<ModelInfo>, Option<String>) {
    let manifest_path = workspace_plugins_root()
        .join("provider-claude")
        .join("plugin.json");
    let manifest: crate::js_runtime::PluginManifest =
        serde_json::from_str(&std::fs::read_to_string(&manifest_path).expect("read manifest"))
            .expect("bundled Claude manifest parses");
    (
        manifest.models.iter().map(ModelInfo::from).collect(),
        manifest.default_model,
    )
}

#[test]
fn saved_model_and_dated_release_declarations_have_native_js_parity() {
    assert!(require_plugins().is_some(), "bundled plugin is required");
    let (native, js) = pair();
    let native = native.model_catalogue_capability();
    let js = js.model_catalogue_capability();
    assert_eq!(native, js);
    let families = native.identity_families.as_ref().unwrap();
    assert_eq!(families.len(), 4);
    let family = families
        .iter()
        .find(|family| family.alias == "opus")
        .unwrap();
    assert_eq!(
        family.request_model_id("claude-opus-5", &[]).as_deref(),
        Some("claude-opus-5")
    );
    assert!(family.observed_matches("claude-opus-5-6", "claude-opus-5-6-20261221"));
    assert!(!family.observed_matches("claude-opus-5-6-20261221", "claude-opus-5-6"));
    for family in families {
        for version in ["5", "5.5"] {
            let label = format!("Claude {} {version}", family.display_name);
            assert_eq!(
                family.resolve_model_request(&label, &[]).unwrap().id,
                family.alias
            );
        }
    }
}

#[test]
fn claude_manifest_catalog_is_identical_for_native_and_js_without_credentials() {
    if require_plugins().is_none() {
        return;
    }
    let (raw_models, manifest_default) = manifest_expectation();
    let manifest_models = capability_models(raw_models.clone());

    // Registration-level parity: both runtimes seed from the ONE bundled
    // manifest, so a drifted mirrored vector fails against the file itself.
    let native_seed = crate::agent_claude::provider::manifest_defaults();
    assert_eq!(
        native_seed.models, manifest_models,
        "native seed must be the bundled manifest, not a duplicated literal vector"
    );
    assert_eq!(native_seed.default, manifest_default);
    assert!(
        native_seed
            .models
            .iter()
            .filter(|model| model.id != "fable")
            .all(|model| model.available.is_none()),
        "unversioned aliases keep unknown static availability"
    );
    assert_ne!(
        native_seed
            .models
            .iter()
            .find(|model| model.id == "fable")
            .and_then(|model| model.available),
        Some(true),
        "the version-gated alias's static seed must not claim availability ahead of discovery, \
         in either manifest-backed seed; failing closed is the dynamic CLI-version gate's job"
    );

    let (native, js) = pair();
    let js_seed: Vec<ModelInfo> = js.manifest().models.iter().map(ModelInfo::from).collect();
    assert_eq!(
        js_seed, raw_models,
        "JS seed must be the bundled manifest, not a duplicated literal vector"
    );
    assert_eq!(js.manifest().default_model, manifest_default);

    // Resolved-path parity through the real providers: overrides/live state hit
    // both readers identically, so equality is unconditional and touch-free.
    assert_eq!(
        native.available_models(),
        js.available_models(),
        "native and JS must agree field-for-field on the resolved catalog"
    );
    assert_eq!(native.default_model(), js.default_model());

    // Genuine live contribution under a fixture id: both runtimes must see one
    // identical result without overlaying the process-global `claude` entry.
    let _cleanup = FixtureCacheCleanup;
    let fixture_js = claude_js_under_fixture_id();
    let fixture_native = FixtureNativeReader;
    assert_eq!(fixture_js.available_models(), manifest_models);
    assert_eq!(fixture_native.available_models(), manifest_models);

    let live: Vec<ModelInfo> = manifest_models
        .iter()
        .map(|m| ModelInfo {
            available: Some(true),
            availability: None,
            ..m.clone()
        })
        .collect();
    crate::model_catalog::put_live(LIVE_FIXTURE_ID, live.clone(), manifest_default.clone());

    assert_eq!(fixture_native.available_models(), live);
    assert_eq!(fixture_js.available_models(), live);
    assert_eq!(fixture_native.default_model(), manifest_default);
    assert_eq!(fixture_js.default_model(), manifest_default);
}

const LIVE_FIXTURE_ID: &str = "claude-catalog-live-parity-fixture";

fn capability_models(models: Vec<ModelInfo>) -> Vec<ModelInfo> {
    let data: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(
            workspace_plugins_root().join("provider-claude/model-capabilities.json"),
        )
        .unwrap(),
    )
    .unwrap();
    models
        .into_iter()
        .map(|mut model| {
            if let Some(key) = data["models"][&model.id].as_str() {
                let profile = &data["profiles"][key];
                model.reasoning_efforts = Some(
                    ["low", "medium", "high", "xhigh", "max"]
                        .into_iter()
                        .filter(|id| profile["efforts"][*id].is_string())
                        .map(|id| crate::provider::ReasoningEffortInfo {
                            id: id.into(),
                            display_name: id.into(),
                            description: None,
                        })
                        .collect(),
                );
                model.default_reasoning_effort =
                    profile["defaultEffort"].as_str().map(str::to_owned);
            }
            model
        })
        .collect()
}

#[test]
fn parity_claude_model_capabilities_effort_and_compact_window() {
    if require_plugins().is_none() {
        return;
    }
    let (native, js) = pair();
    for model in [
        None,
        Some("haiku"),
        Some("sonnet"),
        Some("opus[1m]"),
        Some("claude-opus-4-7"),
        Some("unknown"),
    ] {
        for effort in ["", "low", "high", "xhigh", "max"] {
            assert_eq!(
                native.reasoning_effort_launch_args_for_model(model, effort),
                js.reasoning_effort_launch_args_for_model(model, effort)
            );
        }
    }
    for model in ["sonnet", "opus[1m]", "fable[1m]", "unknown"] {
        for enabled in [false, true] {
            let mut params = crate::provider::AgentResumeParams {
                session_id: "fixture".into(),
                skip_permissions: false,
                system_prompt: None,
                args: vec!["--model".into(), model.into()],
                ..Default::default()
            };
            if enabled {
                params.args.push("--codeterm-model-capabilities".into());
            }
            assert_eq!(
                super::context::settings_command(|| native
                    .build_resume_command_with_context(&params)
                    .unwrap()),
                super::context::settings_command(|| js
                    .build_resume_command_with_context(&params)
                    .unwrap())
            );
        }
    }
}

/// Removes the fixture's cache artifact even when the test panics.
struct FixtureCacheCleanup;

impl Drop for FixtureCacheCleanup {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(
            crate::model_catalog::models_dir().join(format!("{LIVE_FIXTURE_ID}.cache.json")),
        );
    }
}

/// The real Claude plugin.js under a fixture manifest id, so the live leg
/// never overlays the process-global `claude` catalog entry.
fn claude_js_under_fixture_id() -> JsProvider {
    let plugins = workspace_plugins_root().join("provider-claude");
    let plugin_js = std::fs::read_to_string(plugins.join("plugin.js")).expect("read plugin.js");
    let mut manifest_json: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(plugins.join("plugin.json")).unwrap())
            .unwrap();
    manifest_json["id"] = serde_json::json!(LIVE_FIXTURE_ID);
    let manifest_json = manifest_json.to_string();
    let manifest: crate::js_runtime::PluginManifest = serde_json::from_str(&manifest_json).unwrap();
    let vm = crate::js_runtime::vm::PluginVm::from_source_with(
        LIVE_FIXTURE_ID,
        plugin_js,
        Some(manifest_json),
    )
    .unwrap();
    JsProvider::new(manifest, std::sync::Arc::new(vm))
}

/// Native-path reader for the fixture id: the same `model_catalog` seam the
/// native ClaudeProvider's `available_models`/`default_model` delegate to.
struct FixtureNativeReader;

#[async_trait::async_trait]
impl AgentProvider for FixtureNativeReader {
    fn id(&self) -> &str {
        LIVE_FIXTURE_ID
    }
    fn display_name(&self) -> &str {
        "Claude catalog live parity fixture"
    }
    fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
        String::new()
    }
    fn readiness_strategy(&self) -> crate::provider::ReadinessStrategy {
        crate::provider::ReadinessStrategy::FixedDelay {
            duration: std::time::Duration::ZERO,
        }
    }
    fn task_delivery(&self) -> crate::provider::TaskDelivery {
        crate::provider::TaskDelivery::PtyInput
    }
    fn detect_from_title(&self, _: &str) -> bool {
        false
    }
    fn detect_from_output(&self, _: &str) -> bool {
        false
    }
    fn session_file_path(&self, _: &str, _: &str) -> Option<std::path::PathBuf> {
        None
    }
    fn detect_session_id(
        &self,
        _: &str,
        _: &[String],
        _: Option<std::time::Duration>,
    ) -> Option<String> {
        None
    }
    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }
    fn available_models(&self) -> Vec<ModelInfo> {
        crate::model_catalog::resolve_models(LIVE_FIXTURE_ID)
    }
    fn default_model(&self) -> Option<String> {
        crate::model_catalog::resolve_default(LIVE_FIXTURE_ID)
    }
}

#[test]
fn claude_manifest_aliases_remain_versionless_at_execution() {
    if require_plugins().is_none() {
        return;
    }
    let (manifest_models, manifest_default) = manifest_expectation();
    let ids: Vec<&str> = manifest_models.iter().map(|m| m.id.as_str()).collect();
    assert_eq!(
        ids,
        [
            "claude-opus-5-6",
            "claude-sonnet-5-6",
            "claude-haiku-5-5",
            "claude-fable-5-2",
            "opus",
            "sonnet",
            "haiku",
            "fable",
            "best",
            "sonnet[1m]",
            "opus[1m]",
            "fable[1m]",
            "opusplan"
        ]
    );
    assert_eq!(manifest_default.as_deref(), Some("sonnet"));
    for alias in ids {
        assert_eq!(
            codeterm_types::agent::models::resolve_model_id(alias),
            alias
        );
    }
}
