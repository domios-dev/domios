use std::sync::Arc;

use codeterm_plugin::agent_commands::{
    AgentCommandProvider, AgentCommandRegistry, AgentCommandResult,
};
use codeterm_plugin::agent_verbs::AgentVerbCatalog;
use codeterm_plugin::specializations::{
    PluginSpecializationDescriptor, SpecializationRegistry, VerifiedPluginVerb,
};
use codeterm_team_package::specialization::{
    SpecializationContextConfig, SpecializationContextMode, SpecializationProfile,
    SpecializationPromptMode, SpecializationToolPolicy, SpecializationToolsConfig,
};
use serde_json::json;

use crate::service::team_roles::{SpecializationRevisionRequest, TeamRoleStore};

use super::*;
use crate::service::tab_transport_chat::{
    build_chatbackend_open_session_ctx, open_chatbackend_session,
};

struct StubCommandProvider {
    id: String,
    granted: bool,
    verbs: Option<Vec<String>>,
    read_only: Vec<String>,
}

impl AgentCommandProvider for StubCommandProvider {
    fn id(&self) -> &str {
        &self.id
    }

    fn granted(&self) -> bool {
        self.granted
    }

    fn catalog(&self) -> Option<AgentVerbCatalog> {
        self.verbs
            .as_ref()
            .map(|verbs| AgentVerbCatalog::compose(&self.id, &self.id, None, verbs, None, &[]))
    }

    fn is_read_only_verb(&self, verb: &str) -> bool {
        self.read_only.iter().any(|entry| entry == verb)
    }

    fn on_agent_command(
        &self,
        _: &str,
        _: &str,
        _: &[String],
        _: Option<&str>,
    ) -> Result<AgentCommandResult, String> {
        Ok(AgentCommandResult {
            result: String::new(),
            catalogue_changed: false,
        })
    }
}

fn df_descriptor(granted: bool) -> PluginSpecializationDescriptor {
    PluginSpecializationDescriptor {
        plugin_id: "dwarf-fortress".into(),
        plugin_version: "1.0.0".into(),
        source: "plugin:dwarf-fortress".into(),
        profile: SpecializationProfile {
            id: "fortress-overseer".into(),
            harness: "rotterdom".into(),
            display_name: Some("Fortress Overseer".into()),
            summary: Some("Manages fortress labor.".into()),
            base_prompt: Some("Oversee the fortress.".into()),
            prompt_mode: Some(SpecializationPromptMode::Normal),
            context: Some(SpecializationContextConfig {
                mode: SpecializationContextMode::Compact,
                window_tokens: Some(16_000),
                compact_threshold: Some(0.75),
                compact_instructions: Some("Keep stockpile counts and noble mandates.".into()),
                reserve_output_tokens: Some(2048),
                keep_recent_turns: Some(6),
                pinned_state: None,
                pin_initial_user_turn: None,
            }),
            tools: Some(SpecializationToolsConfig {
                policy: SpecializationToolPolicy::Exclusive,
                allow: vec!["plugin:dwarf-fortress:status".into()],
                deny: vec![],
            }),
        },
        plugin_verbs: vec![VerifiedPluginVerb {
            plugin: "dwarf-fortress".into(),
            verb: "status".into(),
            usage: "status [--json]".into(),
            read_only: true,
        }],
        agent_commands_granted: granted,
    }
}

fn identity() -> SessionIdentity {
    SessionIdentity {
        tab_id: "tab-orch-1".into(),
        team_id: Some("team_alpha".into()),
        cwd: "/projects/fortress".into(),
        role: Some("orchestrator".into()),
    }
}

#[test]
fn open_session_ctx_delivers_host_identity_validated_specialization_and_preserves_prompt_layers() {
    let root = tempfile::tempdir().unwrap();
    let role_store = TeamRoleStore::new(root.path());
    let spec_registry = SpecializationRegistry::new();
    spec_registry.register("dwarf-fortress", Arc::new(vec![df_descriptor(true)]));
    let cmds = AgentCommandRegistry::new();
    cmds.register(
        "dwarf-fortress",
        Arc::new(StubCommandProvider {
            id: "dwarf-fortress".into(),
            granted: true,
            verbs: Some(vec!["status [--json]".into()]),
            read_only: vec!["status".into()],
        }),
    );

    role_store
        .revise_specialization(
            "team_alpha",
            "orchestrator",
            SpecializationRevisionRequest {
                harness: "rotterdom".into(),
                profile_id: "fortress-overseer".into(),
                source: "plugin:dwarf-fortress".into(),
                summary: Some("Team lead overseer".into()),
                profile_data: None,
                expected_revision: Some(0),
                reason: Some("Bind fortress plugin profile".into()),
            },
            "owner",
            100,
        )
        .unwrap();

    let id = identity();
    let config = json!({
        "hostSystemPrompt": "opaque-layer-2-host",
        "customPrompt": "opaque-layer-3-custom",
        "promptMode": "normal",
        "identity": { "tabId": "spoofed", "cwd": "/spoofed" }
    });
    let resolved = resolve_session_specialization(
        "rotterdom",
        &id,
        &config,
        &role_store,
        Some(&spec_registry),
        Some(&cmds),
    )
    .expect("team binding resolves")
    .expect("specialization present");

    let mut ctx = build_chatbackend_open_session_ctx(
        &id.tab_id,
        Some("ws-1"),
        Some("/pad/tab-orch-1"),
        config,
        true,
    );
    attach_open_session_context(&mut ctx, &id, Some(&resolved));

    assert_eq!(ctx["systemPrompt"], "opaque-layer-2-host");
    assert_eq!(ctx["customPrompt"], "opaque-layer-3-custom");
    assert_eq!(ctx["promptMode"], "normal");
    assert_eq!(ctx["identity"]["tabId"], "tab-orch-1");
    assert_eq!(ctx["identity"]["teamId"], "team_alpha");
    assert_eq!(ctx["identity"]["cwd"], "/projects/fortress");
    assert_eq!(ctx["identity"]["role"], "orchestrator");
    assert!(ctx["config"].get("identity").is_none());

    assert_eq!(ctx["specialization"]["id"], "fortress-overseer");
    assert_eq!(ctx["specialization"]["source"], "plugin:dwarf-fortress");
    assert_eq!(ctx["specialization"]["revision"], 1);
    assert_eq!(ctx["specialization"]["summary"], "Team lead overseer");
    assert_eq!(
        ctx["specialization"]["context"]["compactInstructions"],
        "Keep stockpile counts and noble mandates."
    );
    assert_eq!(ctx["specialization"]["tools"]["policy"], "exclusive");
    assert_eq!(ctx["specialization"]["pluginVerbs"][0]["verb"], "status");
    assert_eq!(ctx["specialization"]["pluginVerbs"][0]["readOnly"], true);
}

#[test]
fn specialization_precedence_and_fail_closed_refusals() {
    let root = tempfile::tempdir().unwrap();
    let role_store = TeamRoleStore::new(root.path());
    let spec_registry = SpecializationRegistry::new();
    spec_registry.register("dwarf-fortress", Arc::new(vec![df_descriptor(true)]));
    let cmds = AgentCommandRegistry::new();
    cmds.register(
        "dwarf-fortress",
        Arc::new(StubCommandProvider {
            id: "dwarf-fortress".into(),
            granted: true,
            verbs: Some(vec!["status [--json]".into()]),
            read_only: vec!["status".into()],
        }),
    );

    let team_profile = SpecializationProfile {
        id: "audio-lead".into(),
        harness: "rotterdom".into(),
        display_name: Some("Audio Lead".into()),
        summary: Some("Audio coordinator".into()),
        base_prompt: Some("Mix audio stems.".into()),
        prompt_mode: Some(SpecializationPromptMode::FullCustom),
        context: Some(SpecializationContextConfig {
            mode: SpecializationContextMode::Limited,
            window_tokens: Some(8_000),
            compact_threshold: None,
            compact_instructions: None,
            reserve_output_tokens: Some(1024),
            keep_recent_turns: Some(3),
            pinned_state: None,
            pin_initial_user_turn: Some(true),
        }),
        tools: Some(SpecializationToolsConfig {
            policy: SpecializationToolPolicy::Exclusive,
            allow: vec!["plugin:dwarf-fortress:status".into()],
            deny: vec!["shell".into()],
        }),
    };
    role_store
        .revise_specialization(
            "team_alpha",
            "orchestrator",
            SpecializationRevisionRequest {
                harness: "rotterdom".into(),
                profile_id: "audio-lead".into(),
                source: "team".into(),
                summary: None,
                profile_data: Some(team_profile),
                expected_revision: Some(0),
                reason: None,
            },
            "owner",
            100,
        )
        .unwrap();

    let id = identity();

    // Team binding wins over plain bundled preset.
    let from_team = resolve_session_specialization(
        "rotterdom",
        &id,
        &json!({ "preset": "bundled-default" }),
        &role_store,
        Some(&spec_registry),
        Some(&cmds),
    )
    .unwrap()
    .expect("team binding wins");
    assert_eq!(from_team.id, "audio-lead");
    assert_eq!(from_team.source, "team");
    assert_eq!(from_team.plugin_verbs.len(), 1);
    assert!(from_team.plugin_verbs[0].read_only);

    // Explicit session specialization overrides Team binding.
    let from_session = resolve_session_specialization(
        "rotterdom",
        &id,
        &json!({
            "specialization": {
                "source": "plugin:dwarf-fortress",
                "profile": "fortress-overseer"
            }
        }),
        &role_store,
        Some(&spec_registry),
        Some(&cmds),
    )
    .unwrap()
    .expect("explicit session wins");
    assert_eq!(from_session.id, "fortress-overseer");
    assert_eq!(from_session.source, "plugin:dwarf-fortress");

    // Privilege-broadening / unknown field in session specialization fails closed.
    let bad_field = resolve_session_specialization(
        "rotterdom",
        &id,
        &json!({
            "specialization": {
                "profile": "fortress-overseer",
                "permissions": { "network": true }
            }
        }),
        &role_store,
        Some(&spec_registry),
        Some(&cmds),
    )
    .unwrap_err();
    assert!(bad_field.contains("specialization_invalid"), "{bad_field}");

    // Unknown plugin profile fails closed.
    let missing = resolve_session_specialization(
        "rotterdom",
        &id,
        &json!({
            "specialization": {
                "source": "plugin:dwarf-fortress",
                "profile": "unknown-profile"
            }
        }),
        &role_store,
        Some(&spec_registry),
        Some(&cmds),
    )
    .unwrap_err();
    assert!(missing.contains("specialization_not_found"), "{missing}");

    // Ungranted plugin fails closed.
    let ungranted_cmds = AgentCommandRegistry::new();
    ungranted_cmds.register(
        "dwarf-fortress",
        Arc::new(StubCommandProvider {
            id: "dwarf-fortress".into(),
            granted: false,
            verbs: Some(vec!["status".into()]),
            read_only: vec![],
        }),
    );
    let ungranted = resolve_session_specialization(
        "rotterdom",
        &id,
        &json!({
            "specialization": {
                "source": "plugin:dwarf-fortress",
                "profile": "fortress-overseer"
            }
        }),
        &role_store,
        Some(&spec_registry),
        Some(&ungranted_cmds),
    )
    .unwrap_err();
    assert!(
        ungranted.contains("specialization_plugin_ungranted"),
        "{ungranted}"
    );

    // Missing AgentCommandRegistry fails closed.
    let no_registry = resolve_session_specialization(
        "rotterdom",
        &id,
        &json!({
            "specialization": {
                "source": "plugin:dwarf-fortress",
                "profile": "fortress-overseer"
            }
        }),
        &role_store,
        Some(&spec_registry),
        None,
    )
    .unwrap_err();
    assert!(
        no_registry.contains("specialization_plugin_ungranted"),
        "{no_registry}"
    );

    // Granted plugin with no agentVerb catalog fails closed when Team profile references a verb.
    let catalogless_cmds = AgentCommandRegistry::new();
    catalogless_cmds.register(
        "dwarf-fortress",
        Arc::new(StubCommandProvider {
            id: "dwarf-fortress".into(),
            granted: true,
            verbs: None,
            read_only: vec![],
        }),
    );
    let no_catalog = resolve_session_specialization(
        "rotterdom",
        &id,
        &json!({}),
        &role_store,
        Some(&spec_registry),
        Some(&catalogless_cmds),
    )
    .unwrap_err();
    assert!(
        no_catalog.contains("specialization_tool_undeclared"),
        "{no_catalog}"
    );
}

#[test]
fn chat_backend_without_session_config_refuses_specialized_session() {
    struct PlainBackend;
    impl crate::chatbackend::ChatBackendProvider for PlainBackend {
        fn id(&self) -> &str {
            "plain"
        }
        fn open_session(&self, _: Value) -> Result<String, crate::chatbackend::ChatBackendError> {
            Ok("s".into())
        }
        fn send_message(
            &self,
            _: &str,
            _: &str,
        ) -> Result<(), crate::chatbackend::ChatBackendError> {
            Ok(())
        }
        fn poll(
            &self,
            _: &str,
            _: Option<&str>,
        ) -> Result<crate::agent::chat_types::StructuredChat, crate::chatbackend::ChatBackendError>
        {
            Ok(crate::agent::chat_types::StructuredChat::default())
        }
        fn close_session(&self, _: &str) -> Result<(), crate::chatbackend::ChatBackendError> {
            Ok(())
        }
        fn list_models(
            &self,
        ) -> Result<Vec<crate::agent::provider::ModelInfo>, crate::chatbackend::ChatBackendError>
        {
            Ok(Vec::new())
        }
    }

    let id = identity();
    let spec = SessionSpecialization {
        id: "audio-lead".into(),
        harness: "plain".into(),
        source: "team".into(),
        revision: Some(1),
        display_name: None,
        summary: None,
        base_prompt: Some("Audio lead".into()),
        prompt_mode: None,
        context: None,
        tools: None,
        plugin_verbs: Vec::new(),
    };
    let mut ctx = build_chatbackend_open_session_ctx("tab-1", None, None, json!({}), false);
    attach_open_session_context(&mut ctx, &id, Some(&spec));
    let err = open_chatbackend_session(&PlainBackend, ctx).unwrap_err();
    assert!(
        err.contains("chat_backend_session_config_required"),
        "{err}"
    );
}
