use super::*;
use crate::{
    config::ConfigState,
    multiplexer::state::MultiplexerState,
    service::{
        provider_accounts::{confirm_billing_selection, current_scope_generation, BillingConfirmationRequest},
        test_fixture::ServiceFixture,
    },
};

#[test]
fn non_sdk_provider_returns_not_sdk_provider_without_hardcoded_branch() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    for provider in ["auto", "", "anthropic", "openai", "haiku", "unknown-provider"] {
        assert!(
            matches!(
                resolve_sdk_rerank(&fixture.service, provider),
                SdkRerankResolution::NotSdkProvider
            ),
            "provider '{provider}' should not resolve as SDK runtime"
        );
    }
}

#[test]
fn sdk_provider_without_confirmed_billing_or_on_account_error_preserves_local_order() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = &fixture.service;
    let root = fixture.temp.path().join("accounts");
    let config_path = fixture.temp.path().join("config.toml");
    crate::service::provider_accounts::test_support::configure(svc, root, config_path)
        .expect("configure account fixture");

    // 1. Confirmed billing method absent -> Unavailable (no query, local order preserved).
    assert!(matches!(
        resolve_sdk_rerank(svc, "claude"),
        SdkRerankResolution::Unavailable
    ));
    assert!(matches!(
        resolve_sdk_rerank(svc, "claude-sdk"),
        SdkRerankResolution::Unavailable
    ));

    // 2. Confirm billing for implicit default account, then corrupt account policy so
    //    starting_account returns Err. Must return Unavailable instead of collapsing to "default".
    let inst = crate::service::agent_runtime::login::local_installation_id(svc);
    let gen = current_scope_generation(svc, inst.as_deref(), "claude", IMPLICIT_ACCOUNT, None);
    confirm_billing_selection(
        svc,
        BillingConfirmationRequest {
            installation_id: inst.as_deref(),
            provider: "claude",
            account: IMPLICIT_ACCOUNT,
            profile: None,
            selected_method: "api",
            observed_mode: "api",
            expected_generation: gen,
        },
    )
    .expect("confirm billing");

    if let Some(cfg_state) = svc.try_ext::<ConfigState>() {
        let mut cfg = cfg_state.lock();
        let accounts = cfg
            .agents
            .entry("claude".into())
            .or_default()
            .accounts
            .get_or_insert_with(Default::default);
        accounts.order = vec!["nonexistent-work-account".into()];
    }
    assert!(matches!(
        resolve_sdk_rerank(svc, "claude"),
        SdkRerankResolution::Unavailable
    ));
}
