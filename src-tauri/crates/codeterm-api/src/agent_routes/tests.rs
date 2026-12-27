mod launch_profiles;

use super::pair_headers::pair_params_from_headers;
use super::*;
use axum::http::HeaderMap;

#[test]
fn report_to_records_explicit_intent_and_legacy_targets_do_not() {
    for (input, explicit) in [
        (
            serde_json::json!({"report_to":"recipient"}),
            Some("recipient"),
        ),
        (
            serde_json::json!({"report_target_tab_id":"legacy-parent"}),
            None,
        ),
        (serde_json::json!({}), None),
    ] {
        let body: SpawnAgentBody = serde_json::from_value(input).unwrap();
        let params = super::spawn_request::into_params(body, Default::default(), None);
        assert_eq!(params.explicit_report_target.as_deref(), explicit);
    }
    let direct = codeterm_service_core::service::SpawnAgentParams::from_json(
        &serde_json::json!({"report_to":"recipient"}),
    )
    .unwrap();
    assert_eq!(direct.explicit_report_target.as_deref(), Some("recipient"));
}

#[test]
fn general_workspace_agent_refusal_keeps_typed_422_without_unclassified_retry_hint() {
    let code = codeterm_service_core::service::general_agent::GENERAL_WORKSPACE_AGENT_REFUSED;
    let message = format!("{code}: pass a project --workspace <id>");
    let refusal = SpawnRejection::from(message.clone());
    assert_eq!(refusal.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(refusal.body["error"]["code"], code);
    assert_eq!(refusal.body["error"]["message"], message);
    assert!(refusal.body["error"].get("class").is_none());
}

#[test]
fn neighbor_spawn_refusals_keep_their_typed_403_instead_of_spawn_failed() {
    for code in [
        "neighbor_capability_denied",
        "neighbor_forbidden",
        "neighbor_paused",
        "tab_requests_not_allowed",
        "neighbor_machine_access_unsupported",
    ] {
        let refusal = SpawnRejection::from(format!("{code}: opaque"));
        assert_eq!(refusal.status, StatusCode::FORBIDDEN);
        assert_eq!(refusal.body["error"]["code"], code);
    }
}

// A body-supplied or omitted caller must not bypass the pair hierarchy guard.
#[test]
fn orchestration_pair_rest_uses_tab_header_for_hierarchy_context() {
    let mut headers = HeaderMap::new();
    headers.insert("X-CodeTerm-Tab-Id", "worker-tab".parse().unwrap());
    let params = codeterm_orchestration::OrchestrationPairParams {
        spawned_by_tab_id: Some("forged-root-tab".into()),
        ..Default::default()
    };

    let params = pair_params_from_headers(
        &crate::auth::ActorHeaders::for_owner_test(headers.clone()),
        params,
    );

    assert_eq!(params.spawned_by_tab_id.as_deref(), Some("worker-tab"));
}

// The body is not an authority source for hierarchy identity.
#[test]
fn orchestration_pair_rest_discards_body_only_hierarchy_context() {
    let params = codeterm_orchestration::OrchestrationPairParams {
        spawned_by_tab_id: Some("forged-worker-tab".into()),
        ..Default::default()
    };

    let params = pair_params_from_headers(
        &crate::auth::ActorHeaders::for_owner_test(HeaderMap::new()),
        params,
    );

    assert!(params.spawned_by_tab_id.is_none());
}

#[test]
fn spawned_tab_owner_uses_authenticated_peer_identity() {
    let forged = codeterm_types::pty::RemoteOwnership {
        controller_title: "controller".into(),
        controller_tab_id: None,
        peer_id: "forged-peer".into(),
        peer_name: "Forged".into(),
        team: None,
    };
    let stamped = super::ownership_for_spawning_peer(Some(forged), "signed-peer", "Signed Peer");

    assert_eq!(stamped.peer_id, "signed-peer");
    assert_eq!(stamped.peer_name, "Signed Peer");
}

#[test]
fn configure_spawn_can_require_delivery_ack_without_naming_a_provider() {
    let body: SpawnAgentBody =
        serde_json::from_str(r#"{"task":"opaque-configure-token","require_delivery_ack":true}"#)
            .unwrap();
    assert!(body.require_delivery_ack);
    assert_eq!(body.agent, None);
    assert_eq!(body.task.as_deref(), Some("opaque-configure-token"));
}

#[test]
fn configure_spawn_refuses_unconfirmed_delivery() {
    assert!(require_no_pending_delivery(Some("Unconfirmed".into())).is_err());
}

#[test]
fn spawn_role_validation_treats_empty_strings_as_absent() {
    let role_probe = validate_spawn_role(None, Some("  ")).unwrap();
    assert!(role_probe.role.is_none());
    assert!(role_probe.role_profile.is_none());
}

#[test]
fn spawn_role_validation_rejects_unknown_role_with_body() {
    let (status, body) = validate_spawn_role(None, Some("Lead")).unwrap_err();
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(!body.is_empty());
}

#[test]
fn spawn_role_is_a_type_and_structural_literals_are_refused() {
    let planner = validate_spawn_role(None, Some("planner")).unwrap();
    assert_eq!(planner.role.as_deref(), Some("Manager"));
    assert_eq!(planner.role_profile.as_deref(), Some("planner"));
    let qa = validate_spawn_role(None, Some("qa")).unwrap();
    assert_eq!(qa.role.as_deref(), Some("Worker"));
    assert_eq!(qa.role_profile.as_deref(), Some("qa"));
    for literal in ["Manager", "Worker", "Orchestrator"] {
        assert_eq!(
            validate_spawn_role(None, Some(literal)).unwrap_err().0,
            StatusCode::BAD_REQUEST,
            "{literal}"
        );
    }
}

#[test]
fn spawn_rejection_serializes_a_structured_error_not_bare_text() {
    let rejection = SpawnRejection::from("checkout guard rejected: dirty worktree".to_string());
    assert_eq!(rejection.status, StatusCode::INTERNAL_SERVER_ERROR);
    let error = rejection.body.get("error").expect("error object present");
    assert_eq!(
        error.get("code").and_then(|v| v.as_str()),
        Some("spawn_failed")
    );
    assert_eq!(
        error.get("message").and_then(|v| v.as_str()),
        Some("checkout guard rejected: dirty worktree")
    );
    assert!(
        error
            .get("retry_hint")
            .and_then(|v| v.as_str())
            .is_some_and(|hint| !hint.is_empty()),
        "a caller must get a next-step, not just a message"
    );
    assert_eq!(
        rejection.body.get("ok").and_then(|v| v.as_bool()),
        Some(false)
    );
}

#[test]
fn mesh_refusal_classification_spawn_string_error_is_never_promised_transient() {
    let rejection = SpawnRejection::from("Unknown agent provider: 'x'".to_string());
    let error = rejection.body.get("error").expect("error object present");
    assert_eq!(
        error.get("class").and_then(|v| v.as_str()),
        Some(super::spawn_rejection::SPAWN_REFUSAL_CLASS_UNCLASSIFIED)
    );
}

#[tokio::test]
async fn unknown_authoritative_model_returns_structured_422_without_retry_hint() {
    let provider = BinaryProvider::new("rest-catalogue", "rest-catalogue", None)
        .with_authoritative_models(&["model-a", "model-b"]);
    codeterm_service_core::agent::model_catalog::register(
        provider.id,
        codeterm_service_core::agent::model_catalog::RegisteredDefaults {
            models: provider.models.clone(),
            default: provider.models.first().map(|model| model.id.clone()),
        },
    );
    let registry = codeterm_service_core::agent::registry::AgentRegistry::new();
    registry.register_provider(Box::new(provider));
    let rejection =
        super::model_error::validate_agent_model(&registry, "rest-catalogue", Some("model-z"))
            .expect_err("unknown authoritative ids are a REST refusal");
    let response = rejection.into_response();
    assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);

    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("REST error body is readable");
    let body: serde_json::Value = serde_json::from_slice(&body).expect("REST error body is JSON");
    let error = &body["error"];
    assert_eq!(body["ok"], false);
    assert_eq!(error["code"], "invalid_model");
    assert_eq!(error["type"], "invalid_model");
    assert_eq!(error["provider"], "rest-catalogue");
    assert_eq!(error["requested_model"], "model-z");
    assert_eq!(
        error["refresh_command"],
        "domios agent models rest-catalogue"
    );
    assert!(error["valid_model_ids"]
        .as_array()
        .is_some_and(|ids| !ids.is_empty()));
    assert!(error.get("retry_hint").is_none());
}

struct ListingShell;

impl codeterm_service_core::chatbackend::ChatBackendProvider for ListingShell {
    fn id(&self) -> &str {
        "local-shell"
    }

    fn open_session(
        &self,
        _: serde_json::Value,
    ) -> Result<String, codeterm_service_core::chatbackend::ChatBackendError> {
        Ok("session".into())
    }

    fn send_message(
        &self,
        _: &str,
        _: &str,
    ) -> Result<(), codeterm_service_core::chatbackend::ChatBackendError> {
        Ok(())
    }

    fn poll(
        &self,
        _: &str,
        _: Option<&str>,
    ) -> Result<
        codeterm_service_core::agent::chat_types::StructuredChat,
        codeterm_service_core::chatbackend::ChatBackendError,
    > {
        Ok(codeterm_service_core::agent::chat_types::StructuredChat::default())
    }

    fn close_session(
        &self,
        _: &str,
    ) -> Result<(), codeterm_service_core::chatbackend::ChatBackendError> {
        Ok(())
    }

    fn list_models(
        &self,
    ) -> Result<
        Vec<codeterm_service_core::agent::provider::ModelInfo>,
        codeterm_service_core::chatbackend::ChatBackendError,
    > {
        Ok(vec![codeterm_service_core::agent::provider::ModelInfo {
            default_reasoning_effort: None,
            id: "qwen".into(),
            display_name: "Qwen".into(),
            description: None,
            available: None,
            availability: None,
            primary: None,
            featured: None,
            badge: None,
            group: None,
            reasoning_efforts: None,
        }])
    }

    fn display_name(&self) -> &str {
        "Local Shell"
    }

    fn spawnable(&self) -> bool {
        true
    }
}

/// A registered chatBackend that must stay hidden from the new-session picker.
struct BackendOnlyShell;

impl codeterm_service_core::chatbackend::ChatBackendProvider for BackendOnlyShell {
    fn id(&self) -> &str {
        "npc"
    }

    fn open_session(
        &self,
        _: serde_json::Value,
    ) -> Result<String, codeterm_service_core::chatbackend::ChatBackendError> {
        Ok("session".into())
    }

    fn send_message(
        &self,
        _: &str,
        _: &str,
    ) -> Result<(), codeterm_service_core::chatbackend::ChatBackendError> {
        Ok(())
    }

    fn poll(
        &self,
        _: &str,
        _: Option<&str>,
    ) -> Result<
        codeterm_service_core::agent::chat_types::StructuredChat,
        codeterm_service_core::chatbackend::ChatBackendError,
    > {
        Ok(codeterm_service_core::agent::chat_types::StructuredChat::default())
    }

    fn close_session(
        &self,
        _: &str,
    ) -> Result<(), codeterm_service_core::chatbackend::ChatBackendError> {
        Ok(())
    }

    fn list_models(
        &self,
    ) -> Result<
        Vec<codeterm_service_core::agent::provider::ModelInfo>,
        codeterm_service_core::chatbackend::ChatBackendError,
    > {
        Ok(Vec::new())
    }
}

fn facade_with(
    shells: &[(
        &str,
        std::sync::Arc<dyn codeterm_service_core::chatbackend::ChatBackendProvider>,
    )],
) -> codeterm_service_core::provider::ProviderRegistry {
    let agents = std::sync::Arc::new(codeterm_service_core::agent::registry::AgentRegistry::new());
    let backends =
        std::sync::Arc::new(codeterm_service_core::chatbackend::ChatBackendRegistry::new());
    for (id, shell) in shells {
        backends.register_and_wait(*id, shell.clone());
    }
    codeterm_service_core::provider::ProviderRegistry::new(agents, backends)
}

#[test]
fn provider_listing_includes_spawnable_chatbackend_tagged_transport() {
    let registry = facade_with(&[("local-shell", std::sync::Arc::new(ListingShell))]);
    let listing = super::list_agent_provider_values(&registry);
    let shell = listing
        .iter()
        .find(|p| p.get("id").and_then(|v| v.as_str()) == Some("local-shell"))
        .expect("registered spawnable chatBackend shell is listed");

    assert!(shell.get("kind").is_none());
    assert_eq!(shell["transport"], "chat_backend");
    assert_eq!(shell["cli_status"]["required"], false);
    assert!(shell["cli_status"]["binary"].is_null());
    assert_eq!(shell["display_name"], "Local Shell");
    assert_eq!(shell["available_models"][0]["id"], "qwen");
}

#[test]
fn provider_listing_hides_non_spawnable_chatbackends() {
    let registry = facade_with(&[
        ("local-shell", std::sync::Arc::new(ListingShell)),
        ("npc", std::sync::Arc::new(BackendOnlyShell)),
    ]);
    let listing = super::list_agent_provider_values(&registry);

    assert!(
        listing
            .iter()
            .any(|p| p.get("id").and_then(|v| v.as_str()) == Some("local-shell")),
        "spawnable shell is listed"
    );
    assert!(
        !listing
            .iter()
            .any(|p| p.get("id").and_then(|v| v.as_str()) == Some("npc")),
        "non-spawnable backend must NOT be listed"
    );
}

/// A PTY agent whose declared launch binary is whatever the fixture says, so
/// enumeration can be asked about a machine that has it and one that does not.
struct BinaryProvider {
    id: &'static str,
    binary_name: &'static str,
    cli_binary: Option<&'static str>,
    models: Vec<codeterm_service_core::agent::provider::ModelInfo>,
    model_catalogue: codeterm_service_core::agent::provider::ModelCatalogueCapability,
}

impl BinaryProvider {
    fn new(id: &'static str, binary_name: &'static str, cli_binary: Option<&'static str>) -> Self {
        Self {
            id,
            binary_name,
            cli_binary,
            models: Vec::new(),
            model_catalogue: Default::default(),
        }
    }

    fn with_authoritative_models(mut self, ids: &[&str]) -> Self {
        self.model_catalogue =
            codeterm_service_core::agent::provider::ModelCatalogueCapability::authoritative();
        self.models = ids
            .iter()
            .map(|id| codeterm_service_core::agent::provider::ModelInfo {
                default_reasoning_effort: None,
                id: (*id).into(),
                display_name: (*id).into(),
                description: None,
                available: None,
                availability: None,
                primary: None,
                featured: None,
                badge: None,
                group: None,
                reasoning_efforts: None,
            })
            .collect();
        self
    }
}

impl codeterm_service_core::agent::provider::AgentProvider for BinaryProvider {
    fn id(&self) -> &str {
        self.id
    }

    fn display_name(&self) -> &str {
        self.id
    }

    fn binary_name(&self) -> &str {
        self.binary_name
    }

    fn build_launch_command(
        &self,
        _: &codeterm_service_core::agent::provider::AgentLaunchParams,
    ) -> String {
        self.id.into()
    }

    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }

    fn readiness_strategy(&self) -> codeterm_service_core::agent::provider::ReadinessStrategy {
        codeterm_service_core::agent::provider::ReadinessStrategy::FixedDelay {
            duration: std::time::Duration::ZERO,
        }
    }

    fn task_delivery(&self) -> codeterm_service_core::agent::provider::TaskDelivery {
        codeterm_service_core::agent::provider::TaskDelivery::PtyInput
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

    fn cli_binary(&self) -> Option<&str> {
        self.cli_binary
    }

    fn available_models(&self) -> Vec<codeterm_service_core::agent::provider::ModelInfo> {
        self.models.clone()
    }

    fn model_catalogue_capability(
        &self,
    ) -> codeterm_service_core::agent::provider::ModelCatalogueCapability {
        self.model_catalogue.clone()
    }
}

fn facade_with_agent(
    provider: BinaryProvider,
) -> codeterm_service_core::provider::ProviderRegistry {
    if !provider.models.is_empty() {
        codeterm_service_core::agent::model_catalog::register(
            provider.id,
            codeterm_service_core::agent::model_catalog::RegisteredDefaults {
                models: provider.models.clone(),
                default: provider.models.first().map(|model| model.id.clone()),
            },
        );
    }
    let agents = std::sync::Arc::new(codeterm_service_core::agent::registry::AgentRegistry::new());
    agents.register_provider(Box::new(provider));
    let backends =
        std::sync::Arc::new(codeterm_service_core::chatbackend::ChatBackendRegistry::new());
    codeterm_service_core::provider::ProviderRegistry::new(agents, backends)
}

fn listed(listing: &[serde_json::Value], id: &str) -> serde_json::Value {
    listing
        .iter()
        .find(|p| p.get("id").and_then(|v| v.as_str()) == Some(id))
        .unwrap_or_else(|| panic!("provider {id} is listed"))
        .clone()
}

/// Registration says a provider exists; only a probe says it can run here. The
/// row must carry what was observed, not what was registered.
#[test]
fn provider_listing_states_what_it_observed_about_the_launch_binary() {
    let registry = facade_with_agent(BinaryProvider::new(
        "listing-missing-cli",
        "codeterm-definitely-missing-provider-cli",
        Some("codeterm-definitely-missing-provider-cli"),
    ));
    let listing = super::list_agent_provider_values(&registry);

    assert_eq!(
        listed(&listing, "listing-missing-cli")["availability"],
        serde_json::json!("unavailable")
    );
}

/// Enumeration observes the launch hook even when install metadata is absent.
#[test]
fn provider_listing_uses_binary_name_not_optional_install_metadata() {
    let registry = facade_with_agent(BinaryProvider::new(
        "listing-without-install-metadata",
        "codeterm-definitely-missing-provider-hook",
        None,
    ));
    let listing = super::list_agent_provider_values(&registry);

    assert_eq!(
        listed(&listing, "listing-without-install-metadata")["availability"],
        serde_json::json!("unavailable")
    );
}

#[test]
fn agent_models_reports_per_model_default() {
    let mut provider = BinaryProvider::new(
        "model-default-fixture",
        "codeterm-missing-model-default-fixture",
        None,
    )
    .with_authoritative_models(&["gpt-5.6-sol"]);
    provider.models[0].reasoning_efforts = Some(vec![
        codeterm_service_core::agent::provider::ReasoningEffortInfo {
            id: "low".into(),
            display_name: "Low".into(),
            description: None,
        },
        codeterm_service_core::agent::provider::ReasoningEffortInfo {
            id: "medium".into(),
            display_name: "Medium".into(),
            description: None,
        },
    ]);
    provider.models[0].default_reasoning_effort = Some("low".into());
    let registry = facade_with_agent(provider);
    let listing = super::list_agent_provider_values(&registry);

    assert_eq!(
        listed(&listing, "model-default-fixture")["available_models"][0]
            ["default_reasoning_effort"],
        "low"
    );
}

/// The wire carries all three states. A reader that only ever sees two would
/// have to invent one, which is the collapse this slice removes.
#[test]
fn unknown_is_a_wire_state_of_its_own_not_a_synonym_for_unavailable() {
    let mut descriptor =
        super::list_agent_provider_values(&facade_with_agent(BinaryProvider::new(
            "listing-unknown",
            "codeterm-definitely-missing-provider-cli",
            Some("codeterm-definitely-missing-provider-cli"),
        )))
        .remove(0);
    descriptor["availability"] = serde_json::json!("unknown");
    // Debug listings overlay stub_replay, which the descriptor itself does not carry.
    descriptor.as_object_mut().unwrap().remove("stub_replay");

    let parsed: codeterm_service_core::agent::provider::ProviderDescriptor =
        serde_json::from_value(descriptor).unwrap();
    assert_eq!(
        parsed.availability,
        codeterm_service_core::agent::provider::ProviderAvailability::Unknown
    );
    assert_ne!(
        parsed.availability,
        codeterm_service_core::agent::provider::ProviderAvailability::Unavailable
    );
}

/// Enumeration must answer with the SHARED resolver. A private ladder would
/// drift from it exactly on the machines where the two disagree.
#[test]
fn enumeration_agrees_with_the_shared_resolver() {
    const BINARY: &str = "codeterm-definitely-missing-provider-cli";
    let registry = facade_with_agent(BinaryProvider::new(
        "listing-shared-resolver",
        BINARY,
        Some(BINARY),
    ));

    let listed = registry.describe_all().remove(0).availability;
    let shared = codeterm_service_core::agent::provider::ProviderAvailability::from_resolution(
        &codeterm_plugin::js_runtime::probe_bin_with_extra_dirs(BINARY, &[]).resolution,
    );
    assert_eq!(
        listed, shared,
        "the row must be the shared resolver's verdict, not a second ladder's"
    );
}

mod spawn_input;

#[test]
fn cwd_refusal_is_unprocessable_not_server_error() {
    let rejection = SpawnRejection::from(codeterm_service_core::service::CwdRefusal {
        path: "/missing".into(),
        workspace_id: Some("ws".into()),
        workspace_name: Some("project".into()),
        problem: "does not exist".into(),
        missing: true,
    });
    assert_eq!(rejection.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(rejection.body["error"]["code"], "workspace_cwd_missing");
    assert_eq!(
        rejection.body["error"]["class"],
        "requires_workspace_repair"
    );
}

#[tokio::test]
async fn agent_routes_host_mcp_cannot_send_or_report_as_foreign_tab() {
    use codeterm_service_core::multiplexer::state::MultiplexerState;
    let (mux, tab) = MultiplexerState::new();
    let fixture = codeterm_neighbors_service::test_support::fixture(mux);
    let state = crate::test_support::app_state(&fixture);
    let credential = state
        .svc
        .frontend_pty_env(Some(&tab))
        .expect("fixture tab environment")
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    for (method, body) in [
        (
            "tab.send_text",
            serde_json::json!({"tab_id":"target","source_tab":"foreign","text":"opaque"}),
        ),
        (
            "agent.report",
            serde_json::json!({"tab_id":"foreign","message":"opaque"}),
        ),
    ] {
        let mut headers = HeaderMap::new();
        headers.insert(
            "authorization",
            format!("Bearer {credential}").parse().unwrap(),
        );
        let request =
            serde_json::from_value(serde_json::json!({"method":method,"params":body})).unwrap();
        let error = crate::cli_rpc_routes::dispatch(
            axum::extract::State(state.clone()),
            axum::extract::ConnectInfo(std::net::SocketAddr::from(([127, 0, 0, 1], 43210))),
            headers,
            axum::Json(request),
        )
        .await
        .unwrap_err();
        assert_eq!(error.0, StatusCode::FORBIDDEN);
        assert_eq!(
            error.1 .0["error"]["message"],
            "Caller tab does not match its credential"
        );
    }
}

#[tokio::test]
async fn outbound_report_snapshot_is_sender_scoped_and_never_consumes_recipient_receipts() {
    use codeterm_service_core::agent::reports::{
        AgentReportHostMetadata, ReportDetails, ReportSenderPosition,
    };
    use codeterm_service_core::multiplexer::state::MultiplexerState;

    let (mut mux, sender) = MultiplexerState::new();
    {
        let tab = mux.get_tab_mut(&sender).unwrap();
        tab.agent_session_id = Some("sender-session".into());
        tab.session_binding_nonce = Some("sender-nonce".into());
    }
    let fixture = codeterm_neighbors_service::test_support::fixture(mux);
    let state = crate::test_support::app_state(&fixture);
    let recipient = "recipient-tab";
    let report = state
        .svc
        .report_store
        .lock()
        .add_detailed_with_host_metadata(
            recipient,
            &sender,
            "Sender",
            "opaque lifecycle notice",
            ReportDetails::default(),
            None,
            AgentReportHostMetadata {
                sender_position: Some(ReportSenderPosition {
                    source_session_id: "source-session".into(),
                    message_id: "ack-row".into(),
                }),
                kind: Some("dispatch_ready".into()),
            },
        );

    let mut sender_headers = HeaderMap::new();
    sender_headers.insert("x-codeterm-tab-id", sender.parse().unwrap());
    sender_headers.insert("x-codeterm-session-id", "sender-session".parse().unwrap());
    sender_headers.insert("x-codeterm-binding-nonce", "sender-nonce".parse().unwrap());
    sender_headers.insert(
        "accept",
        "application/vnd.domios.agent-reports.outbound+json"
            .parse()
            .unwrap(),
    );
    let snapshot = super::get_reports(
        AxumState(state.clone()),
        sender_headers.clone(),
        Path(sender.clone()),
        Query(ReportsQuery { clear: None }),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(snapshot.as_array().unwrap().len(), 1);
    assert_eq!(snapshot[0]["target_tab_id"], recipient);
    assert_eq!(snapshot[0]["report"]["id"], report.id);
    assert_eq!(snapshot[0]["report"]["timestamp"], report.timestamp);
    assert_eq!(
        snapshot[0]["report"]["sender_position"]["message_id"],
        "ack-row"
    );
    assert_eq!(snapshot[0]["report"]["kind"], "dispatch_ready");

    let repeated = super::get_reports(
        AxumState(state.clone()),
        sender_headers.clone(),
        Path(sender.clone()),
        Query(ReportsQuery { clear: None }),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(repeated, snapshot, "outbound reads are non-consuming");

    let received = super::get_reports(
        AxumState(state.clone()),
        HeaderMap::new(),
        Path(recipient.into()),
        Query(ReportsQuery { clear: Some(false) }),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(received[0]["from_tab_id"], sender);
    assert_eq!(received[0]["id"], report.id);

    let mut foreign_headers = HeaderMap::new();
    foreign_headers.insert("x-codeterm-tab-id", "other-tab".parse().unwrap());
    foreign_headers.insert(
        "accept",
        "application/vnd.domios.agent-reports.outbound+json"
            .parse()
            .unwrap(),
    );
    let refused = super::get_reports(
        AxumState(state.clone()),
        foreign_headers,
        Path(sender.clone()),
        Query(ReportsQuery { clear: None }),
    )
    .await
    .unwrap_err();
    assert_eq!(refused.0, StatusCode::FORBIDDEN);

    let mut remote_headers = HeaderMap::new();
    remote_headers.insert("x-codeterm-tab-id", "mesh:peer/remote-tab".parse().unwrap());
    remote_headers.insert("x-codeterm-session-id", "remote-session".parse().unwrap());
    remote_headers.insert("x-codeterm-binding-nonce", "remote-nonce".parse().unwrap());
    remote_headers.insert(
        "accept",
        "application/vnd.domios.agent-reports.outbound+json"
            .parse()
            .unwrap(),
    );
    let remote_read = super::get_reports(
        AxumState(state.clone()),
        remote_headers,
        Path("mesh:peer/remote-tab".into()),
        Query(ReportsQuery { clear: None }),
    )
    .await
    .unwrap_err();
    assert_eq!(remote_read.0, StatusCode::FORBIDDEN);

    let mut stale_binding_headers = sender_headers.clone();
    stale_binding_headers.insert(
        "x-codeterm-binding-nonce",
        "replaced-nonce".parse().unwrap(),
    );
    let stale_binding = super::get_reports(
        AxumState(state.clone()),
        stale_binding_headers,
        Path(sender.clone()),
        Query(ReportsQuery { clear: None }),
    )
    .await
    .unwrap_err();
    assert_eq!(stale_binding.0, StatusCode::FORBIDDEN);

    let consuming_outbound = super::get_reports(
        AxumState(state.clone()),
        sender_headers.clone(),
        Path(sender.clone()),
        Query(ReportsQuery { clear: Some(true) }),
    )
    .await
    .unwrap_err();
    assert_eq!(consuming_outbound.0, StatusCode::BAD_REQUEST);

    let cleared_recipient = super::get_reports(
        AxumState(state.clone()),
        HeaderMap::new(),
        Path(recipient.into()),
        Query(ReportsQuery { clear: Some(true) }),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(cleared_recipient[0]["id"], report.id);
    let still_outbound = super::get_reports(
        AxumState(state),
        sender_headers,
        Path(sender.clone()),
        Query(ReportsQuery { clear: None }),
    )
    .await
    .unwrap()
    .0;
    assert_eq!(still_outbound, snapshot);
}

#[test]
fn sandbox_spawn_refusal_preserves_typed_rest_code_and_human_message() {
    let rejection = SpawnRejection::from(
        codeterm_service_core::service::spawn_params::SpawnTargetRefusal::ExecutionSandbox {
            provider: "opaque-runtime".into(),
            message: "opaque confinement refusal".into(),
        },
    );
    assert_eq!(rejection.status, StatusCode::UNPROCESSABLE_ENTITY);
    assert_eq!(
        rejection.body["error"]["code"],
        "execution_sandbox_unsupported"
    );
    assert_eq!(
        rejection.body["error"]["message"],
        "opaque confinement refusal"
    );
}
