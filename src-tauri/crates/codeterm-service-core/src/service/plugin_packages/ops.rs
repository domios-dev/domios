use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use base64::Engine as _;
use codeterm_plugin::bundled_apps::BundledAppRegistryHandle;
use codeterm_plugin::js_runtime::{
    has_method, load_one, unknown_template_placeholder, PluginManifest,
    LAUNCH_TEMPLATE_PLACEHOLDERS, RESUME_TEMPLATE_PLACEHOLDERS,
};
use codeterm_team_package::contracts::ConsentReason;

use super::format::{pack_dompl, read_dompl, PLUGIN_FORBIDDEN_ROOT_FILES};
use super::{
    DomplPackage, PluginBundledAppPreview, PluginPackageError, PluginPackageExportRequest,
    PluginPackageExportResponse, PluginPackageExportedBytes, PluginPackageImportPreview,
    PluginPackageImportRequest, PluginPackageImportResponse, PluginPackageMeta,
    PluginPermissionSummary, DOMPL_SKILL_FILE,
};
use crate::service::package_container::{
    fs_io, PackageKind, PACKAGE_MAX_ENTRY_BYTES, PACKAGE_MAX_FILES, PACKAGE_MAX_UNPACKED_BYTES,
};
use crate::service::team_template_payload::domios_apps::format_command;
use crate::service::team_template_payload::service_port::read_app_tree_with_limits;
use crate::service::team_template_start::{ConsentActor, ConsentLedger};
use crate::service::workspace_apps::capabilities::skill_doc_preview_from_bytes;
use crate::service::workspace_apps::registry::clean_display_path;
use crate::service::workspace_apps::team_apps::safe_stage_path;
use crate::service::workspace_apps::DomappImportConsent;
use crate::service::ServiceContext;

struct DaemonPluginLifecycle;

impl codeterm_plugins::InstallLifecycle for DaemonPluginLifecycle {
    fn install(
        &self,
        id: &str,
        destination: &Path,
        operation: &mut codeterm_plugins::InstallOperation<'_>,
    ) -> Result<(), String> {
        codeterm_plugin::js_runtime::hot_reload::with_quiesced_install(id, destination, |reload| {
            operation(reload)
        })
    }
}

pub fn read_archive_from_path(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    raw_path: &str,
) -> Result<Vec<u8>, PluginPackageError> {
    fs_io::read_archive_from_path(svc, caller_tab_id, raw_path, PackageKind::Plugin)
        .map_err(Into::into)
}

fn enabled_capabilities(manifest: &PluginManifest) -> Vec<String> {
    let c = &manifest.capabilities;
    let mut out = Vec::new();
    if c.agent_provider {
        out.push("agentProvider".into());
    }
    if c.agent_runtime.is_some() {
        out.push("agentRuntime".into());
    }
    if c.secret_backend.enabled() {
        out.push("secretBackend".into());
    }
    if c.transcriber {
        out.push("transcriber".into());
    }
    if !c.graph_nodes.is_empty() {
        out.push("graphNodes".into());
    }
    if c.decision_model.enabled {
        out.push("decisionModel".into());
    }
    if c.glance_view {
        out.push("glanceView".into());
    }
    if c.status_bubble {
        out.push("statusBubble".into());
    }
    if c.titlebar_tray.enabled() {
        out.push("titlebarTray".into());
    }
    if c.view {
        out.push("view".into());
    }
    if c.chat_backend.enabled() {
        out.push("chatBackend".into());
    }
    if c.chat_preprocessor.enabled() {
        out.push("chatPreprocessor".into());
    }
    if c.webhook_receiver.is_some() {
        out.push("webhookReceiver".into());
    }
    if c.local_recording_trigger.is_some() {
        out.push("localRecordingTrigger".into());
    }
    if !manifest.apps.is_empty() {
        out.push("bundledApps".into());
    }
    out
}

pub fn summarize_sensitive_permissions(manifest: &PluginManifest) -> Vec<PluginPermissionSummary> {
    let mut out = Vec::new();
    let p = &manifest.permissions;
    let c = &manifest.capabilities;

    // 1. Network hosts
    if !p.network.allow.is_empty() {
        out.push(PluginPermissionSummary {
            category: "network".into(),
            key: "network".into(),
            label: "Outbound network hosts".into(),
            details: p.network.allow.clone(),
        });
    }

    // 2. Secrets & credentials
    if p.secrets {
        out.push(PluginPermissionSummary {
            category: "secrets".into(),
            key: "secrets".into(),
            label: "Access per-plugin secret bucket".into(),
            details: Vec::new(),
        });
    }
    if c.secret_backend.enabled() {
        out.push(PluginPermissionSummary {
            category: "secrets".into(),
            key: "secret_backend".into(),
            label: "Act as a host secret vault backend".into(),
            details: if c.secret_backend.auto_unlock() {
                vec!["autoUnlock".into()]
            } else {
                Vec::new()
            },
        });
    }
    if !manifest.credentials.is_empty() {
        let names = manifest
            .credentials
            .iter()
            .map(|cred| format!("{} ({})", cred.id, cred.file))
            .collect();
        out.push(PluginPermissionSummary {
            category: "secrets".into(),
            key: "credentials".into(),
            label: "Host-managed credential files".into(),
            details: names,
        });
    }

    // 3. Receivers & webhooks
    if let Some(receiver) = c.webhook_receiver.as_ref() {
        let mut details = vec![format!("{:?}", receiver.kind).to_ascii_lowercase()];
        if receiver.audio {
            details.push("audio".into());
        }
        out.push(PluginPermissionSummary {
            category: "receivers".into(),
            key: "webhook_receiver".into(),
            label: "Receive inbound webhooks".into(),
            details,
        });
    }
    if p.local_recording || c.local_recording_trigger.is_some() {
        out.push(PluginPermissionSummary {
            category: "receivers".into(),
            key: "local_recording".into(),
            label: "Record from your selected microphone".into(),
            details: Vec::new(),
        });
    }
    if p.graph_events || !c.graph_nodes.event_sources.is_empty() {
        let sources: Vec<String> = c
            .graph_nodes
            .event_sources
            .iter()
            .map(|src| src.kind.clone())
            .collect();
        out.push(PluginPermissionSummary {
            category: "receivers".into(),
            key: "graph_events".into(),
            label: "Publish workflow / blueprint events".into(),
            details: sources,
        });
    }

    // 4. Provider & agent runtime
    let mut runtime_caps = Vec::new();
    if c.agent_provider {
        runtime_caps.push("agentProvider".into());
    }
    if c.agent_runtime.is_some() {
        runtime_caps.push("agentRuntime".into());
    }
    if c.chat_backend.enabled() {
        runtime_caps.push("chatBackend".into());
    }
    if c.chat_preprocessor.enabled() {
        runtime_caps.push("chatPreprocessor".into());
    }
    if !runtime_caps.is_empty() {
        out.push(PluginPermissionSummary {
            category: "agent_runtime".into(),
            key: "provider_runtime".into(),
            label: "Provider / agent runtime integration".into(),
            details: runtime_caps,
        });
    }
    if p.spawn_agents {
        out.push(PluginPermissionSummary {
            category: "agent_runtime".into(),
            key: "spawn_agents".into(),
            label: "Spawn and drive agents".into(),
            details: Vec::new(),
        });
    }
    if p.manage_workspaces {
        out.push(PluginPermissionSummary {
            category: "agent_runtime".into(),
            key: "manage_workspaces".into(),
            label: "Create and manage workspaces".into(),
            details: Vec::new(),
        });
    }
    if p.agent_commands {
        out.push(PluginPermissionSummary {
            category: "agent_runtime".into(),
            key: "agent_commands".into(),
            label: "Handle agent CLI commands".into(),
            details: manifest.agent_verbs.clone(),
        });
    }
    if p.send_text {
        out.push(PluginPermissionSummary {
            category: "agent_runtime".into(),
            key: "send_text".into(),
            label: "Send input to terminal tabs".into(),
            details: Vec::new(),
        });
    }

    // 5. Host I/O
    if manifest.host_io_jobs {
        out.push(PluginPermissionSummary {
            category: "host_io".into(),
            key: "host_io_jobs".into(),
            label: "Host I/O jobs".into(),
            details: Vec::new(),
        });
    }
    if !p.subprocess.allow.is_empty() {
        out.push(PluginPermissionSummary {
            category: "host_io".into(),
            key: "subprocess".into(),
            label: "Run host subprocess binaries".into(),
            details: p.subprocess.allow.clone(),
        });
    }
    if !p.project_files.is_empty() {
        out.push(PluginPermissionSummary {
            category: "host_io".into(),
            key: "project_files".into(),
            label: "Read/write project files".into(),
            details: p.project_files.clone(),
        });
    }
    if p.surfaces {
        out.push(PluginPermissionSummary {
            category: "host_io".into(),
            key: "surfaces".into(),
            label: "Invoke host UI surfaces".into(),
            details: Vec::new(),
        });
    }
    if p.analytics {
        out.push(PluginPermissionSummary {
            category: "host_io".into(),
            key: "analytics".into(),
            label: "Read machine-wide KPI analytics".into(),
            details: Vec::new(),
        });
    }
    if !manifest.data_paths.is_empty() {
        out.push(PluginPermissionSummary {
            category: "host_io".into(),
            key: "data_paths".into(),
            label: "Declare host data directories".into(),
            details: manifest.data_paths.clone(),
        });
    }

    out
}

fn validate_command_templates(manifest: &PluginManifest) -> Result<(), String> {
    let checks = [
        (
            "commands.launchArgsFormat",
            manifest.commands.launch_args_format.as_deref(),
            LAUNCH_TEMPLATE_PLACEHOLDERS,
        ),
        (
            "commands.resumeArgsFormat",
            manifest.commands.resume_args_format.as_deref(),
            RESUME_TEMPLATE_PLACEHOLDERS,
        ),
    ];
    for (field, template, allowed) in checks {
        let Some(template) = template else { continue };
        if let Some(name) = unknown_template_placeholder(template, allowed) {
            return Err(format!(
                "template: {field} contains unknown placeholder '{name}' (allowed: {})",
                allowed.join(", ")
            ));
        }
    }
    Ok(())
}

struct ValidatedPlugin {
    manifest: PluginManifest,
    warnings: Vec<String>,
}

/// Runs the exact same strict validation as `domios plugin validate`:
/// `PluginManifest::load` (deny_unknown_fields + bundled app resolution/confinement),
/// command template validation, and a real QuickJS `load_one` eval + hostApi check.
fn validate_plugin_dir(dir: &Path) -> Result<ValidatedPlugin, PluginPackageError> {
    let manifest_path = dir.join("plugin.json");
    if !manifest_path.is_file() {
        return Err(PluginPackageError::InvalidPackage(format!(
            "Plugin package has no plugin.json in {}",
            dir.display()
        )));
    }
    let manifest = PluginManifest::load(&manifest_path)
        .map_err(|error| PluginPackageError::InvalidPackage(format!("manifest: {error}")))?;
    validate_command_templates(&manifest).map_err(PluginPackageError::InvalidPackage)?;
    let provider = load_one(&manifest_path)
        .map_err(|error| PluginPackageError::InvalidPackage(format!("load: {error}")))?;
    let mut warnings = Vec::new();
    if manifest.capabilities.agent_provider
        && !has_method(provider.vm(), "buildLaunchCommand")
        && manifest.commands.launch_args_format.is_none()
    {
        warnings.push(
            "buildLaunchCommand is neither exported nor declared as commands.launchArgsFormat"
                .into(),
        );
    }
    Ok(ValidatedPlugin { manifest, warnings })
}

fn unpack_to_staging(pkg: &DomplPackage, staging_root: &Path) -> Result<(), PluginPackageError> {
    let canonical_root = staging_root
        .canonicalize()
        .unwrap_or_else(|_| staging_root.to_path_buf());
    for (rel_path, bytes) in &pkg.files {
        let target_file = safe_stage_path(&canonical_root, rel_path)
            .map_err(|error| PluginPackageError::InvalidPackage(error.to_string()))?;
        if let Some(parent) = target_file.parent() {
            fs::create_dir_all(parent).map_err(|error| {
                PluginPackageError::Internal(format!("create staged plugin parent dir: {error}"))
            })?;
            codeterm_util::safe_tree::refuse_linked_ancestors(parent)
                .map_err(PluginPackageError::Forbidden)?;
        }
        codeterm_util::atomic_write::write_atomic(&target_file, bytes).map_err(|error| {
            PluginPackageError::Internal(format!("write staged plugin file '{rel_path}': {error}"))
        })?;
    }
    if let Some(skill_bytes) = pkg.skill_md.as_ref() {
        let target_skill = safe_stage_path(&canonical_root, DOMPL_SKILL_FILE)
            .map_err(|error| PluginPackageError::InvalidPackage(error.to_string()))?;
        codeterm_util::atomic_write::write_atomic(&target_skill, skill_bytes).map_err(|error| {
            PluginPackageError::Internal(format!("write staged {DOMPL_SKILL_FILE}: {error}"))
        })?;
    }
    Ok(())
}

fn extract_doc_preview(
    pkg: &DomplPackage,
    manifest: &PluginManifest,
) -> (Option<String>, Option<String>) {
    if let Some(bytes) = pkg.skill_md.as_deref() {
        if let Some(preview) = skill_doc_preview_from_bytes(bytes) {
            return (Some(DOMPL_SKILL_FILE.to_string()), Some(preview));
        }
    }
    let candidates: Vec<&str> = [
        manifest.agent_guide.as_deref(),
        manifest.readme.as_deref(),
        Some("README.md"),
        Some("readme.md"),
    ]
    .into_iter()
    .flatten()
    .collect();

    for candidate in candidates {
        let normalized = candidate.trim_start_matches("./");
        if let Some((path, bytes)) = pkg.files.iter().find(|(path, _)| path == normalized) {
            if let Some(preview) = skill_doc_preview_from_bytes(bytes) {
                return (Some(path.clone()), Some(preview));
            }
        }
    }
    (None, None)
}

fn consent_identity(pkg: &DomplPackage) -> String {
    format!("dompl:{}", pkg.content_hash)
}

fn consent_reasons_for_plugin(
    manifest: &PluginManifest,
    permissions: &[PluginPermissionSummary],
) -> Vec<ConsentReason> {
    let mut reasons = vec![ConsentReason::UnverifiedPackage];
    let has_app_backend = manifest.apps.iter().any(|app| app.backend.is_some());
    if !permissions.is_empty() || has_app_backend {
        reasons.push(ConsentReason::NewGrants);
    }
    reasons
}

fn consent_reason_label(reason: ConsentReason) -> String {
    match reason {
        ConsentReason::UnverifiedPackage => "unverified_package".into(),
        ConsentReason::NewGrants => "new_grants".into(),
    }
}

fn bundled_app_previews(manifest: &PluginManifest) -> Vec<PluginBundledAppPreview> {
    manifest
        .apps
        .iter()
        .map(|app| PluginBundledAppPreview {
            slug: app.slug.clone(),
            title: app.title.clone(),
            description: app.description.clone(),
            icon: app.icon.clone(),
            entry: app.entry.clone(),
            has_backend: app.backend.is_some(),
            backend_command: app
                .backend
                .as_ref()
                .map(|b| format_command(&b.command, &b.args)),
        })
        .collect()
}

fn extract_skill_md(files: &mut Vec<(String, Vec<u8>)>) -> Option<Vec<u8>> {
    let idx = files
        .iter()
        .position(|(path, _)| path == DOMPL_SKILL_FILE)?;
    Some(files.remove(idx).1)
}

fn existing_installed_version(data_dir: &Path, id: &str) -> (bool, Option<String>) {
    let installed_dir = data_dir.join("plugins").join(id);
    if !installed_dir.is_dir() {
        return (false, None);
    }
    let version = PluginManifest::load(&installed_dir.join("plugin.json"))
        .ok()
        .map(|m| m.version);
    (true, version)
}

/// Exports an installed plugin from `<data_dir>/plugins/<id>` into portable `.dompl` bytes.
pub fn export_dompl_bytes(
    svc: &ServiceContext,
    id: &str,
) -> Result<PluginPackageExportedBytes, PluginPackageError> {
    codeterm_plugin::plugin_id::validate(id)
        .map_err(|error| PluginPackageError::BadRequest(format!("Invalid plugin id: {error}")))?;
    let plugin_dir = svc.agent_pad_data_dir.join("plugins").join(id);
    if !plugin_dir.is_dir() || !plugin_dir.join("plugin.json").is_file() {
        return Err(PluginPackageError::NotFound(format!(
            "Plugin '{id}' is not installed under {}",
            clean_display_path(&svc.agent_pad_data_dir.join("plugins"))
        )));
    }
    let canonical_source = plugin_dir.canonicalize().map_err(|error| {
        PluginPackageError::Internal(format!("canonicalize plugin directory: {error}"))
    })?;
    let validated = validate_plugin_dir(&canonical_source)?;
    let manifest = validated.manifest;

    let scan = read_app_tree_with_limits(
        &canonical_source,
        PACKAGE_MAX_FILES,
        PACKAGE_MAX_ENTRY_BYTES as u64,
        PACKAGE_MAX_UNPACKED_BYTES,
    )
    .map_err(|error| {
        if error.contains("exceeds") || error.contains("more than") {
            PluginPackageError::PayloadTooLarge(error)
        } else {
            PluginPackageError::BadRequest(error)
        }
    })?;

    // Strip host-local plugin state files (never travel in .dompl).
    let mut files: Vec<(String, Vec<u8>)> = scan
        .files
        .into_iter()
        .filter(|(rel, _)| !PLUGIN_FORBIDDEN_ROOT_FILES.contains(&rel.as_str()))
        .collect();
    let skill_md = extract_skill_md(&mut files);

    let meta = PluginPackageMeta {
        id: manifest.id.clone(),
        version: manifest.version.clone(),
        display_name: manifest.display_name.clone(),
        description: manifest.description.clone(),
        entry: manifest.entry.clone(),
        min_codeterm: manifest.min_codeterm.clone(),
        host_api: manifest.host_api,
        license: manifest.license.clone(),
        homepage: manifest.homepage.clone(),
        capabilities: enabled_capabilities(&manifest),
        bundled_apps: manifest.apps.iter().map(|app| app.slug.clone()).collect(),
    };
    let exported_by = codeterm_build_info::version().to_string();
    let (pkg, bytes) = pack_dompl(meta, &exported_by, files, skill_md)?;
    let file_count = pkg.files.len() + usize::from(pkg.skill_md.is_some());
    Ok(PluginPackageExportedBytes {
        filename: format!("{}.dompl", pkg.meta.id),
        meta: pkg.meta,
        content_hash: pkg.content_hash,
        exported_by: pkg.exported_by,
        bytes,
        file_hash: pkg.file_hash,
        file_count,
    })
}

pub fn export_dompl(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    req: PluginPackageExportRequest,
) -> Result<PluginPackageExportResponse, PluginPackageError> {
    let exported = export_dompl_bytes(svc, &req.id)?;
    let written_path = fs_io::write_exported_archive(
        svc,
        caller_tab_id,
        req.out.as_deref(),
        req.inline_base64,
        "plugin-exports",
        &exported.filename,
        PackageKind::Plugin,
        &exported.bytes,
    )?;
    let archive_base64 = req
        .inline_base64
        .then(|| base64::engine::general_purpose::STANDARD.encode(&exported.bytes));
    Ok(PluginPackageExportResponse {
        id: exported.meta.id,
        version: exported.meta.version,
        filename: exported.filename,
        path: written_path,
        content_hash: exported.content_hash,
        file_hash: exported.file_hash,
        exported_by: exported.exported_by,
        size_bytes: exported.bytes.len(),
        file_count: exported.file_count,
        archive_base64,
    })
}

fn validate_staged_dompl(
    svc: &ServiceContext,
    archive_bytes: &[u8],
) -> Result<(DomplPackage, tempfile::TempDir, ValidatedPlugin), PluginPackageError> {
    let pkg = read_dompl(archive_bytes)?;
    codeterm_plugins::check_third_party_import_id_allowed(&svc.agent_pad_data_dir, &pkg.meta.id)
        .map_err(PluginPackageError::Forbidden)?;

    let staging = tempfile::tempdir().map_err(|error| {
        PluginPackageError::Internal(format!("create .dompl validation staging dir: {error}"))
    })?;
    unpack_to_staging(&pkg, staging.path())?;
    let validated = validate_plugin_dir(staging.path())?;
    if validated.manifest.id != pkg.meta.id {
        return Err(PluginPackageError::InvalidPackage(format!(
            "Package manifest id '{}' does not match plugin.json id '{}'",
            pkg.meta.id, validated.manifest.id
        )));
    }
    // Re-check against the parsed plugin.json id for defense in depth.
    codeterm_plugins::check_third_party_import_id_allowed(
        &svc.agent_pad_data_dir,
        &validated.manifest.id,
    )
    .map_err(PluginPackageError::Forbidden)?;
    Ok((pkg, staging, validated))
}

pub fn preview_dompl_import(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    archive_bytes: &[u8],
) -> Result<PluginPackageImportPreview, PluginPackageError> {
    ConsentLedger::with_for_data_dir(svc.data_dir(), |ledger| {
        preview_dompl_import_with_ledger(svc, caller_tab_id, archive_bytes, ledger)
    })
}

pub fn preview_dompl_import_with_ledger(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    archive_bytes: &[u8],
    ledger: &ConsentLedger,
) -> Result<PluginPackageImportPreview, PluginPackageError> {
    let (pkg, _staging, validated) = validate_staged_dompl(svc, archive_bytes)?;
    let manifest = validated.manifest;
    let host_version = codeterm_build_info::version().to_string();
    let (compatible, compatibility_error) = match codeterm_plugins::check_min_codeterm_compatible(
        manifest.min_codeterm.as_deref(),
        &host_version,
    ) {
        Ok(()) => (true, None),
        Err(reason) => (false, Some(reason)),
    };

    let confined = caller_tab_id.is_some_and(|tab_id| {
        crate::service::execution_sandbox::refuse_confined_install(svc, tab_id).is_err()
    });
    let sensitive_permissions = summarize_sensitive_permissions(&manifest);
    let reasons = consent_reasons_for_plugin(&manifest, &sensitive_permissions);
    let identity = consent_identity(&pkg);
    let accepted = if caller_tab_id.is_none() {
        ledger.accepted_by_owner(&identity)
    } else {
        ledger.accepted_identity(&identity)
    };
    let decision_id = if !confined && compatible && !accepted {
        Some(ledger.issue_for_identity(&identity, &reasons))
    } else {
        None
    };

    let (already_installed, installed_version) =
        existing_installed_version(&svc.agent_pad_data_dir, &manifest.id);
    let (doc_source, doc_preview) = extract_doc_preview(&pkg, &manifest);
    let file_count = pkg.files.len() + usize::from(pkg.skill_md.is_some());

    Ok(PluginPackageImportPreview {
        format: pkg.format,
        id: manifest.id.clone(),
        version: manifest.version.clone(),
        display_name: manifest.display_name.clone(),
        description: manifest.description.clone(),
        license: manifest.license.clone(),
        homepage: manifest.homepage.clone(),
        entry: manifest.entry.clone(),
        host_api: manifest.host_api,
        min_codeterm: manifest.min_codeterm.clone(),
        host_version,
        compatible,
        compatibility_error,
        already_installed,
        installed_version,
        requires_reload: manifest.requires_reload,
        unsigned: true,
        capabilities: enabled_capabilities(&manifest),
        agent_verbs: manifest.agent_verbs.clone(),
        sensitive_permissions,
        bundled_apps: bundled_app_previews(&manifest),
        content_hash: pkg.content_hash,
        file_hash: pkg.file_hash,
        exported_by: pkg.exported_by,
        file_count,
        total_bytes: pkg.total_bytes,
        doc_source,
        doc_preview,
        warnings: validated.warnings,
        consent: DomappImportConsent {
            required: true,
            accepted,
            reasons: reasons.into_iter().map(consent_reason_label).collect(),
            decision_id,
        },
    })
}

pub fn import_dompl(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    archive_bytes: &[u8],
    req: PluginPackageImportRequest,
) -> Result<PluginPackageImportResponse, PluginPackageError> {
    ConsentLedger::with_for_data_dir(svc.data_dir(), |ledger| {
        import_dompl_with_ledger(svc, caller_tab_id, archive_bytes, req, ledger)
    })
}

pub fn import_dompl_with_ledger(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    archive_bytes: &[u8],
    req: PluginPackageImportRequest,
    ledger: &ConsentLedger,
) -> Result<PluginPackageImportResponse, PluginPackageError> {
    if let Some(tab_id) = caller_tab_id {
        crate::service::execution_sandbox::refuse_confined_install(svc, tab_id)
            .map_err(PluginPackageError::Forbidden)?;
    }
    let (pkg, staging, validated) = validate_staged_dompl(svc, archive_bytes)?;
    let manifest = validated.manifest;
    let host_version = codeterm_build_info::version().to_string();

    if let Err(reason) = codeterm_plugins::check_min_codeterm_compatible(
        manifest.min_codeterm.as_deref(),
        &host_version,
    ) {
        return Err(PluginPackageError::InvalidPackage(format!(
            "Plugin '{}' {reason}",
            manifest.id
        )));
    }

    let sensitive_permissions = summarize_sensitive_permissions(&manifest);
    let reasons = consent_reasons_for_plugin(&manifest, &sensitive_permissions);
    let reason_labels: Vec<String> = reasons.iter().copied().map(consent_reason_label).collect();
    let identity = consent_identity(&pkg);

    let already_accepted = if caller_tab_id.is_none() {
        ledger.accepted_by_owner(&identity)
    } else {
        ledger.accepted_identity(&identity)
    };
    if !already_accepted {
        if !ledger.admits_identity(req.decision_id.as_deref(), &identity, &reasons) {
            return Err(PluginPackageError::ConsentRequired {
                reasons: reason_labels,
                message: "Explicit confirmation is required before installing a .dompl plugin; preview and confirm with --accept first.".into(),
            });
        }
        ledger
            .accept_identity_by(&identity, ConsentActor::from_tab_id(caller_tab_id))
            .map_err(|error| {
                PluginPackageError::Internal(format!("record install consent: {error}"))
            })?;
    }

    let ctx = codeterm_plugins::PluginCtx {
        data_root: svc.agent_pad_data_dir.clone(),
        version: Some(host_version),
    };
    let use_live_watcher = codeterm_plugin::js_runtime::hot_reload::has_watcher()
        && same_data_root(&svc.agent_pad_data_dir, &crate::paths::data_dir());

    let install_output = if use_live_watcher {
        codeterm_plugins::with_install_lifecycle(Arc::new(DaemonPluginLifecycle), || {
            codeterm_plugins::install_unpacked_package(
                ctx,
                staging.path(),
                &manifest.id,
                &pkg.file_hash,
            )
        })
    } else {
        codeterm_plugins::install_unpacked_package(
            ctx,
            staging.path(),
            &manifest.id,
            &pkg.file_hash,
        )
    }
    .map_err(|error| {
        if error.contains("reserved") || error.contains("official") {
            PluginPackageError::Forbidden(error)
        } else {
            PluginPackageError::Internal(error)
        }
    })?;

    let installed_path = install_output
        .get("path")
        .and_then(serde_json::Value::as_str)
        .map(PathBuf::from)
        .unwrap_or_else(|| svc.agent_pad_data_dir.join("plugins").join(&manifest.id));
    let reload_required = install_output
        .get("reload_required")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(manifest.requires_reload);

    // When running without the live watcher (e.g. isolated ServiceFixture tests), resolve and
    // register plugin-bundled apps from the installed directory directly.
    if !use_live_watcher {
        if let Ok(installed_manifest) = PluginManifest::load(&installed_path.join("plugin.json")) {
            if !installed_manifest.resolved_apps.is_empty() {
                if let Some(bundled) = svc.try_ext::<BundledAppRegistryHandle>() {
                    bundled.register(
                        installed_manifest.id.clone(),
                        Arc::new(installed_manifest.resolved_apps.clone()),
                    );
                }
                svc.workspace_apps().reconcile_plugin_bundled_apps(
                    svc,
                    &installed_manifest.id,
                    false,
                );
            }
            if !installed_manifest.resolved_specializations.is_empty() {
                if let Some(specs) =
                    svc.try_ext::<codeterm_plugin::specializations::SpecializationRegistryHandle>()
                {
                    codeterm_plugin::specializations::register_plugin_specializations(
                        specs,
                        &installed_manifest.id,
                        &installed_manifest.resolved_specializations,
                        false,
                    );
                }
            }
        }
    }

    if let Some(agent_cmds) = svc.try_ext::<crate::agent_commands::AgentCommandRegistryHandle>() {
        crate::service::plugin_skills::sync(&svc.mem, agent_cmds);
    }

    Ok(PluginPackageImportResponse {
        id: manifest.id,
        version: manifest.version,
        display_name: manifest.display_name,
        path: clean_display_path(&installed_path),
        content_hash: pkg.content_hash,
        file_hash: pkg.file_hash,
        exported_by: pkg.exported_by,
        reload_required,
        bundled_apps: manifest.apps.into_iter().map(|app| app.slug).collect(),
        agent_verbs: manifest.agent_verbs,
    })
}

fn same_data_root(left: &Path, right: &Path) -> bool {
    match (left.canonicalize(), right.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => left == right,
    }
}
