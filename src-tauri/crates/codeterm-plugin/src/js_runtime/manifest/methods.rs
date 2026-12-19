use std::path::{Path, PathBuf};

use crate::provider::{ActionStyle, PathOpenKind, SettingField};

use super::{IntegrationKind, PluginManifest, ScheduleDecl, SignalHintDecl};

impl PluginManifest {
    /// Parse a manifest from a `plugin.json` file on disk.
    pub fn load(path: &Path) -> Result<Self, String> {
        let text =
            std::fs::read_to_string(path).map_err(|e| format!("read {}: {e}", path.display()))?;
        let mut m =
            Self::from_json_str(&text).map_err(|e| format!("parse {}: {e}", path.display()))?;
        m.source_path = Some(path.to_path_buf());
        m.icon_svg = m
            .icon
            .as_deref()
            .and_then(|relative| crate::plugin_icon::load_plugin_icon(path.parent()?, relative));
        m.icon_color = m
            .raw_icon_color
            .as_ref()
            .and_then(serde_json::Value::as_str)
            .and_then(crate::plugin_icon::sanitize_plugin_icon_color);
        if let Some(profiles) = m
            .capabilities
            .agent_runtime
            .as_mut()
            .and_then(|runtime| runtime.launch_profiles.as_mut())
        {
            for profile in profiles.values_mut() {
                profile.icon_svg = profile.icon.as_deref().and_then(|relative| {
                    crate::plugin_icon::load_plugin_icon(path.parent()?, relative)
                });
            }
        }
        let plugin_icon = m.icon_svg.clone();
        let plugin_icon_color = m.icon_color.clone();
        let bundle_dir = path.parent();
        for item in &mut m.capabilities.tab_menu {
            item.icon_color = plugin_icon_color.clone();
            item.icon_svg = item
                .icon
                .as_deref()
                .and_then(|relative| {
                    bundle_dir.and_then(|dir| crate::plugin_icon::load_plugin_icon(dir, relative))
                })
                .or_else(|| plugin_icon.clone());
        }
        if !m.apps.is_empty() {
            let dir = bundle_dir
                .ok_or_else(|| format!("parse {}: manifest has no parent dir", path.display()))?;
            m.resolved_apps = super::bundled_apps::resolve_manifest_apps(
                dir,
                &m.id,
                &m.display_name,
                &m.version,
                &m.apps,
            )
            .map_err(|e| format!("parse {}: {e}", path.display()))?;
        }
        if !m.specializations.is_empty() {
            let dir = bundle_dir
                .ok_or_else(|| format!("parse {}: manifest has no parent dir", path.display()))?;
            m.resolved_specializations = super::specializations::resolve_manifest_specializations(
                dir,
                &m.id,
                &m.version,
                m.permissions.agent_commands,
                &m.agent_verbs,
                &m.agent_read_only_verbs,
                &m.specializations,
            )
            .map_err(|e| format!("parse {}: {e}", path.display()))?;
        }
        Ok(m)
    }

    /// Strict parse plus the cross-field capability rules every load path enforces.
    pub fn from_json_str(text: &str) -> Result<Self, String> {
        let mut manifest: PluginManifest = serde_json::from_str(text).map_err(|e| e.to_string())?;
        crate::plugin_id::validate(&manifest.id)?;
        if let Some(accounts) = &manifest.accounts {
            accounts.validate()?;
        }
        if let Some(raw) = manifest.agent_prompt_line.take() {
            match crate::agent_prompt_lines::validate_agent_prompt_line(&raw) {
                Ok(line) => manifest.agent_prompt_line = Some(line),
                Err(error) => log::warn!("[plugin] {}: {error}", manifest.id),
            }
        }
        manifest
            .validate_agent_runtime()
            .map_err(|e| e.to_string())?;
        if let Some(media) = &manifest.capabilities.media_delivery {
            if !media.valid()
                || (!manifest.capabilities.view
                    && manifest.capabilities.remote_task.is_none()
                    && manifest.capabilities.graph_nodes.steps.is_empty())
            {
                return Err("mediaDelivery requires a view, remote task or graph steps and distinct MIME types".into());
            }
        }
        if manifest
            .capabilities
            .binary_transfer
            .as_ref()
            .is_some_and(|descriptor| !descriptor.valid())
        {
            return Err("binaryTransfer limits exceed the host bounds".into());
        }
        ScheduleDecl::validate_all(&manifest.schedules)?;
        SignalHintDecl::validate_all(&manifest.signal_hints)?;
        manifest.capabilities.validate_tab_menu()?;
        manifest.capabilities.validate_surfaces()?;
        manifest.capabilities.validate_view_host_actions()?;
        manifest.capabilities.titlebar_tray.normalize();
        crate::plugin_input::validate_manifest_slots(
            &manifest.id,
            &mut manifest.capabilities.input_slots,
        )?;
        super::bundled_apps::validate_manifest_apps(&mut manifest.apps)?;
        super::specializations::validate_manifest_specializations(&mut manifest.specializations)?;
        for source in manifest.capabilities.record_sources.values() {
            source.validate()?;
        }
        manifest
            .capabilities
            .drop_invalid_surface_icons(&manifest.id);
        for credential in &manifest.credentials {
            if let Some(environment) = &credential.file_environment {
                environment.validate()?;
            }
        }
        for environment in &manifest.model_catalogue.config_file_environments {
            environment.validate()?;
        }
        if let Some(environment) = manifest
            .sessions
            .as_ref()
            .and_then(|sessions| sessions.root_environment.as_ref())
        {
            environment.validate()?;
        }
        if let Some(compatibility) = &manifest.cli_compatibility {
            compatibility.validate()?;
        }
        for capability in manifest.capabilities.unknown_capabilities() {
            log::debug!(
                "[plugin] {} ignores unknown capability {}",
                manifest.id,
                capability
            );
        }
        Ok(manifest)
    }

    /// Directory the manifest lives in — `plugin.js` resolves relative
    /// to this.
    pub fn dir(&self) -> Option<PathBuf> {
        self.source_path
            .as_ref()
            .and_then(|p| p.parent().map(|p| p.to_path_buf()))
    }

    /// Absolute path to the bundle's `plugin.js`.
    pub fn entry_path(&self) -> Option<PathBuf> {
        self.dir().map(|d| d.join(&self.entry))
    }

    /// Build the settings schema fields contributed by manifest data.
    /// Plugin's settingsSchema() may add more.
    pub fn applies_to_platform(&self, platform: &str) -> bool {
        let _ = platform;
        true // platform-targeted plugins are out of scope for v1
    }

    /// Expand a `~/...` path to the user's home directory. `~/.domios` names the
    /// running instance's data dir, so a dev or named instance never reaches prod's.
    pub fn expand_home(path: &str) -> Option<PathBuf> {
        if path == "~/.domios" {
            return Some(codeterm_paths::data_dir());
        }
        if let Some(rest) = path.strip_prefix("~/.domios/") {
            return Some(codeterm_paths::data_dir().join(rest));
        }
        if let Some(rest) = path.strip_prefix("~/") {
            dirs::home_dir().map(|h| h.join(rest))
        } else if path == "~" {
            dirs::home_dir()
        } else {
            Some(PathBuf::from(path))
        }
    }
}

/// Build the standard `SettingField` sections every provider with a
/// session-resume + model story gets for free. Plugin's `settingsSchema()`
/// adds provider-specific sections on top.
pub fn manifest_settings_sections(m: &PluginManifest) -> Vec<SettingField> {
    let mut out = Vec::new();
    if let Some(flag) = m.commands.auto_approve_flags.first() {
        out.push(crate::provider::session_resume_section(
            &format!(
                "Automatically resume {} sessions when CodeTerm restarts.",
                m.display_name
            ),
            flag,
        ));
    }
    let models = crate::model_catalog::resolve_models(&m.id);
    if !models.is_empty() {
        out.push(crate::provider::model_select_section(
            &format!("Default model for new {} sessions.", m.display_name),
            models,
            crate::model_catalog::resolve_default(&m.id).as_deref(),
        ));
    }
    if let Some(integration) = m
        .integration
        .as_ref()
        .filter(|integration| !matches!(integration.kind, IntegrationKind::None))
    {
        let provider_id = m.id.clone();
        let target = integration.settings_path.clone();
        let plugin_file = integration.kind == IntegrationKind::PluginFile;
        let description = if plugin_file {
            format!(
                "Review and explicitly consent before CodeTerm installs or refreshes its marked plugin file at {target}. Existing unmarked files are preserved."
            )
        } else {
            format!(
                "Review and explicitly consent before CodeTerm changes {target}. Install creates a recoverable backup and preserves foreign configuration."
            )
        };
        let target_label = if plugin_file {
            "Target plugin file"
        } else {
            "Target configuration"
        };
        let install_confirm = if plugin_file {
            format!(
                "Install or refresh the CodeTerm-marked plugin file at {target}? Existing unmarked files are left untouched."
            )
        } else {
            format!(
                "Back up and merge CodeTerm callbacks into {target}? Foreign configuration is preserved."
            )
        };
        let uninstall_confirm = if plugin_file {
            "Remove only the CodeTerm-owned plugin file and its registration?"
        } else {
            "Remove only CodeTerm-owned integration entries?"
        };
        let mut fields = vec![
            SettingField::PathLink {
                label: target_label.into(),
                path: target.clone(),
                open: PathOpenKind::OpenFolder,
            },
            SettingField::Action {
                id: "install_integration".into(),
                label: "Review and install".into(),
                command: "install_provider_integration".into(),
                state_query: Some("check_provider_integration".into()),
                args: Some(serde_json::json!({
                    "provider_id": provider_id,
                    "consent": true
                })),
                confirm: Some(install_confirm),
                style: ActionStyle::Primary,
            },
            SettingField::Action {
                id: "uninstall_integration".into(),
                label: "Uninstall CodeTerm entries".into(),
                command: "uninstall_provider_integration".into(),
                state_query: None,
                args: Some(serde_json::json!({ "provider_id": m.id })),
                confirm: Some(uninstall_confirm.into()),
                style: ActionStyle::Secondary,
            },
        ];
        if !plugin_file {
            fields.push(SettingField::Action {
                id: "restore_integration".into(),
                label: "Restore pre-install backup".into(),
                command: "restore_provider_integration".into(),
                state_query: None,
                args: Some(serde_json::json!({ "provider_id": m.id })),
                confirm: Some(format!("Restore the backup over the current {target}?")),
                style: ActionStyle::Danger,
            });
        }
        out.push(SettingField::Section {
            title: "Provider integration".into(),
            description: Some(description),
            fields,
        });
    }
    out
}
