use super::*;
use codeterm_plugin::provider::{
    AgentLaunchParams, AgentProvider, FirstRunOnboardingCapability, IntegrationInstallOptions,
    IntegrationKind, PreTrustOutcome, ReadinessStrategy, TaskDelivery,
};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};

struct OnboardingFixtureProvider {
    id: &'static str,
    cap: FirstRunOnboardingCapability,
    trusted: Arc<AtomicBool>,
    pre_trust_calls: Arc<AtomicUsize>,
    hooks_installed: Arc<AtomicBool>,
    install_calls: Arc<AtomicUsize>,
    has_runtime: bool,
    auto_approve: bool,
}

impl AgentProvider for OnboardingFixtureProvider {
    fn id(&self) -> &str {
        self.id
    }
    fn display_name(&self) -> &str {
        "Onboarding Fixture"
    }
    fn first_run_onboarding(&self) -> Option<FirstRunOnboardingCapability> {
        Some(self.cap.clone())
    }
    fn agent_runtime(&self) -> Option<codeterm_plugin::agent_runtime::AgentRuntimeCapability> {
        self.has_runtime.then(|| {
            serde_json::from_value(serde_json::json!({
                "runtime": "stdio-jsonrpc",
                "command": { "binary": "node", "args": [] },
                "requestMethods": { "initialize": ["initialize"] },
                "notificationMethods": []
            }))
            .expect("valid runtime capability")
        })
    }
    fn auto_approve_flags(&self) -> Vec<String> {
        if self.auto_approve {
            vec!["--dangerously-skip-permissions".into()]
        } else {
            Vec::new()
        }
    }
    fn integration_kind(&self) -> IntegrationKind {
        IntegrationKind::ProviderManaged
    }
    fn check_integration(&self) -> serde_json::Value {
        serde_json::json!({
            "hooks_installed": self.hooks_installed.load(Ordering::SeqCst),
            "target": "fixture-settings.json",
        })
    }
    fn install_integration(
        &self,
        _api_port: u16,
        options: &IntegrationInstallOptions,
    ) -> Result<(), String> {
        if !options.consent {
            return Err("consent required".into());
        }
        self.install_calls.fetch_add(1, Ordering::SeqCst);
        self.hooks_installed.store(true, Ordering::SeqCst);
        Ok(())
    }
    fn is_directory_trusted(&self, _path: &str) -> Result<bool, String> {
        Ok(self.trusted.load(Ordering::SeqCst))
    }
    fn pre_trust_directory(&self, _path: &str) -> Result<PreTrustOutcome, String> {
        self.pre_trust_calls.fetch_add(1, Ordering::SeqCst);
        self.trusted.store(true, Ordering::SeqCst);
        Ok(PreTrustOutcome::Granted)
    }
    fn build_launch_command(&self, _params: &AgentLaunchParams) -> String {
        "fixture".into()
    }
    fn readiness_strategy(&self) -> ReadinessStrategy {
        ReadinessStrategy::PollShellPrompt {
            timeout: std::time::Duration::from_secs(5),
        }
    }
    fn task_delivery(&self) -> TaskDelivery {
        TaskDelivery::InlineFlag
    }
    fn detect_from_title(&self, _title: &str) -> bool {
        false
    }
    fn detect_from_output(&self, _text: &str) -> bool {
        false
    }
    fn session_file_path(&self, _cwd: &str, _session_id: &str) -> Option<std::path::PathBuf> {
        None
    }
    fn detect_session_id(
        &self,
        _cwd: &str,
        _exclude: &[String],
        _max_age: Option<std::time::Duration>,
    ) -> Option<String> {
        None
    }
    fn build_resume_command(&self, _session_id: &str, _skip_permissions: bool) -> Option<String> {
        None
    }
}

#[test]
fn hooks_that_could_not_be_added_are_told_to_the_person_once() {
    let (mux, _) = crate::multiplexer::state::MultiplexerState::new();
    let fixture = crate::service::test_fixture::ServiceFixture::new(mux);
    let config: crate::config::ConfigState =
        Arc::new(Mutex::new(crate::config::schema::AppConfig::default()));
    add_consented_hooks(&fixture.service, &config, "missing-fixture", 1);
    assert_eq!(fixture.service.notif.lock().list(false).len(), 1);
}

#[test]
fn validate_decision_rejects_stale_binding_changed_steps_and_unaccepted_steps() {
    let binding = FirstRunConsentBinding {
        tab_id: "tab-1".into(),
        nonce: "nonce-a".into(),
        workspace_cwd: "/tmp/general".into(),
        epoch: 7,
    };
    let required = vec![
        "security_acknowledgement".to_owned(),
        "environment_setup".to_owned(),
    ];
    let challenge = ActiveChallenge {
        provider_id: "fixture".into(),
        binding: binding.clone(),
        required_steps: required.clone(),
    };

    let stale = FirstRunConsentDecision {
        binding: FirstRunConsentBinding {
            epoch: 6,
            ..binding.clone()
        },
        security_acknowledged: true,
        environment_choice: Some("not_now".into()),
        bypass_acknowledged: false,
    };
    assert!(validate_consent_decision(
        &challenge,
        "fixture",
        "tab-1",
        "/tmp/general",
        &required,
        &stale
    )
    .is_err());

    let wrong_workspace = FirstRunConsentDecision {
        binding: FirstRunConsentBinding {
            workspace_cwd: "/tmp/other".into(),
            ..binding.clone()
        },
        ..stale.clone()
    };
    assert!(validate_consent_decision(
        &challenge,
        "fixture",
        "tab-1",
        "/tmp/general",
        &required,
        &wrong_workspace
    )
    .is_err());

    let declined_security = FirstRunConsentDecision {
        binding: binding.clone(),
        security_acknowledged: false,
        environment_choice: Some("configure".into()),
        bypass_acknowledged: false,
    };
    assert!(validate_consent_decision(
        &challenge,
        "fixture",
        "tab-1",
        "/tmp/general",
        &required,
        &declined_security
    )
    .is_err());

    let accepted = FirstRunConsentDecision {
        binding,
        security_acknowledged: true,
        environment_choice: Some("not_now".into()),
        bypass_acknowledged: false,
    };
    assert!(validate_consent_decision(
        &challenge,
        "fixture",
        "tab-1",
        "/tmp/general",
        &required,
        &accepted
    )
    .is_ok());

    // Added bypass_warning after prepare invalidates the old challenge.
    let mut expanded_required = required.clone();
    expanded_required.push("bypass_warning".into());
    assert!(validate_consent_decision(
        &challenge,
        "fixture",
        "tab-1",
        "/tmp/general",
        &expanded_required,
        &accepted
    )
    .is_err());

    // Changed trust state (steps narrowed or emptied) invalidates the old challenge.
    assert!(validate_consent_decision(
        &challenge,
        "fixture",
        "tab-1",
        "/tmp/general",
        &[],
        &accepted
    )
    .is_err());
}

#[test]
fn sdk_runtime_provider_omits_irrelevant_bypass_warning_and_respects_configure_vs_not_now() {
    let trusted = Arc::new(AtomicBool::new(false));
    let pre_trust_calls = Arc::new(AtomicUsize::new(0));
    let hooks_installed = Arc::new(AtomicBool::new(false));
    let install_calls = Arc::new(AtomicUsize::new(0));
    let provider = OnboardingFixtureProvider {
        id: "fixture-sdk",
        cap: FirstRunOnboardingCapability {
            theme: true,
            security_acknowledgement: true,
            directory_trust: true,
            environment_setup: true,
            bypass_warning: true,
        },
        trusted: trusted.clone(),
        pre_trust_calls: pre_trust_calls.clone(),
        hooks_installed: hooks_installed.clone(),
        install_calls: install_calls.clone(),
        has_runtime: true,
        auto_approve: true,
    };
    assert!(provider.first_run_onboarding().is_some());
    assert!(!integration_already_configured(&provider));
    assert!(!provider.is_directory_trusted("/tmp/general").unwrap());
    // When directory is already trusted and hooks are already installed, those steps are skipped.
    trusted.store(true, Ordering::SeqCst);
    hooks_installed.store(true, Ordering::SeqCst);
    assert!(integration_already_configured(&provider));
    assert!(provider.is_directory_trusted("/tmp/general").unwrap());
    assert_eq!(pre_trust_calls.load(Ordering::SeqCst), 0);
    assert_eq!(install_calls.load(Ordering::SeqCst), 0);
}
