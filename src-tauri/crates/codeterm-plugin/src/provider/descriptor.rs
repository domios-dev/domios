use super::*;

pub(crate) fn describe<P: AgentProvider + ?Sized>(provider: &P) -> ProviderDescriptor {
    let platform = current_platform_tag();
    let runtime = provider.agent_runtime();
    let mut settings = provider.settings_schema();
    if provider.usage_parser().is_some() {
        let probe_cmd = provider.usage_probe_command().unwrap_or("/usage");
        settings.push(usage_tracking_section(probe_cmd));
    } else if provider.reports_group_usage() || runtime.as_ref().is_some_and(|cap| cap.usage) {
        settings.push(usage_store_tracking_section());
    }
    ProviderDescriptor {
        accounts: provider.account_capability(),
        first_run_onboarding: provider.first_run_onboarding(),
        neighbor_concierge: super::neighbor_concierge::describe(provider, platform),
        general_agent_offer_when_absent: provider.general_agent_offer_when_absent(),
        attachments: provider.attachment_capabilities(),
        remote_task: provider.remote_task_capability(),
        agent_runtime: runtime.clone(),
        cli_login: provider.cli_login(),
        supports_session_fork: provider.fork_session_args().is_some(),
        supports_initial_prompt_update_on_resume: provider
            .supports_initial_prompt_update_on_resume(),
        schema_version: PROVIDER_DESCRIPTOR_SCHEMA_VERSION,
        cli_status: None,
        id: provider.id().to_string(),
        catalogue_version: crate::model_catalog::current_version(provider.id()),
        display_name: provider.display_name().to_string(),
        icon_hint: provider.icon_hint().map(|s| s.to_string()),
        icon_svg: provider.icon_svg().map(|s| s.to_string()),
        icon_color: provider.icon_color().map(|s| s.to_string()),
        // Keep unavailable entries: `available` greys a model out in the
        // picker, it must not vanish it. Matches chatbackend describe().
        available_models: provider.available_models(),
        model_catalogue: provider.model_catalogue_capability(),
        model_groups: provider.model_groups(),
        default_model: provider.default_model(),
        reasoning_efforts: provider.reasoning_efforts(),
        default_reasoning_effort: provider.default_reasoning_effort(),
        settings_schema: settings,
        notifications_schema: provider.notifications_schema(),
        supports_lazy_skills: provider.supports_lazy_skills(),
        has_hooks: provider.has_hooks(),
        supports_model_endpoints: provider.model_provider_config().is_some(),
        supports_permission_bypass: !provider.auto_approve_flags().is_empty(),
        cli_binary: provider.cli_binary().map(|s| s.to_string()),
        install_command: provider.install_command(platform),
        badge: provider.badge().map(|s| s.to_string()),
        update_command: provider.update_command(platform),
        model_switch: provider.model_switch(),
        fresh_context_command: provider.fresh_context_command().map(|s| s.to_string()),
        compact_command: provider.compact_command().map(|s| s.to_string()),
        integration_trust_grant: provider.integration_trust_grant_capability(),
        supports_stop: runtime.as_ref().is_some_and(|cap| {
            cap.request_methods
                .get("interrupt")
                .is_some_and(|methods| !methods.is_empty())
        }) || provider.stop_keys().is_some(),
        supports_subagent_visibility: provider.supports_subagent_visibility(),
        supports_chat_ui: runtime.is_some() || provider.supports_chat_ui(),
        supports_structured_prompts: provider.supports_structured_prompts(),
        supports_prompt_answers: provider.supports_prompt_answers(),
        supports_permission_auto_confirm: provider.supports_permission_auto_confirm(),
        supports_watcher: false,
        paste_limit_bytes: provider.paste_limit_bytes(),
        max_message_bytes: provider.max_message_bytes(),
        trust: provider.trust(),
        transport: if runtime.is_some() {
            ProviderTransport::ChatBackend
        } else {
            ProviderTransport::Pty
        },
        behavior_config: provider.behavior_config(),
        presets: Vec::new(),
        system_prompt_delivery: provider.system_prompt_delivery(),
        context_owner: ContextOwner::Plugin,
        availability: ProviderAvailability::default(),
    }
}
