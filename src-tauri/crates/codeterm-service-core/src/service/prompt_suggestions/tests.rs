use super::*;
use crate::agent::chat_types::ChatMsg;
use crate::multiplexer::state::MultiplexerState;
use crate::multiplexer::types::TaskBinding;
use crate::service::test_fixture::ServiceFixture;
use codeterm_decision::{
    DecisionAnswer, DecisionError, DecisionMetadata, DecisionModel, DecisionModelInfo,
    DecisionPricing, DecisionPrimitives, DecisionRequest, TokenMode,
};
use codeterm_types::pty::{AgentLiveState, PendingPrompt, PromptOption};
use mockito::Server;
use std::time::Instant;

struct StubLocalModel {
    id: String,
    address: Option<String>,
    model: Option<String>,
    pricing: Option<DecisionPricing>,
}

impl DecisionModel for StubLocalModel {
    fn id(&self) -> &str {
        &self.id
    }

    fn token_mode(&self) -> TokenMode {
        TokenMode::None
    }

    fn model_id(&self) -> Option<String> {
        self.model.clone()
    }

    fn pricing(&self) -> Option<DecisionPricing> {
        self.pricing.clone()
    }

    fn metadata(&self) -> DecisionMetadata {
        DecisionMetadata {
            server_address: self.address.clone(),
            ..Default::default()
        }
    }

    fn primitives(&self) -> DecisionPrimitives {
        DecisionPrimitives::default()
    }

    fn cached_models(&self) -> Vec<DecisionModelInfo> {
        self.model
            .iter()
            .map(|id| DecisionModelInfo {
                id: id.clone(),
                display_name: id.clone(),
            })
            .collect()
    }

    fn decide(&self, _: &DecisionRequest, _: Instant) -> Result<DecisionAnswer, DecisionError> {
        panic!("prompt suggestions must use direct chat completions, not decide()")
    }
}

fn chat_msg(id: &str, kind: &str, content: &str) -> ChatMsg {
    ChatMsg {
        id: id.into(),
        kind: kind.into(),
        content: content.into(),
        ..Default::default()
    }
}

#[test]
fn filter_accepts_valid_english_russian_and_short_commands() {
    assert_eq!(
        filter::accept_suggestion("run the unit tests"),
        Some("run the unit tests".into())
    );
    assert_eq!(
        filter::accept_suggestion("\"запусти тесты и покажи diff\""),
        Some("запусти тесты и покажи diff".into())
    );
    assert_eq!(
        filter::accept_suggestion("«проверь миграции в базе»"),
        Some("проверь миграции в базе".into())
    );
    assert_eq!(
        filter::accept_suggestion("<think>hmm</think> add error handling for empty input"),
        Some("add error handling for empty input".into())
    );
    for cmd in [
        "/compact",
        "/clear",
        "yes",
        "ok",
        "push",
        "commit",
        "deploy",
        "continue",
        "check",
        "no",
        "да",
        "ок",
        "погнали",
        "пуш",
        "коммит",
        "давай",
    ] {
        assert_eq!(
            filter::accept_suggestion(cmd),
            Some(cmd.into()),
            "expected short command to be accepted: {cmd}"
        );
    }
}

#[test]
fn filter_rejects_empty_meta_errors_labels_and_formatting() {
    for rejected in [
        "",
        "   ",
        "\"\"",
        "done",
        "Done",
        "NONE",
        "nothing found",
        "Nothing found.",
        "nothing to suggest here",
        "no suggestion available",
        "нет предложений",
        "stay silent",
        "silence is best",
        "(silence)",
        "[no suggestion]",
        "API error: rate limited",
        "prompt is too long",
        "request timed out",
        "invalid api key",
        "image was too large",
        "Suggestion: run tests",
        "Предложение: проверь тесты",
        "refactor",
        "случайное",
        "line one\nline two",
        "run **all** tests",
        "check *everything*",
        "First sentence. Second sentence",
        "Первое предложение. Второе предложение",
    ] {
        assert_eq!(
            filter::accept_suggestion(rejected),
            None,
            "expected suggestion to be rejected: {rejected:?}"
        );
    }
}

#[test]
fn filter_rejects_evaluative_assistant_voice_and_length_caps() {
    for rejected in [
        "looks good to me",
        "thanks for the help",
        "great job on this",
        "perfect, ship it",
        "спасибо большое",
        "отлично получилось",
        "супер, всё работает",
        "Let me check the logs",
        "I'll run the suite next",
        "Here's the updated query",
        "You can now deploy it",
        "You should restart the server",
        "Давайте я проверю конфиг",
        "Я могу обновить схему",
        "one two three four five six seven eight nine ten eleven twelve thirteen",
        &"a ".repeat(55),
    ] {
        assert_eq!(
            filter::accept_suggestion(rejected),
            None,
            "expected suggestion to be rejected: {rejected:?}"
        );
    }
}

#[test]
fn store_generation_cancels_stale_completions_on_new_turn_dismiss_or_remove() {
    let store = store::PromptSuggestionStore::default();

    let gen1 = store.begin_generation("tab-1");
    let gen2 = store.begin_generation("tab-1");
    assert!(!store.commit_if_current("tab-1", gen1, "t1".into(), "stale prompt".into()));
    assert!(store.get("tab-1").is_none());

    assert!(store.commit_if_current("tab-1", gen2, "t2".into(), "run tests".into()));
    assert_eq!(
        store.get("tab-1"),
        Some(store::StoredSuggestion {
            turn_key: "t2".into(),
            text: "run tests".into(),
        })
    );

    let gen3 = store.begin_generation("tab-1");
    assert!(store.clear("tab-1"));
    assert!(!store.commit_if_current("tab-1", gen3, "t3".into(), "after dismiss".into()));
    assert!(store.get("tab-1").is_none());

    let gen4 = store.begin_generation("tab-1");
    assert!(!store.remove("tab-1"));
    assert!(!store.commit_if_current("tab-1", gen4, "t4".into(), "after close".into()));
    assert!(store.get("tab-1").is_none());
}

#[test]
fn suppression_blocks_delegated_disabled_pending_and_incomplete_tabs() {
    let (mut mux, tab_id) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some("test-agent".into());
    }
    let fixture = ServiceFixture::new(mux);
    assert!(is_tab_eligible(&fixture.service, &tab_id));

    for profile in ["worker", "qa", "release_manager"] {
        fixture
            .service
            .mux
            .write()
            .get_tab_mut(&tab_id)
            .unwrap()
            .role_profile = Some(profile.into());
        assert!(
            !is_tab_eligible(&fixture.service, &tab_id),
            "role_profile={profile} must be suppressed"
        );
    }
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .role_profile = None;
    assert!(is_tab_eligible(&fixture.service, &tab_id));

    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .task_binding = Some(TaskBinding {
        plan_id: Some("pl_1".into()),
        task_id: Some("task_1".into()),
        attempt_id: None,
        spawn_handle: None,
        bound_at: 1,
    });
    assert!(!is_tab_eligible(&fixture.service, &tab_id));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .task_binding = None;

    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .parent_tab_id = Some("parent-tab".into());
    assert!(!is_tab_eligible(&fixture.service, &tab_id));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .parent_tab_id = None;

    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .pending_prompt = Some(PendingPrompt {
        request_id: None,
        question: "Allow command?".into(),
        options: vec![PromptOption {
            value: "y".into(),
            label: "Yes".into(),
        }],
        sections: None,
        multi_select: None,
        submit_available: None,
        selected_values: None,
    });
    assert!(!is_tab_eligible(&fixture.service, &tab_id));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .pending_prompt = None;

    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .agent_runtime_questions = Some(serde_json::json!([{"id": "q1"}]));
    assert!(!is_tab_eligible(&fixture.service, &tab_id));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .agent_runtime_questions = None;

    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .agent_state = Some(AgentLiveState {
        state: TimelineState::Question,
        subtype: None,
        status_line: None,
        phase: None,
        elapsed_ms: None,
        last_turn_summary: None,
        question: None,
    });
    assert!(!is_tab_eligible(&fixture.service, &tab_id));
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&tab_id)
        .unwrap()
        .agent_state = None;

    fixture
        .service
        .ext::<crate::config::ConfigState>()
        .lock()
        .prompt_suggestions_enabled = false;
    assert!(!is_tab_eligible(&fixture.service, &tab_id));

    assert!(extract_recent_exchange(&[]).is_none());
    assert!(extract_recent_exchange(&[chat_msg("1", "user", "hello")]).is_none());
    assert!(extract_recent_exchange(&[chat_msg("1", "assistant", "hi there")]).is_none());
    assert!(extract_recent_exchange(&[
        chat_msg("1", "user", "hello"),
        chat_msg("2", "assistant", "   "),
    ])
    .is_none());
    assert!(extract_recent_exchange(&[
        chat_msg("1", "user", "hello"),
        chat_msg("2", "assistant", "API error: rate limited"),
    ])
    .is_none());
    let valid = extract_recent_exchange(&[
        chat_msg("1", "user", "Fix the parser bug"),
        chat_msg("2", "assistant", "Fixed the off-by-one bug in parser.rs."),
    ])
    .expect("completed exchange should pass");
    assert_eq!(valid.turn_key, "2");
    assert!(valid.context.contains("User: Fix the parser bug"));
    assert!(valid
        .context
        .contains("Assistant: Fixed the off-by-one bug"));
}

#[tokio::test]
async fn local_fallback_generates_and_emits_suggestion_and_stays_silent_when_unavailable() {
    let (mut mux, tab_id) = MultiplexerState::new();
    mux.get_tab_mut(&tab_id).unwrap().agent_type = Some("test-agent".into());
    let fixture = ServiceFixture::new(mux);

    // Paid cloud and remote adapters are never selected.
    fixture.service.supporter_models.register(
        "remote-paid",
        Arc::new(StubLocalModel {
            id: "remote-paid".into(),
            address: Some("https://api.example.com/v1".into()),
            model: Some("cloud-small".into()),
            pricing: Some(DecisionPricing {
                display_name: "Cloud".into(),
                input_usd_per_million: 1.0,
                output_usd_per_million: 2.0,
            }),
        }),
    );
    assert!(local_fallback::warm_local_endpoint(&fixture.service).is_none());

    let mut server = Server::new_async().await;
    let mock = server
        .mock("POST", "/v1/chat/completions")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body(
            serde_json::json!({
                "choices": [{
                    "message": { "content": "\"run cargo check now\"" }
                }]
            })
            .to_string(),
        )
        .create_async()
        .await;

    fixture.service.supporter_models.register(
        "local-warm",
        Arc::new(StubLocalModel {
            id: "local-warm".into(),
            address: Some(server.url()),
            model: Some("qwen-local".into()),
            pricing: None,
        }),
    );

    let endpoint = local_fallback::warm_local_endpoint(&fixture.service)
        .expect("warm loopback model must resolve");
    let suggestion = local_fallback::request_suggestion(
        &endpoint,
        "User: Add the filter module\nAssistant: Added filter.rs with all rules.",
    )
    .await
    .expect("mock local endpoint should return accepted suggestion");
    assert_eq!(suggestion, "run cargo check now");
    mock.assert_async().await;

    let gen = fixture
        .service
        .prompt_suggestion_store()
        .begin_generation(&tab_id);
    commit_and_emit(
        &fixture.service,
        &tab_id,
        gen,
        "turn-42".into(),
        suggestion.clone(),
    );
    assert_eq!(
        fixture.service.get_prompt_suggestion(&tab_id),
        PromptSuggestionPayload::active(&tab_id, "turn-42".into(), "run cargo check now".into())
    );
    let emitted = fixture.ui.0.lock().clone();
    assert!(emitted.iter().any(|(name, payload)| {
        name == PROMPT_SUGGESTION_CHANGED_EVENT
            && payload["tab_id"] == tab_id
            && payload["turn_key"] == "turn-42"
            && payload["text"] == "run cargo check now"
    }));

    fixture.service.clear_prompt_suggestion(&tab_id);
    assert_eq!(
        fixture.service.get_prompt_suggestion(&tab_id),
        PromptSuggestionPayload::empty(&tab_id)
    );

    // Unavailable local endpoint stays silent gracefully.
    let dead_endpoint = local_fallback::WarmLocalEndpoint {
        url: "http://127.0.0.1:1".into(),
        bearer_token: None,
        model: "qwen-local".into(),
    };
    assert_eq!(
        local_fallback::request_suggestion(&dead_endpoint, "User: hi\nAssistant: hello").await,
        None
    );
}

#[tokio::test]
async fn runtime_thread_sample_sends_rpc_and_falls_back_on_error() {
    use crate::service::agent_runtime::rpc::Client;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let (client_in, mut server_out) = tokio::io::duplex(4096);
    let (server_in, client_out) = tokio::io::duplex(4096);
    let client = Client::attach(client_in, client_out);

    let server = tokio::spawn(async move {
        let mut reader = BufReader::new(server_in);
        let mut first = String::new();
        reader.read_line(&mut first).await.unwrap();
        let req1: serde_json::Value = serde_json::from_str(&first).unwrap();
        assert_eq!(req1["method"], "thread/sample");
        assert_eq!(req1["params"]["threadId"], "thr-1");
        assert_eq!(req1["params"]["expectedTurnId"], "turn-1");
        assert_eq!(req1["params"]["effort"], "low");
        let resp1 = serde_json::json!({
            "id": req1["id"],
            "result": { "text": "run the integration suite" }
        });
        server_out
            .write_all(format!("{resp1}\n").as_bytes())
            .await
            .unwrap();

        let mut second = String::new();
        reader.read_line(&mut second).await.unwrap();
        let req2: serde_json::Value = serde_json::from_str(&second).unwrap();
        let resp2 = serde_json::json!({
            "id": req2["id"],
            "error": { "code": -32601, "message": "Method not found" }
        });
        server_out
            .write_all(format!("{resp2}\n").as_bytes())
            .await
            .unwrap();
    });

    assert_eq!(
        runtime_sample::sample_turn_via_client(&client, "thr-1", "turn-1").await,
        Some("run the integration suite".into())
    );
    assert_eq!(
        runtime_sample::sample_turn_via_client(&client, "thr-1", "turn-2").await,
        None
    );
    server.await.unwrap();
}

#[test]
fn native_prompt_suggestion_store_lifecycle_and_invalidation() {
    let store = store::PromptSuggestionStore::default();
    let claim = |turn: &str| store::NativeTurnClaim {
        binding_nonce: "n-1".into(),
        epoch: 1,
        turn_id: Some(turn.into()),
    };

    assert!(!store.commit_native_turn("tab-1", "n-1", 1, "thr:t1", "Unarmed".into()));
    // Without arm_native_turn, begin_native_turn refuses to open pending state.
    assert!(!store.begin_native_turn("tab-1", "n-1", 1, "t0", "thr:t0".into()));
    assert!(!store.commit_native_turn("tab-1", "n-1", 1, "thr:t0", "Never armed".into()));

    // Early dismiss before Working/Idle prevents delayed revival; Working never re-arms.
    assert!(!store.arm_native_turn("tab-1", claim("t-dismissed")));
    assert!(!store.clear("tab-1"));
    assert!(!store.observe_native_working("tab-1", "n-1", 1, Some("t-dismissed")));
    assert!(!store.begin_native_turn("tab-1", "n-1", 1, "t-dismissed", "thr:t-dismissed".into()));
    assert!(!store.commit_native_turn("tab-1", "n-1", 1, "thr:t-dismissed", "Revived".into()));

    // Matching Working (including repeated Working for same turn) and clear_displayed preserve Armed claim.
    assert!(!store.arm_native_turn("tab-1", claim("t1")));
    assert!(!store.observe_native_working("tab-1", "n-1", 1, Some("t1")));
    assert!(!store.observe_native_working("tab-1", "n-1", 1, Some("t1")));
    assert!(!store.clear_displayed("tab-1"));
    assert!(!store.begin_native_turn("tab-1", "n-1", 1, "t1", "thr:t1".into()));
    assert!(!store.commit_native_turn("tab-1", "n-1", 1, "thr:other", "Stale".into()));
    assert!(!store.commit_native_turn("tab-1", "n-other", 1, "thr:t1", "Wrong nonce".into()));
    assert!(!store.commit_native_turn("tab-1", "n-1", 2, "thr:t1", "Wrong epoch".into()));
    assert!(store.commit_native_turn("tab-1", "n-1", 1, "thr:t1", "Run unit tests".into()));
    assert!(!store.commit_native_turn("tab-1", "n-1", 1, "thr:t1", "Duplicate".into()));
    assert_eq!(
        store.get("tab-1").map(|s| (s.turn_key, s.text)),
        Some(("thr:t1".into(), "Run unit tests".into()))
    );

    // Unrelated Working revokes prior armed claim and never acquires authority.
    assert!(store.arm_native_turn("tab-1", claim("t-owned")));
    assert!(!store.observe_native_working("tab-1", "n-1", 1, Some("t-unrelated")));
    assert!(!store.begin_native_turn("tab-1", "n-1", 1, "t-unrelated", "thr:t-unrelated".into()));
    assert!(!store.commit_native_turn("tab-1", "n-1", 1, "thr:t-unrelated", "Stolen".into()));

    // Turn-key-scoped clear_if_turn never deletes or disarms a newer turn.
    assert!(!store.arm_native_turn("tab-1", claim("t2")));
    assert!(store.get("tab-1").is_none());
    assert!(!store.clear_if_turn("tab-1", "thr:t1"));
    assert!(!store.observe_native_working("tab-1", "n-1", 1, Some("t2")));
    assert!(!store.begin_native_turn("tab-1", "n-1", 1, "t2", "thr:t2".into()));
    assert!(!store.clear_if_turn("tab-1", "thr:t1"));
    assert!(store.commit_native_turn("tab-1", "n-1", 1, "thr:t2", "Inspect diff".into()));
    assert!(store.clear_if_turn("tab-1", "thr:t2"));
    assert!(store.get("tab-1").is_none());

    // Sampled generation cancellation still works through clear_displayed.
    let sampled_gen = store.begin_generation("tab-sampled");
    assert!(!store.clear_displayed("tab-sampled"));
    assert!(!store.commit_if_current(
        "tab-sampled",
        sampled_gen,
        "cx-1".into(),
        "Late sample".into()
    ));

    assert!(!store.arm_native_turn("tab-1", claim("t3")));
    assert!(!store.begin_native_turn("tab-1", "n-1", 1, "t3", "thr:t3".into()));
    assert!(store.commit_native_turn("tab-1", "n-1", 1, "thr:t3", "Inspect logs".into()));
    assert!(!store.arm_native_turn("tab-2", claim("t9")));
    assert!(!store.begin_native_turn("tab-2", "n-1", 1, "t9", "thr:t9".into()));
    let cleared = store.clear_all();
    assert_eq!(cleared, vec!["tab-1".to_string()]);
    assert!(!store.commit_native_turn("tab-2", "n-1", 1, "thr:t9", "Cleared pending".into()));
}

#[test]
fn direct_local_owner_provenance_distinguishes_explicit_owner_from_automated_human_input() {
    use crate::service::messenger::{AgentInput, HumanInput};

    assert!(!AgentInput::Human(HumanInput::composer("automated route"))
        .work_origin()
        .is_direct_owner());
    assert!(
        AgentInput::Human(HumanInput::local_owner_composer("explicit owner"))
            .work_origin()
            .is_direct_owner()
    );
}

fn native_suggestion_provider(
    fixture: &ServiceFixture,
) -> std::sync::Arc<dyn crate::agent::provider::AgentProvider> {
    let mut manager = codeterm_plugin::PluginManager::new();
    manager.set_registrar(fixture.service.agent_registry.clone());
    manager
        .activate_builtin_native_plugins()
        .expect("activate built-in providers");
    fixture
        .service
        .agent_registry
        .all_provider_arcs()
        .into_iter()
        .find(|provider| {
            provider
                .agent_runtime()
                .and_then(|cap| cap.sdk_runtime)
                .is_some_and(|sdk| sdk.native_prompt_suggestions)
        })
        .expect("built-in provider with native suggestions")
}

fn register_sampling_provider(fixture: &ServiceFixture) -> String {
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};

    let root = crate::test_support::fixture_manifest_dir().join("../../../plugins");
    let channel: serde_json::Value =
        serde_json::from_slice(&std::fs::read(root.join("channel.json")).unwrap()).unwrap();
    for plugin in channel["plugins"].as_array().unwrap() {
        let dir = root.join(plugin["path"].as_str().unwrap());
        let source = std::fs::read_to_string(dir.join("plugin.json")).unwrap();
        if !source.contains("thread/sample") {
            continue;
        }
        let manifest = PluginManifest::from_json_str(&source).unwrap();
        let supports_sampling = manifest
            .capabilities
            .agent_runtime
            .as_ref()
            .is_some_and(|cap| {
                cap.request_methods
                    .get("control")
                    .is_some_and(|methods| methods.iter().any(|method| method == "thread/sample"))
            });
        if supports_sampling {
            let id = manifest.id.clone();
            let bundle = std::fs::read_to_string(dir.join("plugin.js")).unwrap();
            let vm = PluginVm::from_source_with(&id, bundle, Some(source)).unwrap();
            fixture
                .service
                .agent_registry
                .register_provider(Box::new(JsProvider::new(manifest, std::sync::Arc::new(vm))));
            return id;
        }
    }
    panic!("missing bundled runtime supporting thread sampling");
}

#[test]
fn native_opt_in_defaults_off_and_selective_clear_preserves_sampled_provider() {
    let (mut mux, native_tab) = MultiplexerState::new();
    let ws_id = mux.find_workspace_for_tab(&native_tab).unwrap();
    let sampled_tab = mux.create_tab(&ws_id).unwrap();
    let fixture = ServiceFixture::new(mux);
    let native = native_suggestion_provider(&fixture);
    let sampled_id = register_sampling_provider(&fixture);
    {
        let mut mux = fixture.service.mux.write();
        mux.get_tab_mut(&native_tab).unwrap().agent_type = Some(native.id().to_owned());
        mux.get_tab_mut(&sampled_tab).unwrap().agent_type = Some(sampled_id);
    }

    assert!(
        fixture
            .service
            .configuration()
            .agent
            .native_prompt_suggestions
    );
    assert!(is_native_sdk_turn_eligible(&fixture.service, &native_tab));
    assert!(is_tab_eligible(&fixture.service, &sampled_tab));

    fixture
        .service
        .ext::<crate::config::ConfigState>()
        .lock()
        .agent
        .native_prompt_suggestions = false;
    assert!(!is_native_sdk_turn_eligible(&fixture.service, &native_tab));
    assert!(is_tab_eligible(&fixture.service, &sampled_tab));

    fixture
        .service
        .ext::<crate::config::ConfigState>()
        .lock()
        .agent
        .native_prompt_suggestions = true;
    assert!(is_native_sdk_turn_eligible(&fixture.service, &native_tab));

    let g1 = fixture
        .service
        .prompt_suggestion_store()
        .begin_generation(&native_tab);
    assert!(fixture.service.prompt_suggestion_store().commit_if_current(
        &native_tab,
        g1,
        "c-1".into(),
        "Check tests".into()
    ));
    let g2 = fixture
        .service
        .prompt_suggestion_store()
        .begin_generation(&sampled_tab);
    assert!(fixture.service.prompt_suggestion_store().commit_if_current(
        &sampled_tab,
        g2,
        "x-1".into(),
        "Inspect diff".into()
    ));

    fixture.service.clear_native_prompt_suggestions();
    assert_eq!(
        fixture.service.get_prompt_suggestion(&native_tab),
        PromptSuggestionPayload::empty(&native_tab)
    );
    assert_eq!(
        fixture.service.get_prompt_suggestion(&sampled_tab),
        PromptSuggestionPayload::active(&sampled_tab, "x-1".into(), "Inspect diff".into())
    );

    fixture
        .service
        .ext::<crate::config::ConfigState>()
        .lock()
        .prompt_suggestions_enabled = false;
    assert!(!is_native_sdk_turn_eligible(&fixture.service, &native_tab));
    fixture.service.clear_all_prompt_suggestions();
    assert_eq!(
        fixture.service.get_prompt_suggestion(&sampled_tab),
        PromptSuggestionPayload::empty(&sampled_tab)
    );
}

#[tokio::test]
async fn native_runtime_subscriber_working_idle_suggestion_and_invalidation_regressions() {
    use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeTurnState};

    let (mux, tab_id) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let adapter = native_suggestion_provider(&fixture);
    let tab_snapshot = {
        let mut mux = fixture.service.mux.write();
        let tab = mux.get_tab_mut(&tab_id).unwrap();
        tab.agent_type = Some(adapter.id().to_owned());
        tab.agent_session_id = Some("thr-native".into());
        tab.session_binding_nonce = Some("nonce-native".into());
        tab.pty_id = Some("pty-native".into());
        tab.cwd = Some(
            crate::test_support::fixture_manifest_dir()
                .to_string_lossy()
                .into_owned(),
        );
        tab.clone()
    };
    let _live = crate::service::agent_runtime::engine::test_support::loaded_runtime(
        &tab_snapshot,
        Some(adapter),
    );
    let session = crate::service::agent_runtime::engine::for_tab(&tab_id).unwrap();
    let epoch = session.context.lock().epoch;
    assert!(provider_supports_native_prompt_suggestions(&session));

    let turn_event = |turn_id: &str, state: RuntimeTurnState| AgentRuntimeEvent::TurnState {
        thread_id: "thr-native".into(),
        turn_id: Some(turn_id.into()),
        parent_thread_id: None,
        state,
        detail: None,
        status_line: None,
        started_at: None,
        completed_at: None,
    };
    let suggestion_event = |turn_id: &str, text: &str| AgentRuntimeEvent::PromptSuggestion {
        thread_id: "thr-native".into(),
        turn_id: turn_id.into(),
        suggestion: text.into(),
    };
    let arm = |turn_id: &str| {
        fixture.service.arm_native_prompt_suggestion_turn(
            &tab_id,
            store::NativeTurnClaim {
                binding_nonce: "nonce-native".into(),
                epoch,
                turn_id: Some(turn_id.into()),
            },
        );
    };

    // 1. Explicit off: Working -> Idle -> PromptSuggestion stays silent and skips fallback sampling.
    fixture
        .service
        .ext::<crate::config::ConfigState>()
        .lock()
        .agent
        .native_prompt_suggestions = false;
    crate::service::agent_runtime::engine::test_support::publish_live_events(
        &fixture.service,
        &session,
        epoch,
        vec![
            turn_event("t-off", RuntimeTurnState::Working),
            turn_event("t-off", RuntimeTurnState::Idle),
            suggestion_event("t-off", "Run focused tests"),
        ],
        10,
    )
    .await
    .unwrap();
    assert_eq!(
        fixture.service.get_prompt_suggestion(&tab_id),
        PromptSuggestionPayload::empty(&tab_id)
    );

    // 2. Enabled (default ON): eligible interactive turn through real subscriber:
    //    arm -> Working (incl. repeated Working & status reconciliation) -> Idle -> filtered PromptSuggestion!
    fixture
        .service
        .ext::<crate::config::ConfigState>()
        .lock()
        .agent
        .native_prompt_suggestions = true;
    #[cfg(debug_assertions)]
    {
        record_native_submit_diag(&fixture.service, &tab_id, true, true, true, true);
        record_native_sdk_diagnostic(
            &fixture.service,
            &tab_id,
            &serde_json::json!({
                "stage": "sdk_query",
                "optionPassed": true,
                "resumedHistory": true,
                "queryReused": true,
                "reuseReject": "none",
                "initAck": "ok",
                "querySends": 2
            }),
        );
    }
    arm("t-1");
    crate::service::agent_runtime::engine::test_support::publish_live_events(
        &fixture.service,
        &session,
        epoch,
        vec![
            turn_event("t-1", RuntimeTurnState::Working),
            turn_event("t-1", RuntimeTurnState::Working),
        ],
        20,
    )
    .await
    .unwrap();
    fixture.service.publish_authoritative_tab_statuses();
    crate::service::agent_runtime::engine::test_support::publish_live_events(
        &fixture.service,
        &session,
        epoch,
        vec![turn_event("t-1", RuntimeTurnState::Idle)],
        30,
    )
    .await
    .unwrap();
    // Filtered meta text and stale turn_id drop; valid post-result hint commits once; duplicate ignored.
    crate::service::agent_runtime::engine::test_support::publish_live_events(
        &fixture.service,
        &session,
        epoch,
        vec![
            suggestion_event("t-1", "looks good to me"),
            suggestion_event("t-stale", "Run focused tests"),
            suggestion_event("t-1", "Run focused tests"),
            suggestion_event("t-1", "Check git status"),
        ],
        40,
    )
    .await
    .unwrap();
    settle_native_sdk_tail(
        &fixture.service,
        &session,
        epoch,
        &serde_json::json!({
            "stage": "sdk_tail",
            "threadId": "thr-native",
            "turnId": "t-1",
            "outcome": "received",
            "mismatchCount": 1,
            "preResultSuggestions": 0,
            "idleSysState": 1,
            "idleOther": 0,
            "lastIdleKind": "sys_state",
            "initAck": "ok",
            "stageAtEnd": "post_result_tail"
        }),
    );
    settle_native_sdk_tail(
        &fixture.service,
        &session,
        epoch,
        &serde_json::json!({"threadId": "thr-native", "turnId": "t-1", "outcome": "timeout"}),
    );
    assert_eq!(
        fixture.service.get_prompt_suggestion(&tab_id),
        PromptSuggestionPayload::active(
            &tab_id,
            "thr-native:t-1".into(),
            "Run focused tests".into()
        )
    );
    #[cfg(debug_assertions)]
    {
        let diag = fixture
            .service
            .native_prompt_suggestion_diag_header(&tab_id)
            .expect("DEV diagnostic header recorded");
        assert!(
            diag.contains("req=1;owner=1;global=1;native=1;sdk_opt=1;resumed=1;reused=1;reuse_reject=none;init_ack=ok;q_sends=2;mismatch=1;pre_sugg=0;idle_state=1;idle_other=0;idle_kind=sys_state;sdk_stage=post_result_tail;sdk=received;")
        );
        assert!(!diag.contains("Run focused tests"));
        assert!(!diag.contains("thr-native"));
        assert!(diag.ends_with("sdk=received;host=delivered"));
    }

    #[cfg(debug_assertions)]
    record_native_submit_diag(&fixture.service, &tab_id, true, true, true, true);
    arm("t-timeout");
    crate::service::agent_runtime::engine::test_support::publish_live_events(
        &fixture.service,
        &session,
        epoch,
        vec![
            turn_event("t-timeout", RuntimeTurnState::Working),
            turn_event("t-timeout", RuntimeTurnState::Idle),
        ],
        45,
    )
    .await
    .unwrap();
    for (tail_epoch, thread, turn) in [
        (epoch + 1, "thr-native", "t-timeout"),
        (epoch, "thr-foreign", "t-timeout"),
        (epoch, "thr-native", "t-1"),
        (epoch, "thr-native", "t-timeout"),
    ] {
        settle_native_sdk_tail(
            &fixture.service,
            &session,
            tail_epoch,
            &serde_json::json!({"threadId": thread, "turnId": turn, "outcome": "timeout"}),
        );
        #[cfg(debug_assertions)]
        {
            let diag = fixture
                .service
                .native_prompt_suggestion_diag_header(&tab_id)
                .unwrap();
            if tail_epoch == epoch && thread == "thr-native" && turn == "t-timeout" {
                assert!(diag.ends_with("sdk=timeout;host=timeout"));
            } else {
                assert!(diag.ends_with("sdk=pending;host=pending"));
            }
        }
    }
    crate::service::agent_runtime::engine::test_support::publish_live_events(
        &fixture.service,
        &session,
        epoch,
        vec![suggestion_event("t-timeout", "Inspect the patch")],
        46,
    )
    .await
    .unwrap();
    assert_eq!(
        fixture.service.get_prompt_suggestion(&tab_id),
        PromptSuggestionPayload::empty(&tab_id)
    );

    // 3. Dismiss BEFORE Working arrives: Working -> Idle -> PromptSuggestion must NOT revive!
    arm("t-2");
    assert_eq!(
        fixture.service.get_prompt_suggestion(&tab_id),
        PromptSuggestionPayload::empty(&tab_id)
    );
    fixture.service.dismiss_prompt_suggestion(&tab_id);
    crate::service::agent_runtime::engine::test_support::publish_live_events(
        &fixture.service,
        &session,
        epoch,
        vec![
            turn_event("t-2", RuntimeTurnState::Working),
            turn_event("t-2", RuntimeTurnState::Idle),
            suggestion_event("t-2", "Must not revive"),
        ],
        50,
    )
    .await
    .unwrap();
    assert_eq!(
        fixture.service.get_prompt_suggestion(&tab_id),
        PromptSuggestionPayload::empty(&tab_id)
    );

    // 4. Subsequently started non-owner / unrelated turn revokes armed claim and cannot offer a hint.
    arm("t-3");
    crate::service::agent_runtime::engine::test_support::publish_live_events(
        &fixture.service,
        &session,
        epoch,
        vec![
            turn_event("t-non-owner", RuntimeTurnState::Working),
            turn_event("t-non-owner", RuntimeTurnState::Idle),
            suggestion_event("t-non-owner", "Non-owner suggestion"),
            suggestion_event("t-3", "Superseded owner suggestion"),
        ],
        60,
    )
    .await
    .unwrap();
    assert_eq!(
        fixture.service.get_prompt_suggestion(&tab_id),
        PromptSuggestionPayload::empty(&tab_id)
    );

    // 5. Explicit non-owner submit clear revokes prior active hint before Working -> Idle.
    arm("t-4");
    fixture.service.clear_prompt_suggestion(&tab_id);
    crate::service::agent_runtime::engine::test_support::publish_live_events(
        &fixture.service,
        &session,
        epoch,
        vec![
            turn_event("t-4", RuntimeTurnState::Working),
            turn_event("t-4", RuntimeTurnState::Idle),
            suggestion_event("t-4", "Cleared by non-owner"),
        ],
        70,
    )
    .await
    .unwrap();
    assert_eq!(
        fixture.service.get_prompt_suggestion(&tab_id),
        PromptSuggestionPayload::empty(&tab_id)
    );

    // 6. NeedsInput (Waiting/approval) cancels an armed native turn.
    arm("t-5");
    crate::service::agent_runtime::engine::test_support::publish_live_events(
        &fixture.service,
        &session,
        epoch,
        vec![
            turn_event("t-5", RuntimeTurnState::Working),
            turn_event("t-5", RuntimeTurnState::NeedsInput),
            turn_event("t-5", RuntimeTurnState::Idle),
            suggestion_event("t-5", "After approval prompt"),
        ],
        80,
    )
    .await
    .unwrap();
    assert_eq!(
        fixture.service.get_prompt_suggestion(&tab_id),
        PromptSuggestionPayload::empty(&tab_id)
    );
}
