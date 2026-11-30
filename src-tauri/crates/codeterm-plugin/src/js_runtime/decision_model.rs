use std::sync::Arc;
use std::time::Instant;

use codeterm_decision::{
    decide_questions_sequentially, DecisionAnswer, DecisionEndpoint, DecisionError, DecisionModel,
    DecisionModelInfo, DecisionPricing, DecisionPrimitives, DecisionQuestionsRequest,
    DecisionRequest, DecisionResponse, TokenMode,
};
use serde_json::json;

use super::vm::{call_json, call_json_interruptible, has_method, PluginVm, VmError};

#[cfg(test)]
mod catalogue_tests;

pub(super) fn declares_runtime_start_verb(verbs: &[String]) -> bool {
    verbs
        .iter()
        .any(|verb| verb.split_whitespace().next() == Some("runtime-start"))
}

pub struct JsDecisionModel {
    vm: Arc<PluginVm>,
    id: String,
    token_mode: TokenMode,
    has_runtime_start_verb: bool,
    cached_models: parking_lot::Mutex<Vec<DecisionModelInfo>>,
    catalogue_fingerprint: std::sync::OnceLock<Option<String>>,
    wake_gate: parking_lot::Mutex<()>,
}

impl JsDecisionModel {
    pub fn new(vm: Arc<PluginVm>, id: impl Into<String>, token_mode: TokenMode) -> Self {
        Self {
            vm,
            id: id.into(),
            token_mode,
            has_runtime_start_verb: false,
            cached_models: parking_lot::Mutex::new(Vec::new()),
            catalogue_fingerprint: std::sync::OnceLock::new(),
            wake_gate: parking_lot::Mutex::new(()),
        }
    }

    pub fn with_runtime_start_verb(mut self, enabled: bool) -> Self {
        self.has_runtime_start_verb = enabled;
        self
    }
}

impl JsDecisionModel {
    fn exec_env_scope(&self) -> Result<super::host_exec::HostExecEnvGuard, DecisionError> {
        let env = self
            .vm
            .service()
            .map(|host| host.model_provider_process_env(&self.id))
            .transpose()
            .map_err(|_| DecisionError::Unavailable("provider_credentials".into()))?
            .unwrap_or_default();
        Ok(super::host_exec::host_env_scope(env))
    }
}

impl DecisionModel for JsDecisionModel {
    fn supports_calibrated_choice_confidence(&self) -> bool {
        call_json_or_default(&self.vm, &self.id, "supportsCalibratedChoiceConfidence")
    }
    fn supports_question_batch(&self) -> bool {
        super::vm::has_method(&self.vm, "decideQuestions")
            && call_json_or_default::<bool>(&self.vm, &self.id, "supportsQuestionBatch")
    }
    fn id(&self) -> &str {
        &self.id
    }

    fn model_id(&self) -> Option<String> {
        call_json_or_default(&self.vm, &self.id, "modelId")
    }

    fn pricing(&self) -> Option<DecisionPricing> {
        call_json_or_default(&self.vm, &self.id, "pricing")
    }

    fn metadata(&self) -> codeterm_decision::DecisionMetadata {
        call_json(&self.vm, "metadata", &[]).unwrap_or_default()
    }

    fn ensure_endpoint(&self, deadline: Instant) -> Result<Option<DecisionEndpoint>, String> {
        let has_dedicated = has_method(&self.vm, "ensureEndpoint");
        let has_verb = self.has_runtime_start_verb
            && self.vm.agent_commands_allowed()
            && has_method(&self.vm, "onAgentCommand");
        if !has_dedicated && !has_verb {
            return Ok(None);
        }
        let _wake = self.wake_gate.lock();
        if Instant::now() >= deadline {
            return Err("managed runtime startup timed out".into());
        }
        let _env = self.exec_env_scope().map_err(|error| error.to_string())?;
        let cancel = crate::converter::ConversionCancellation::default();
        if has_dedicated {
            let remaining_ms = deadline
                .saturating_duration_since(Instant::now())
                .as_millis() as u64;
            let raw: serde_json::Value = call_json_interruptible(
                &self.vm,
                "ensureEndpoint",
                &[json!(remaining_ms)],
                cancel,
                deadline,
            )
            .map_err(|error| map_wake_vm_error(error, deadline))?;
            if raw.is_null() {
                return Ok(None);
            }
            return parse_endpoint_object(&raw, self.metadata().server_address).map(Some);
        }
        let ctx = json!({
            "sessionId": "decision-model-wake",
            "verb": "runtime-start",
            "args": [],
        });
        let raw: serde_json::Value =
            call_json_interruptible(&self.vm, "onAgentCommand", &[ctx], cancel, deadline)
                .map_err(|error| map_wake_vm_error(error, deadline))?;
        if let Some(error) = non_empty_string(&raw, &["error"]) {
            return Err(error);
        }
        let payload = match raw.get("result") {
            Some(serde_json::Value::String(text)) => {
                serde_json::from_str::<serde_json::Value>(text)
                    .unwrap_or_else(|_| serde_json::json!({}))
            }
            Some(other @ serde_json::Value::Object(_)) => other.clone(),
            _ => serde_json::json!({}),
        };
        parse_endpoint_object(&payload, self.metadata().server_address).map(Some)
    }

    fn select_model(&self, id: &str) -> bool {
        let Ok(_env) = self.exec_env_scope() else {
            return false;
        };
        if !self.models().iter().any(|model| model.id == id) {
            return false;
        }
        match call_json::<bool>(&self.vm, "selectModel", &[json!(id)]) {
            Ok(selected) => selected,
            Err(VmError::MissingFunction(_)) => self.model_id().as_deref() == Some(id),
            Err(_) => false,
        }
    }

    fn token_mode(&self) -> TokenMode {
        self.token_mode
    }

    fn primitives(&self) -> DecisionPrimitives {
        call_json_or_default(&self.vm, &self.id, "primitives")
    }

    fn models(&self) -> Vec<DecisionModelInfo> {
        let Ok(_env) = self.exec_env_scope() else {
            return Vec::new();
        };
        // A running discovery holds the gate for seconds; with a cached list the
        // reader answers from it instead of queueing behind that discovery.
        let _catalogue = match self.vm.catalogue_gate.try_lock() {
            Some(guard) => guard,
            None => {
                let cached = self.cached_models();
                if !cached.is_empty() {
                    return cached;
                }
                self.vm.catalogue_gate.lock()
            }
        };
        let fingerprint = self
            .catalogue_fingerprint
            .get_or_init(|| self.vm.binary_fingerprint());
        let models: Vec<DecisionModelInfo> =
            call_json(&self.vm, "models", &[json!(fingerprint)]).unwrap_or_default();
        *self.cached_models.lock() = models.clone();
        models
    }

    fn cached_models(&self) -> Vec<DecisionModelInfo> {
        self.cached_models.lock().clone()
    }

    fn decide_questions(
        &self,
        request: &DecisionQuestionsRequest,
        deadline: Instant,
    ) -> Result<DecisionResponse, DecisionError> {
        if Instant::now() >= deadline {
            return Err(DecisionError::Deadline);
        }
        let encoded = serde_json::to_value(request)
            .map_err(|_| DecisionError::Parse("invalid_request".into()))?;
        let _env = self.exec_env_scope()?;
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .as_millis();
        let response: DecisionResponse = match call_json::<serde_json::Value>(
            &self.vm,
            "decideQuestions",
            &[encoded, json!(remaining)],
        ) {
            Ok(answers) => decode_result(answers)?,
            Err(VmError::MissingFunction(_)) => {
                return decide_questions_sequentially(self, request, deadline)
            }
            Err(error) => return Err(map_vm_error(error)),
        };
        if Instant::now() >= deadline {
            return Err(DecisionError::Deadline);
        }
        request.validate_answers(&response.answers)?;
        Ok(response)
    }

    fn decide(
        &self,
        request: &DecisionRequest,
        deadline: Instant,
    ) -> Result<DecisionAnswer, DecisionError> {
        if Instant::now() >= deadline {
            return Err(DecisionError::Deadline);
        }
        let encoded = serde_json::to_value(request)
            .map_err(|_| DecisionError::Parse("invalid_request".into()))?;
        let _env = self.exec_env_scope()?;
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .as_millis();
        let answer: DecisionAnswer = decode_result(
            call_json(&self.vm, "decide", &[encoded, json!(remaining)]).map_err(map_vm_error)?,
        )?;
        if Instant::now() >= deadline {
            return Err(DecisionError::Deadline);
        }
        request.question.validate_answer(&answer)?;
        Ok(answer)
    }
}

#[derive(serde::Deserialize, ts_rs::TS)]
struct DecisionFailure {
    error: String,
}

pub(super) fn export_protocol_contracts(
    config: &ts_rs::Config,
) -> Result<(), Box<dyn std::error::Error>> {
    use ts_rs::TS;
    DecisionFailure::export_all(config)?;
    Ok(())
}

fn decode_result<T: serde::de::DeserializeOwned>(
    value: serde_json::Value,
) -> Result<T, DecisionError> {
    let failure = value
        .as_object()
        .and_then(|_| <DecisionFailure as serde::Deserialize>::deserialize(&value).ok());
    if let Some(DecisionFailure { error }) = failure {
        return Err(match error.as_str() {
            "unavailable" => DecisionError::Unavailable("plugin_unavailable".into()),
            "timeout" => DecisionError::Deadline,
            "transport" => DecisionError::Transport("plugin_decide_failed".into()),
            _ => DecisionError::Parse("invalid_answer".into()),
        });
    }
    serde_json::from_value(value).map_err(|_| DecisionError::Parse("invalid_answer".into()))
}

fn call_json_or_default<T>(vm: &PluginVm, model_id: &str, method: &str) -> T
where
    T: serde::de::DeserializeOwned + Default,
{
    call_json(vm, method, &[]).unwrap_or_else(|_| {
        log::debug!("decision model {model_id}.{method} unavailable");
        T::default()
    })
}

fn map_vm_error(error: VmError) -> DecisionError {
    match error {
        VmError::InvalidJson(..) | VmError::ArgSerialize(..) => {
            DecisionError::Parse("invalid_answer".into())
        }
        VmError::AsyncJobTimedOut => DecisionError::Deadline,
        VmError::MissingFunction(_) => DecisionError::Unsupported,
        _ => DecisionError::Transport("plugin_decide_failed".into()),
    }
}

fn map_wake_vm_error(error: VmError, deadline: Instant) -> String {
    map_wake_vm_error_at(error, Instant::now() >= deadline)
}

fn map_wake_vm_error_at(error: VmError, timed_out: bool) -> String {
    match error {
        VmError::AsyncJobTimedOut => "managed runtime startup timed out".into(),
        VmError::IoUnconfirmed if timed_out => {
            "managed runtime startup timed out while the local model was still loading".into()
        }
        VmError::IoUnconfirmed => "managed runtime wake was interrupted after startup began".into(),
        other => other.to_string(),
    }
}

fn non_empty_string(value: &serde_json::Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|key| {
        value
            .get(*key)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(str::to_owned)
    })
}

fn parse_endpoint_object(
    value: &serde_json::Value,
    fallback_url: Option<String>,
) -> Result<DecisionEndpoint, String> {
    if let Some(error) = non_empty_string(value, &["error"]) {
        return Err(error);
    }
    let url = non_empty_string(value, &["url", "server_address", "serverAddress"])
        .or(fallback_url)
        .filter(|addr| addr.starts_with("http://") || addr.starts_with("https://"))
        .ok_or_else(|| "managed runtime returned no HTTP endpoint".to_string())?;
    let bearer_token = non_empty_string(value, &["bearer_token", "bearerToken", "token"]);
    let model = non_empty_string(value, &["model"]);
    Ok(DecisionEndpoint {
        url,
        bearer_token,
        model,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use codeterm_decision::DecisionQuestion;
    use std::collections::BTreeMap;
    use std::time::Duration;

    #[test]
    fn decision_exec_scope_restores_prior_env_without_cross_adapter_leak() {
        let original = super::super::host_exec::current_host_env();
        let prior = std::collections::HashMap::from([("OUTER_SCOPE".into(), "opaque".into())]);
        let _outer = super::super::host_exec::host_env_scope(prior.clone());
        let model = JsDecisionModel::new(
            vm("module.exports.default = {};"),
            "fixture",
            TokenMode::None,
        );
        {
            let _scope = model.exec_env_scope().unwrap();
            assert!(super::super::host_exec::current_host_env().is_empty());
        }
        assert_eq!(super::super::host_exec::current_host_env(), prior);
        drop(_outer);
        assert_eq!(super::super::host_exec::current_host_env(), original);
    }

    fn vm(source: &str) -> Arc<PluginVm> {
        Arc::new(PluginVm::from_source("decision-fixture", source.into()).expect("vm"))
    }

    fn request(question: DecisionQuestion) -> DecisionRequest {
        DecisionRequest {
            state: json!({ "candidate": "fixture" }),
            instructions: "Answer the fixture".into(),
            question,
        }
    }

    fn deadline() -> Instant {
        Instant::now() + Duration::from_secs(2)
    }

    #[test]
    fn js_decision_model_decides_noul_choice_score() {
        let vm = vm(r#"module.exports.default = {
                primitives() { return { choice: true, noul: true, score: true }; },
                decide(request) {
                    if (request.question.type === "noul") return { type: "noul", p: 0.8 };
                    if (request.question.type === "choice") return {
                        type: "choice", choice: "yes", probabilities: { yes: 0.8, no: 0.2 }, confidence: 0.8
                    };
                    return {
                        type: "score", score: 2, probabilities: { "0": 0.1, "1": 0.2, "2": 0.7 }, confidence: 0.7
                    };
                }
            }"#);
        let model = JsDecisionModel::new(vm, "decision-fixture", TokenMode::Optional);
        assert_eq!(
            model.primitives(),
            DecisionPrimitives {
                choice: true,
                noul: true,
                score: true,
            }
        );
        assert_eq!(
            model
                .decide(
                    &request(DecisionQuestion::Noul { criteria: None }),
                    deadline()
                )
                .unwrap(),
            DecisionAnswer::Noul { p: 0.8 }
        );
        assert_eq!(
            model
                .decide(
                    &request(DecisionQuestion::Choice {
                        options: BTreeMap::from([
                            ("yes".into(), "Yes".into()),
                            ("no".into(), "No".into()),
                        ]),
                    }),
                    deadline(),
                )
                .unwrap(),
            DecisionAnswer::Choice {
                choice: "yes".into(),
                probabilities: BTreeMap::from([("no".into(), 0.2), ("yes".into(), 0.8)]),
                confidence: Some(0.8),
            }
        );
        assert_eq!(
            model
                .decide(
                    &request(DecisionQuestion::Score {
                        levels: vec!["low".into(), "middle".into(), "high".into()],
                    }),
                    deadline(),
                )
                .unwrap(),
            DecisionAnswer::Score {
                score: 2.0,
                probabilities: BTreeMap::from([
                    ("0".into(), 0.1),
                    ("1".into(), 0.2),
                    ("2".into(), 0.7),
                ]),
                confidence: Some(0.7),
            }
        );
    }

    #[test]
    fn js_decision_model_models() {
        let model = JsDecisionModel::new(
            vm(r#"module.exports.default = {
                    models() { return [{ id: "loaded", display_name: "Loaded model" }]; },
                    selectModel(id) { return id === "loaded"; }
                };"#),
            "decision-models",
            TokenMode::Optional,
        );
        assert_eq!(
            model.models(),
            vec![DecisionModelInfo {
                id: "loaded".into(),
                display_name: "Loaded model".into(),
            }]
        );
        assert!(model.select_model("loaded"));
        assert!(!model.select_model("missing"));
    }

    #[test]
    fn js_decision_model_error_maps_without_panic() {
        let throwing = JsDecisionModel::new(
            vm(r#"module.exports.default = { decide() { throw new Error("private detail"); } };"#),
            "decision-throw",
            TokenMode::Optional,
        );
        let request = request(DecisionQuestion::Noul { criteria: None });
        assert!(matches!(
            throwing.decide(&request, deadline()),
            Err(DecisionError::Transport(reason)) if reason == "plugin_decide_failed"
        ));

        let malformed = JsDecisionModel::new(
            vm(r#"module.exports.default = { decide() { return { type: "noul", p: "bad" }; } };"#),
            "decision-malformed",
            TokenMode::Optional,
        );
        assert!(matches!(
            malformed.decide(&request, deadline()),
            Err(DecisionError::Parse(reason)) if reason == "invalid_answer"
        ));
    }

    #[test]
    fn js_decision_model_ensure_endpoint_supports_dedicated_export_and_runtime_start_verb() {
        let plain =
            JsDecisionModel::new(vm("module.exports.default = {};"), "plain", TokenMode::None);
        assert_eq!(plain.ensure_endpoint(deadline()).unwrap(), None);

        let dedicated = JsDecisionModel::new(
            vm(r#"module.exports.default = {
                ensureEndpoint(remainingMs) {
                    if (typeof remainingMs !== "number" || remainingMs <= 0) throw new Error("bad timeout");
                    return { url: "http://127.0.0.1:18765/v1", bearerToken: "tok-123", model: "qwen-local" };
                }
            };"#),
            "dedicated",
            TokenMode::None,
        );
        assert_eq!(
            dedicated.ensure_endpoint(deadline()).unwrap(),
            Some(DecisionEndpoint {
                url: "http://127.0.0.1:18765/v1".into(),
                bearer_token: Some("tok-123".into()),
                model: Some("qwen-local".into()),
            })
        );

        let verb_backed = JsDecisionModel::new(
            vm(r#"module.exports.default = {
                onAgentCommand(ctx) {
                    if (ctx.verb !== "runtime-start") return { error: "unexpected_verb" };
                    return { result: JSON.stringify({ url: "http://127.0.0.1:18765/v1", model: "qwen-managed", token: "tok-verb" }) };
                }
            };"#),
            "verb-backed",
            TokenMode::None,
        )
        .with_runtime_start_verb(true);
        assert_eq!(
            verb_backed.ensure_endpoint(deadline()).unwrap(),
            Some(DecisionEndpoint {
                url: "http://127.0.0.1:18765/v1".into(),
                bearer_token: Some("tok-verb".into()),
                model: Some("qwen-managed".into()),
            })
        );

        assert!(declares_runtime_start_verb(&[
            "runtime-status".into(),
            "runtime-start".into()
        ]));
        assert!(!declares_runtime_start_verb(&["runtime-status".into()]));

        assert_eq!(
            map_wake_vm_error_at(VmError::AsyncJobTimedOut, true),
            "managed runtime startup timed out"
        );
        assert_eq!(
            map_wake_vm_error_at(VmError::IoUnconfirmed, true),
            "managed runtime startup timed out while the local model was still loading"
        );
        assert_eq!(
            map_wake_vm_error_at(VmError::IoUnconfirmed, false),
            "managed runtime wake was interrupted after startup began"
        );
    }
}

#[cfg(test)]
mod questions_tests {
    use super::*;
    use codeterm_decision::{DecisionQuestion, DecisionUsage, NamedDecisionQuestion};
    use std::collections::BTreeMap;
    use std::time::Duration;

    #[test]
    fn js_decision_model_shared_request_preserves_usage_and_rejects_missing_answers() {
        let request = DecisionQuestionsRequest {
            state: json!({ "screen": "opaque" }),
            questions: BTreeMap::from([
                (
                    "first".into(),
                    NamedDecisionQuestion {
                        instructions: "a".into(),
                        question: DecisionQuestion::Noul { criteria: None },
                    },
                ),
                (
                    "second".into(),
                    NamedDecisionQuestion {
                        instructions: "b".into(),
                        question: DecisionQuestion::Noul { criteria: None },
                    },
                ),
            ]),
        };
        for missing in [false, true] {
            let source = format!(
                r#"module.exports.default = {{
                decide() {{ throw new Error("one shared call required"); }},
                decideQuestions(request) {{
                    if (request.state.screen !== "opaque") throw new Error("wrong state");
                    var answers = {{ first: {{ type: "noul", p: 0.9 }} }};
                    if (!{missing}) answers.second = {{ type: "noul", p: 0.8 }};
                    return {{ answers: answers, usage: {{ input_tokens: 123, output_tokens: 45 }} }};
                }}
            }};"#
            );
            let model = JsDecisionModel::new(
                Arc::new(PluginVm::from_source("fixture", source).unwrap()),
                "fixture",
                TokenMode::None,
            );
            let result = model.decide_questions(&request, Instant::now() + Duration::from_secs(2));
            if missing {
                assert!(matches!(result, Err(DecisionError::Parse(_))));
            } else {
                assert_eq!(
                    result.unwrap().usage,
                    Some(DecisionUsage {
                        input_tokens: 123,
                        output_tokens: 45
                    })
                );
            }
        }
    }
}

#[cfg(test)]
mod wire_tests;
