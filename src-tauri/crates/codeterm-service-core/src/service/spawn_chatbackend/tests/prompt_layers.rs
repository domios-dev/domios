use crate::chatbackend::{ChatBackendError, ChatBackendProvider};

#[test]
fn manager_prompt_layers_survive_factory_routing_and_config_only_rebinding() {
    use crate::service::orchestrator::{SpawnAgentParams, ROLE_AUTHORITY};
    use crate::service::spawn::{SpawnTabSpec, TabCommand};
    let (fixture, plan, _, owner) = crate::service::plan_authority::test_fixture::fixture();
    let tab = owner.tab_id.as_deref().unwrap();
    let registry = crate::chatbackend::ChatBackendRegistry::new();
    registry.register("manager-layers", std::sync::Arc::new(Backend));
    let params = SpawnAgentParams {
        agent: Some("manager-layers".into()),
        role: Some("Manager".into()),
        role_profile: Some("planner".into()),
        system_prompt: Some("opaque-custom-4e8".into()),
        manager_bootstrap: Some(crate::service::role_identity::ManagerBootstrapInputs {
            role: "Orchestrator".into(),
            role_kind: "orchestrator".into(),
            team_id: "old-team-opaque".into(),
            team_name: "old-name-opaque".into(),
            plan_id: plan,
            project: "opaque-project".into(),
            coordination: None,
        }),
        ..Default::default()
    };

    let previous = params.manager_bootstrap.as_ref().unwrap().compose();
    let spec = SpawnTabSpec::from_agent_params_with_chatbackends(&registry, params);
    let mut launch = spec.chatbackend_launch.unwrap();
    let TabCommand::ChatBackend { mut config, .. } = spec.command else {
        panic!("chat backend")
    };
    assert_eq!(
        launch
            .params
            .chatbackend_prompt_layers
            .as_ref()
            .unwrap()
            .host_system_prompt
            .as_deref(),
        config["hostSystemPrompt"].as_str()
    );
    let original_host = config["hostSystemPrompt"].as_str().unwrap().to_owned();
    assert!(original_host.contains(ROLE_AUTHORITY));
    assert!(original_host.contains(&previous));
    for from_config in [false, true] {
        let mut candidate = config.clone();
        if from_config {
            launch.params.chatbackend_prompt_layers = None;
        }
        super::super::runtime_launch::bind_launch_prompt_layers(
            &fixture.service,
            tab,
            &mut candidate,
            Some(&launch),
            false,
            true,
        )
        .unwrap();
        let rebound = candidate["hostSystemPrompt"].as_str().unwrap();
        assert!(!rebound.contains(&previous));
        assert_ne!(rebound, original_host);
        assert_eq!(candidate["customPrompt"], "opaque-custom-4e8");
    }
    config["hostSystemPrompt"] = serde_json::json!(ROLE_AUTHORITY);
    assert!(super::super::runtime_launch::bind_launch_prompt_layers(
        &fixture.service,
        tab,
        &mut config,
        Some(&launch),
        false,
        true
    )
    .is_err());
}
struct Backend;

impl ChatBackendProvider for Backend {
    fn id(&self) -> &str {
        "manager-layers"
    }
    fn spawnable(&self) -> bool {
        true
    }
    fn supports_session_config(&self) -> bool {
        true
    }
    fn open_session(&self, _: serde_json::Value) -> Result<String, ChatBackendError> {
        Ok("session".into())
    }
    fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }
    fn poll(
        &self,
        _: &str,
        _: Option<&str>,
    ) -> Result<crate::agent::chat_types::StructuredChat, ChatBackendError> {
        Ok(Default::default())
    }
    fn close_session(&self, _: &str) -> Result<(), ChatBackendError> {
        Ok(())
    }
    fn list_models(&self) -> Result<Vec<crate::agent::provider::ModelInfo>, ChatBackendError> {
        Ok(vec![])
    }
}
