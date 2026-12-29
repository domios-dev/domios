//! Settings + notification schemas, model catalog, and bridge-rule install.

use crate::provider::{
    self, ActionStyle, BadgeStyle, BadgeVariant, ModelInfo, PathOpenKind, ReasoningEffortInfo,
    SettingField,
};

pub(crate) fn manifest_defaults() -> crate::model_catalog::RegisteredDefaults {
    static SEED: std::sync::OnceLock<crate::model_catalog::RegisteredDefaults> =
        std::sync::OnceLock::new();
    SEED.get_or_init(|| {
        let manifest: crate::js_runtime::PluginManifest =
            serde_json::from_str(super::MANIFEST_JSON).expect("bundled Claude manifest parses");
        crate::model_catalog::RegisteredDefaults {
            models: manifest
                .models
                .iter()
                .map(ModelInfo::from)
                .map(super::model_capabilities::hydrate)
                .collect(),
            default: manifest.default_model,
        }
    })
    .clone()
}

pub(crate) fn reasoning_effort_defaults() -> (Vec<ReasoningEffortInfo>, Option<String>) {
    let manifest: crate::js_runtime::PluginManifest =
        serde_json::from_str(super::MANIFEST_JSON).expect("bundled Claude manifest parses");
    (
        manifest
            .reasoning_efforts
            .iter()
            .map(ReasoningEffortInfo::from)
            .collect(),
        manifest.default_reasoning_effort,
    )
}

pub(crate) fn reasoning_effort_launch_args_format() -> Vec<String> {
    let manifest: crate::js_runtime::PluginManifest =
        serde_json::from_str(super::MANIFEST_JSON).expect("bundled Claude manifest parses");
    manifest.commands.reasoning_effort_launch_args_format
}

pub(super) fn model_switch_commands() -> provider::ModelSwitchCommands {
    let manifest: crate::js_runtime::PluginManifest =
        serde_json::from_str(super::MANIFEST_JSON).expect("bundled Claude manifest parses");
    manifest
        .commands
        .model_switch_commands
        .expect("bundled Claude manifest declares live model commands")
}

pub(super) fn launch_permissions() -> Option<provider::LaunchPermissionCapability> {
    let manifest: crate::js_runtime::PluginManifest =
        serde_json::from_str(super::MANIFEST_JSON).expect("bundled Claude manifest parses");
    manifest.spawn.launch_permissions
}

pub(super) fn fork_session_args() -> Option<Vec<String>> {
    serde_json::from_str::<crate::js_runtime::PluginManifest>(super::MANIFEST_JSON)
        .ok()?
        .spawn
        .fork_session_args
}

/// Resolved list — registered defaults unless the user dropped
/// `<data_dir>/models/claude.toml` to override.
pub(super) fn available_models() -> Vec<ModelInfo> {
    crate::model_catalog::resolve_models("claude")
}

pub(super) fn notifications_schema() -> Vec<SettingField> {
    // with `provider_id: "claude"` as the arg payload — the provider trait decides what "integration" means (hooks file for Claude, no-op for Codex/Opencode).
    let claude_args = Some(serde_json::json!({ "provider_id": "claude" }));
    vec![SettingField::Section {
        title: "Claude Code Notifications".into(),
        description: Some(
            "Get notified when Claude Code needs permission or finishes a task. \
             Installs PostToolUse / Stop hooks into ~/.claude/settings.json that POST \
             back to CodeTerm so notifications fire on the right tab."
                .into(),
        ),
        fields: vec![
            SettingField::PathLink {
                label: "Settings file".into(),
                path: "~/.claude/settings.json".into(),
                open: PathOpenKind::OpenFolder,
            },
            SettingField::Badge {
                query_command: "check_provider_integration".into(),
                query_args: claude_args.clone(),
                variants: vec![
                    BadgeVariant {
                        id: "installed".into(),
                        label: "installed".into(),
                        style: BadgeStyle::Green,
                    },
                    BadgeVariant {
                        id: "missing".into(),
                        label: "not installed".into(),
                        style: BadgeStyle::Gray,
                    },
                ],
            },
            SettingField::Action {
                id: "install_hooks".into(),
                label: "Install hooks".into(),
                command: "install_provider_integration".into(),
                state_query: Some("check_provider_integration".into()),
                args: Some(serde_json::json!({
                    "provider_id": "claude",
                    "consent": true
                })),
                confirm: Some("Review target ~/.claude/settings.json. CodeTerm will back it up, preserve foreign keys/hooks, and add Notification, Stop, and SessionStart callbacks. Continue?".into()),
                style: ActionStyle::Primary,
            },
            SettingField::Action {
                id: "uninstall_hooks".into(),
                label: "Uninstall CodeTerm hooks".into(),
                command: "uninstall_provider_integration".into(),
                state_query: None,
                args: claude_args.clone(),
                confirm: Some("Remove only CodeTerm-owned hooks and preserve foreign configuration?".into()),
                style: ActionStyle::Secondary,
            },
            SettingField::Action {
                id: "restore_hooks_backup".into(),
                label: "Restore pre-install backup".into(),
                command: "restore_provider_integration".into(),
                state_query: None,
                args: claude_args,
                confirm: Some("Restore the recoverable pre-install backup over the current Claude settings file?".into()),
                style: ActionStyle::Danger,
            },
        ],
    }]
}

pub(super) fn settings_schema() -> Vec<SettingField> {
    vec![
        provider::structured_signals_section(),
        provider::session_resume_section(
            "Automatically resume Claude Code sessions when CodeTerm restarts.",
            "--dangerously-skip-permissions",
        ),
        provider::model_select_section(
            "Default model for new Claude Code sessions.",
            available_models(),
            crate::model_catalog::resolve_default("claude").as_deref(),
        ),
        SettingField::Section {
            title: "Rule".into(),
            description: Some(
                "Teaches Claude Code when and how to use CodeTerm — auto-rename tabs, use workspaces instead of mkdir, open browser panel instead of external browser.".into(),
            ),
            fields: vec![
                SettingField::PathLink {
                    label: "Rule file".into(),
                    path: "~/.claude/rules/codeterm.md".into(),
                    open: PathOpenKind::OpenFolder,
                },
                SettingField::Badge {
                    query_command: "check_provider_rule".into(),
                    query_args: Some(serde_json::json!({ "provider_id": "claude" })),
                    variants: vec![
                        BadgeVariant {
                            id: "installed".into(),
                            label: "installed".into(),
                            style: BadgeStyle::Green,
                        },
                        BadgeVariant {
                            id: "update".into(),
                            label: "update available".into(),
                            style: BadgeStyle::Orange,
                        },
                        BadgeVariant {
                            id: "missing".into(),
                            label: "not installed".into(),
                            style: BadgeStyle::Gray,
                        },
                    ],
                },
                SettingField::Action {
                    id: "install_rule".into(),
                    label: "Install".into(),
                    command: "install_provider_rule".into(),
                    state_query: Some("check_provider_rule".into()),
                    args: Some(serde_json::json!({ "provider_id": "claude" })),
                    confirm: None,
                    style: ActionStyle::Primary,
                },
            ],
        },
    ]
}

fn config_dir() -> Option<std::path::PathBuf> {
    dirs::home_dir().map(|home| home.join(".claude"))
}

pub(super) fn skill_mirror_dir() -> Option<std::path::PathBuf> {
    config_dir().map(|dir| dir.join("skills"))
}

pub(super) fn install_bridge_rule(payload: &str) -> Result<(), String> {
    if !crate::global_writes::machine_global_write_allowed() {
        log::info!("[agent-claude] skipped global rule write for non-owner instance");
        return Ok(());
    }
    let rules_dir = config_dir()
        .ok_or_else(|| "no home directory".to_string())?
        .join("rules");
    install_bridge_rule_at(&rules_dir, payload)
}

pub(crate) fn install_bridge_rule_at(
    rules_dir: &std::path::Path,
    payload: &str,
) -> Result<(), String> {
    std::fs::create_dir_all(rules_dir)
        .map_err(|e| format!("create {}: {}", rules_dir.display(), e))?;

    let final_path = rules_dir.join("codeterm.md");
    let tmp_path = rules_dir.join("codeterm.md.tmp");
    let content = owned_rule_content(payload);
    if final_path.exists() {
        let installed = std::fs::read_to_string(&final_path).unwrap_or_default();
        if !installed.contains("<!-- codeterm-owner -->") {
            return Ok(());
        }
        if !should_write_rule(&installed, &content, cfg!(debug_assertions)) {
            return Ok(());
        }
    }

    std::fs::write(&tmp_path, &content)
        .map_err(|e| format!("write {}: {}", tmp_path.display(), e))?;
    std::fs::rename(&tmp_path, &final_path)
        .map_err(|e| format!("rename → {}: {}", final_path.display(), e))?;

    log::info!(
        "[agent-claude] bridge rule installed to {}",
        final_path.display()
    );
    Ok(())
}

fn owned_rule_content(payload: &str) -> String {
    let channel = if cfg!(debug_assertions) {
        "dev"
    } else {
        "prod"
    };
    owned_rule_content_for(payload, channel)
}

fn owned_rule_content_for(payload: &str, channel: &str) -> String {
    format!("{payload}\n\n<!-- codeterm-owner -->\n<!-- codeterm-channel: {channel} -->\n")
}

fn should_write_rule(installed: &str, proposed: &str, source_debug: bool) -> bool {
    let installed_revision = extract_revision(installed);
    let proposed_revision = extract_revision(proposed);
    let installed_prod = installed.contains("<!-- codeterm-channel: prod -->");
    if installed_prod && source_debug {
        return false;
    }
    if installed_revision > proposed_revision && installed_prod == !source_debug {
        return false;
    }
    use sha2::Digest;
    sha2::Sha256::digest(installed.as_bytes()) != sha2::Sha256::digest(proposed.as_bytes())
}

fn extract_revision(content: &str) -> u32 {
    content
        .lines()
        .find_map(|line| {
            let trimmed = line.trim();
            let value = trimmed
                .strip_prefix("<!-- revision:")?
                .strip_suffix("-->")?
                .trim();
            value.parse().ok()
        })
        .unwrap_or_default()
}

pub(super) fn uninstall_bridge_rule() -> Result<(), String> {
    if !crate::global_writes::machine_global_write_allowed() {
        log::info!("[agent-claude] skipped global rule removal for non-owner instance");
        return Ok(());
    }
    let path = config_dir()
        .ok_or_else(|| "no home directory".to_string())?
        .join("rules")
        .join("codeterm.md");
    let removable = std::fs::read_to_string(&path).is_ok_and(|content| {
        content.contains("<!-- codeterm-owner -->")
            && (!content.contains("<!-- codeterm-channel: prod -->") || !cfg!(debug_assertions))
    });
    if removable {
        std::fs::remove_file(&path).map_err(|e| format!("remove {}: {}", path.display(), e))?;
        log::info!("[agent-claude] bridge rule removed from {}", path.display());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owned_rule_metadata_is_instance_agnostic_and_revision_bearing() {
        let payload = "fixture\n<!-- revision: 7 -->\n";
        let owned = owned_rule_content(payload);
        assert!(owned.starts_with(payload));
        assert!(owned.contains("<!-- codeterm-owner -->"));
        assert!(owned.contains(if cfg!(debug_assertions) {
            "<!-- codeterm-channel: dev -->"
        } else {
            "<!-- codeterm-channel: prod -->"
        }));
        assert_eq!(extract_revision(&owned), 7);
    }

    #[test]
    fn rule_global_write_only_on_content_change() {
        let body = "fixture\n<!-- revision: 7 -->\n";
        let installed = owned_rule_content_for(
            body,
            if cfg!(debug_assertions) {
                "dev"
            } else {
                "prod"
            },
        );
        assert!(!should_write_rule(
            &installed,
            &installed,
            cfg!(debug_assertions)
        ));
        assert!(should_write_rule(
            &installed,
            &owned_rule_content_for(
                "changed\n<!-- revision: 7 -->\n",
                if cfg!(debug_assertions) {
                    "dev"
                } else {
                    "prod"
                }
            ),
            cfg!(debug_assertions)
        ));
        let production = owned_rule_content_for(body, "prod");
        assert!(!should_write_rule(&production, &installed, true));
    }
    use crate::provider::AgentProvider;

    #[test]
    fn claude_seed_is_manifest_derived_stable_aliases_with_sonnet_default() {
        let p = super::super::ClaudeProvider::new();
        let ids: Vec<String> = p.available_models().into_iter().map(|m| m.id).collect();
        // Exact versions carry a dash and stand before the aliases.
        let exact = ids.iter().take_while(|id| id.contains('-')).count();
        assert!(exact > 0);
        assert_eq!(
            ids[exact..],
            [
                "opus",
                "sonnet",
                "haiku",
                "fable",
                "best",
                "sonnet[1m]",
                "opus[1m]",
                "fable[1m]",
                "opusplan"
            ]
        );
        assert_eq!(p.default_model().as_deref(), Some("sonnet"));
        let seed = manifest_defaults();
        assert_eq!(seed.default.as_deref(), Some("sonnet"));
        assert!(seed
            .models
            .iter()
            .filter(|m| m.id != "fable")
            .all(|m| m.available.is_none()));
        assert_ne!(
            seed.models
                .iter()
                .find(|m| m.id == "fable")
                .and_then(|m| m.available),
            Some(true),
            "the static seed must not claim the version-gated alias available ahead of discovery; \
             failing closed is the dynamic CLI-version gate's job, not the seed's"
        );
    }

    #[test]
    fn claude_settings_schema_has_required_sections() {
        let p = super::super::ClaudeProvider::new();
        let schema = p.settings_schema();
        let section_titles: Vec<&str> = schema
            .iter()
            .filter_map(|f| match f {
                SettingField::Section { title, .. } => Some(title.as_str()),
                _ => None,
            })
            .collect();
        assert!(section_titles.contains(&"Session Resume"));
        assert!(section_titles.contains(&"Model"));
        assert!(section_titles.contains(&"Rule"));
    }

    #[test]
    fn claude_notifications_schema_present() {
        let p = super::super::ClaudeProvider::new();
        let schema = p.notifications_schema();
        assert!(!schema.is_empty(), "Claude must contribute notifications");
        match &schema[0] {
            SettingField::Section { title, fields, .. } => {
                assert_eq!(title, "Claude Code Notifications");
                let mut saw_badge = false;
                let mut saw_action = false;
                let mut saw_restore = false;
                for f in fields {
                    if let SettingField::Badge {
                        query_command,
                        query_args,
                        ..
                    } = f
                    {
                        if query_command == "check_provider_integration"
                            && query_args
                                .as_ref()
                                .and_then(|v| v.get("provider_id"))
                                .and_then(|v| v.as_str())
                                == Some("claude")
                        {
                            saw_badge = true;
                        }
                    }
                    if let SettingField::Action {
                        command,
                        state_query,
                        args,
                        ..
                    } = f
                    {
                        if command == "install_provider_integration"
                            && state_query.as_deref() == Some("check_provider_integration")
                            && args
                                .as_ref()
                                .and_then(|v| v.get("provider_id"))
                                .and_then(|v| v.as_str())
                                == Some("claude")
                            && args
                                .as_ref()
                                .and_then(|v| v.get("consent"))
                                .and_then(|v| v.as_bool())
                                == Some(true)
                        {
                            saw_action = true;
                        }
                        if command == "restore_provider_integration" {
                            saw_restore = true;
                        }
                    }
                }
                assert!(
                    saw_badge,
                    "expected Badge wired to check_provider_integration"
                );
                assert!(
                    saw_action,
                    "expected Action wired to install_provider_integration"
                );
                assert!(saw_restore, "expected recoverable restore action");
            }
            _ => panic!("expected Section as top-level notifications field"),
        }
    }
}

pub(super) fn capability_probe() -> Option<crate::provider::CapabilityProbe> {
    serde_json::from_str::<crate::js_runtime::PluginManifest>(super::MANIFEST_JSON)
        .ok()?
        .spawn
        .capability_probe
}
