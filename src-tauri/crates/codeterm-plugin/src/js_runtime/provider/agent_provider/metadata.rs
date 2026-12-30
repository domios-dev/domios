macro_rules! js_provider_metadata {
    () => {
        fn cli_npm_package(&self) -> Option<String> {
            self.manifest
                .cli_npm_package
                .clone()
                .or_else(|| {
                    self.js_self_update_capability()
                        .map(|value| value.npm_package)
                })
                .or_else(|| self.native().and_then(|native| native.cli_npm_package()))
        }

        fn account_implementation_revision(&self) -> Option<String> {
            Some(self.manifest.version.clone())
        }

        fn account_identity(
            &self,
            record: Option<&Value>,
        ) -> Result<Option<crate::provider_account::storage::AccountIdentity>, String> {
            if !self.has_js("accountIdentity") {
                return self
                    .native()
                    .map(|provider| provider.account_identity(record))
                    .unwrap_or(Ok(None));
            }
            let identity: Option<crate::provider_account::storage::AccountIdentity> = call_json(
                &self.vm,
                "accountIdentity",
                &[record.cloned().unwrap_or(Value::Null)],
            )
            .map_err(|_| "The harness account identity could not be read".to_owned())?;
            if let Some(identity) = &identity {
                identity.validate()?;
            }
            Ok(identity)
        }

        fn account_capability(
            &self,
        ) -> Option<crate::provider_account::storage::AccountCapability> {
            self.manifest.accounts.clone()
        }

        fn first_run_onboarding(&self) -> Option<crate::provider::FirstRunOnboardingCapability> {
            self.manifest.first_run_onboarding.clone()
        }

        fn named_account_session_hook(
            &self,
            home: &std::path::Path,
            repair_consented: bool,
        ) -> Result<Option<bool>, String> {
            match self
                .native()
                .filter(|provider| provider.integration_kind() == self.integration_kind())
            {
                Some(native) => native.named_account_session_hook(home, repair_consented),
                None => Ok(None),
            }
        }

        fn uninstall_named_account_integration(
            &self,
            home: &std::path::Path,
        ) -> Result<(), String> {
            self.native()
                .filter(|provider| provider.integration_kind() == self.integration_kind())
                .map_or(Ok(()), |native| {
                    native.uninstall_named_account_integration(home)
                })
        }

        fn general_agent_offer_when_absent(&self) -> bool {
            self.manifest.general_agent_offer_when_absent
        }

        fn bundle_dir(&self) -> Option<PathBuf> {
            self.manifest
                .source_path
                .as_deref()
                .and_then(Path::parent)
                .map(Path::to_path_buf)
        }

        fn supports_subagent_visibility(&self) -> bool {
            capabilities::supports_subagent_visibility(self)
        }

        fn attachment_capabilities(&self) -> crate::provider::AttachmentCapabilities {
            self.manifest.capabilities.attachments
        }

        fn model_switch(&self) -> crate::provider::ModelSwitchMode {
            self.manifest.commands.model_switch
        }

        fn model_switch_commands(&self) -> Option<crate::provider::ModelSwitchCommands> {
            self.manifest.commands.model_switch_commands.clone()
        }

        fn model_switch_terminal_label(&self, model: &str) -> Option<String> {
            self.manifest
                .models
                .iter()
                .find(|entry| entry.id == model)
                .map(|entry| entry.display_name.clone())
        }

        fn cli_binary(&self) -> Option<&str> {
            self.manifest.cli_binary.as_deref()
        }

        fn cli_binary_aliases(&self) -> &[String] {
            &self.manifest.cli_binary_aliases
        }

        fn install_command(&self, platform: &str) -> Option<String> {
            self.manifest.installer.get(platform).cloned()
        }

        fn cli_install_dirs(&self, platform: &str) -> Vec<PathBuf> {
            self.manifest.cli_install_dirs(platform)
        }

        fn badge(&self) -> Option<&str> {
            self.manifest.badge.as_deref()
        }

        fn mcp_config(&self, request: &Value) -> Option<Result<Value, String>> {
            self.has_js("mcpConfig").then(|| {
                // A script error could quote the request, which may hold a typed key.
                call_json::<Value>(&self.vm, "mcpConfig", std::slice::from_ref(request))
                    .map_err(|_| "The harness could not handle its MCP settings.".to_owned())
            })
        }

        fn update_command(&self, platform: &str) -> Option<String> {
            self.manifest.updater.get(platform).cloned()
        }
    };
}
