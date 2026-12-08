use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use codeterm_team_package::contracts::ConsentReason;

use super::format::{pack_domapp, read_domapp};
use super::{
    DomappExportRequest, DomappExportResponse, DomappExportedBytes, DomappImportConsent,
    DomappImportPreview, DomappImportRequest, DomappImportResponse, DomappManifest, DomappPackage,
    DomappSecretAsk, DOMAPP_FORMAT_VERSION, DOMAPP_SKILL_FILE,
};
use crate::service::package_container::{fs_io, PackageKind};
use crate::service::team_exchange::scrub::detect_app_secret;
use crate::service::team_template_payload::domios_apps::{
    format_command, is_sensitive_env_key, is_valid_atp_secret_name,
};
use crate::service::team_template_payload::service_port::{
    inferred_app_setup, read_app_tree_with_limits, sanitize_backend_env,
};
use crate::service::team_template_start::{ConsentActor, ConsentLedger};
use crate::service::workspace_apps::builtin_apps;
use crate::service::workspace_apps::capabilities::{
    is_scope_visible, skill_doc_preview_from_bytes, CallerScopeVisibility,
};
use crate::service::workspace_apps::core_apps;
use crate::service::workspace_apps::plugin_apps;
use crate::service::workspace_apps::registry::{
    clean_display_path, emit_apps_changed, new_app_id, now_epoch_ms, WorkspaceAppsRegistry,
};
use crate::service::workspace_apps::scope;
use crate::service::workspace_apps::store;
use crate::service::workspace_apps::team_apps::{
    run_bundled_app_setup, safe_stage_path, StagingGuard,
};
use crate::service::workspace_apps::types::{
    AppForkProvenance, AppImportProvenance, AppScope, LaunchWorkspaceAppRequest, SavedWorkspaceApp,
    WorkspaceAppError, WorkspaceAppSource, WORKSPACE_APP_PROTOCOL_VERSION,
};
use crate::service::workspace_apps::validation::{
    resolve_safe_file, validate_entry, validate_slug,
};
use crate::service::ServiceContext;

const MAX_SLUG_LEN: usize = 64;
const MAX_EXPORT_FILE_BYTES: u64 = 16 * 1024 * 1024;

fn caller_visibility(svc: &ServiceContext, caller_tab_id: Option<&str>) -> CallerScopeVisibility {
    match caller_tab_id.map(str::trim).filter(|s| !s.is_empty()) {
        None => CallerScopeVisibility::Owner,
        Some(tab_id) => {
            let team_id = svc
                .mux
                .read()
                .get_tab(tab_id)
                .and_then(|tab| tab.team_id.clone());
            CallerScopeVisibility::Agent {
                tab_id: tab_id.to_string(),
                team_id,
            }
        }
    }
}

fn source_is_visible(saved: &SavedWorkspaceApp, visibility: &CallerScopeVisibility) -> bool {
    std::iter::once(&saved.scope)
        .chain(saved.installed_scopes.iter())
        .any(|s| is_scope_visible(s, visibility))
}

fn slug_exists(svc: &ServiceContext, slug: &str) -> bool {
    let apps_paths = super::super::paths::AppsPaths::from_service(svc);
    builtin_apps::is_builtin_slug(slug)
        || core_apps::is_core_slug(slug)
        || plugin_apps::find_plugin_app_by_slug(svc, slug).is_some()
        || store::load_saved_app_by_slug(apps_paths.root(), slug, None).is_ok()
}

fn make_disambiguated_slug(base: &str, suffix_num: u32) -> String {
    let tail = format!("-{suffix_num}");
    let max_prefix = MAX_SLUG_LEN.saturating_sub(tail.len());
    let mut prefix: String = base.chars().take(max_prefix).collect();
    while prefix.ends_with('-') {
        prefix.pop();
    }
    if prefix.is_empty() {
        format!("app{tail}")
    } else {
        format!("{prefix}{tail}")
    }
}

pub(crate) fn resolve_import_slug(
    svc: &ServiceContext,
    package_slug: &str,
    requested_override: Option<&str>,
) -> Result<(String, bool), WorkspaceAppError> {
    if let Some(raw) = requested_override.map(str::trim).filter(|s| !s.is_empty()) {
        validate_slug(raw)?;
        if slug_exists(svc, raw) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Cannot import into slug '{raw}': an app with that slug already exists"
            )));
        }
        return Ok((raw.to_string(), false));
    }

    validate_slug(package_slug)?;
    if !slug_exists(svc, package_slug) {
        return Ok((package_slug.to_string(), false));
    }
    for n in 2..=99 {
        let candidate = make_disambiguated_slug(package_slug, n);
        if !slug_exists(svc, &candidate) {
            validate_slug(&candidate)?;
            return Ok((candidate, true));
        }
    }
    Err(WorkspaceAppError::BadRequest(format!(
        "Could not allocate an unused slug for '{package_slug}'; pass --slug <NEW>"
    )))
}

fn consent_identity(pkg: &DomappPackage) -> String {
    format!("domapp:{}", pkg.manifest.content_hash)
}

pub(crate) fn consent_reasons_for_package(pkg: &DomappPackage) -> Vec<ConsentReason> {
    if pkg.manifest.setup.is_some() || pkg.manifest.backend.is_some() {
        vec![ConsentReason::NewGrants]
    } else {
        Vec::new()
    }
}

fn consent_reason_label(reason: ConsentReason) -> String {
    match reason {
        ConsentReason::UnverifiedPackage => "unverified_package".to_string(),
        ConsentReason::NewGrants => "new_grants".to_string(),
    }
}

pub fn read_archive_from_path(
    svc: &ServiceContext,
    caller_tab_id: Option<&str>,
    raw_path: &str,
) -> Result<Vec<u8>, WorkspaceAppError> {
    fs_io::read_archive_from_path(svc, caller_tab_id, raw_path, PackageKind::App)
        .map_err(Into::into)
}

fn collect_secret_asks_and_sanitize_backend(
    backend: Option<&crate::service::workspace_apps::types::AppBackendSpec>,
    canonical_root: &Path,
) -> (
    Option<crate::service::workspace_apps::types::AppBackendSpec>,
    Vec<DomappSecretAsk>,
    Vec<String>,
) {
    let Some(orig) = backend else {
        return (None, Vec::new(), Vec::new());
    };
    let mut spec = orig.clone();
    if let Some(raw_cwd) = spec.cwd.as_deref() {
        let cwd_path = Path::new(raw_cwd);
        if cwd_path.is_absolute() {
            if let Ok(canon_cwd) = cwd_path.canonicalize() {
                if canon_cwd == canonical_root {
                    spec.cwd = Some(".".to_string());
                } else if let Ok(rel) = canon_cwd.strip_prefix(canonical_root) {
                    spec.cwd = Some(rel.to_string_lossy().replace('\\', "/"));
                } else {
                    spec.cwd = None;
                }
            } else {
                spec.cwd = None;
            }
        }
    }

    let (kept_env, mut ask_names) = sanitize_backend_env(&spec.env);
    // Also convert any non-uppercase sensitive env keys into UPPER_SNAKE_CASE asks.
    for (key, value) in &spec.env {
        if kept_env.contains_key(key) {
            continue;
        }
        let value_is_secret = detect_app_secret(value).is_some();
        if is_sensitive_env_key(key) || value_is_secret {
            let candidate = if is_valid_atp_secret_name(key) {
                key.clone()
            } else {
                key.to_ascii_uppercase()
            };
            if is_valid_atp_secret_name(&candidate) && !ask_names.contains(&candidate) {
                ask_names.push(candidate);
            }
        }
    }
    ask_names.sort();
    spec.env = kept_env;

    let asks = ask_names
        .iter()
        .map(|name| DomappSecretAsk {
            name: name.clone(),
            purpose: Some(format!(
                "Backend environment variable `{name}`; configure before launch"
            )),
            required: true,
        })
        .collect();
    (Some(spec), asks, ask_names)
}

fn extract_skill_md(files: &mut Vec<(String, Vec<u8>)>) -> Option<Vec<u8>> {
    let idx = files
        .iter()
        .position(|(path, _)| path == DOMAPP_SKILL_FILE)?;
    Some(files.remove(idx).1)
}

impl WorkspaceAppsRegistry {
    pub fn export_domapp_bytes(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        slug: &str,
        workspace_id: Option<&str>,
    ) -> Result<DomappExportedBytes, WorkspaceAppError> {
        validate_slug(slug)?;
        if builtin_apps::is_builtin_slug(slug) {
            return Err(WorkspaceAppError::BadRequest(format!(
                "Built-in app '{slug}' cannot be exported as a .domapp package"
            )));
        }

        if let Some(entry) =
            crate::service::workspace_apps::surface_apps::find_surface_app_by_slug(svc, slug)
        {
            return Err(
                crate::service::workspace_apps::surface_apps::unsupported_surface_verb_error(
                    &entry.plugin_id,
                    &entry.saved.slug,
                ),
            );
        }

        let source_saved = match super::super::fork::find_bundled_or_fork(svc, slug) {
            Some((_, saved)) => saved,
            None => {
                let apps_paths = super::super::paths::AppsPaths::from_service(svc);
                store::load_saved_app_with_dir(apps_paths.root(), slug, workspace_id)?.1
            }
        };

        let visibility = caller_visibility(svc, caller_tab_id);
        if !source_is_visible(&source_saved, &visibility) {
            return Err(WorkspaceAppError::Forbidden(format!(
                "App '{slug}' is not visible to this caller's scope"
            )));
        }

        let is_core_or_bundled = source_saved.core
            || source_saved.bundled_by_team.is_some()
            || source_saved.bundled_by_plugin.is_some();

        let (entry, mut files, setup, backend, secrets, secrets_stripped) = match &source_saved
            .source
        {
            WorkspaceAppSource::Core {
                slug: core_slug,
                entry,
            } => {
                let entry = validate_entry(entry)?;
                let files = core_apps::collect_core_app_files(core_slug)?;
                (entry, files, None, None, Vec::new(), Vec::new())
            }
            WorkspaceAppSource::Dir { path, entry } => {
                let entry = validate_entry(entry)?;
                let source_path = PathBuf::from(path);
                if !source_path.is_dir() {
                    return Err(WorkspaceAppError::NotFound(format!(
                        "Source directory for app '{slug}' is missing on disk"
                    )));
                }
                let canonical_source = source_path.canonicalize().map_err(|error| {
                    WorkspaceAppError::Internal(format!(
                        "canonicalize source app directory: {error}"
                    ))
                })?;
                let scan = read_app_tree_with_limits(
                    &canonical_source,
                    store::MAX_SAVE_FILES,
                    MAX_EXPORT_FILE_BYTES,
                    store::MAX_SAVE_BYTES,
                )
                .map_err(|error| {
                    if error.contains("exceeds") || error.contains("more than") {
                        WorkspaceAppError::PayloadTooLarge(error)
                    } else {
                        WorkspaceAppError::BadRequest(error)
                    }
                })?;
                let setup = inferred_app_setup(source_saved.backend.as_ref(), &scan);
                let (backend, secrets, secrets_stripped) = collect_secret_asks_and_sanitize_backend(
                    source_saved.backend.as_ref(),
                    &canonical_source,
                );
                (entry, scan.files, setup, backend, secrets, secrets_stripped)
            }
            _ => {
                return Err(WorkspaceAppError::BadRequest(format!(
                    "App '{slug}' cannot be exported because it is not directory-backed"
                )));
            }
        };

        let skill_md = extract_skill_md(&mut files);
        let forked_from = if is_core_or_bundled {
            Some(AppForkProvenance {
                slug: source_saved.slug.clone(),
                revision: source_saved.revision.max(1),
                version: None,
                upstream_updated: false,
            })
        } else {
            source_saved
                .forked_from
                .clone()
                .map(|upstream| AppForkProvenance {
                    upstream_updated: false,
                    ..upstream
                })
        };

        let manifest = DomappManifest {
            format: DOMAPP_FORMAT_VERSION.to_string(),
            slug: source_saved.slug.clone(),
            title: source_saved.title.clone(),
            icon: source_saved.icon.clone(),
            description: source_saved.description.clone(),
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            entry,
            open_handles: source_saved.open_handles.clone(),
            opens: source_saved.opens.clone(),
            embeds: source_saved.embeds.clone(),
            backend,
            setup,
            secrets,
            when: source_saved.when.clone(),
            cli: source_saved.cli.clone(),
            skill: source_saved.skill.clone(),
            audience: source_saved.audience,
            forked_from,
            content_hash: String::new(),
            exported_by: codeterm_build_info::version().to_string(),
        };

        let (pkg, bytes) = pack_domapp(manifest, files, skill_md)?;
        let file_count = pkg.files.len() + usize::from(pkg.skill_md.is_some());
        Ok(DomappExportedBytes {
            filename: format!("{}.domapp", pkg.manifest.slug),
            manifest: pkg.manifest,
            bytes,
            file_hash: pkg.file_hash,
            file_count,
            secrets_stripped,
        })
    }

    pub fn export_domapp(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        req: DomappExportRequest,
    ) -> Result<DomappExportResponse, WorkspaceAppError> {
        let exported =
            self.export_domapp_bytes(svc, caller_tab_id, &req.slug, req.workspace_id.as_deref())?;

        let written_path = fs_io::write_exported_archive(
            svc,
            caller_tab_id,
            req.out.as_deref(),
            req.inline_base64,
            "app-exports",
            &exported.filename,
            PackageKind::App,
            &exported.bytes,
        )?;

        let archive_base64 = req
            .inline_base64
            .then(|| base64::engine::general_purpose::STANDARD.encode(&exported.bytes));

        Ok(DomappExportResponse {
            slug: exported.manifest.slug,
            filename: exported.filename,
            path: written_path,
            content_hash: exported.manifest.content_hash,
            file_hash: exported.file_hash,
            exported_by: exported.manifest.exported_by,
            size_bytes: exported.bytes.len(),
            file_count: exported.file_count,
            secrets_stripped: exported.secrets_stripped,
            forked_from: exported.manifest.forked_from,
            archive_base64,
        })
    }

    pub fn preview_domapp_import(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        archive_bytes: &[u8],
        req: &DomappImportRequest,
    ) -> Result<DomappImportPreview, WorkspaceAppError> {
        self.preview_domapp_import_with_ledger(
            svc,
            caller_tab_id,
            archive_bytes,
            req,
            ConsentLedger::global(),
        )
    }

    pub fn preview_domapp_import_with_ledger(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        archive_bytes: &[u8],
        req: &DomappImportRequest,
        ledger: &ConsentLedger,
    ) -> Result<DomappImportPreview, WorkspaceAppError> {
        let pkg = read_domapp(archive_bytes)?;
        let (resolved_slug, slug_collision) =
            resolve_import_slug(svc, &pkg.manifest.slug, req.slug.as_deref())?;

        let confined = caller_tab_id.is_some_and(|tab_id| {
            crate::service::execution_sandbox::refuse_confined_install(svc, tab_id).is_err()
        });
        let reasons = consent_reasons_for_package(&pkg);
        let identity = consent_identity(&pkg);
        let accepted = reasons.is_empty()
            || if caller_tab_id.is_none() {
                ledger.accepted_by_owner(&identity)
            } else {
                ledger.accepted_identity(&identity)
            };
        let decision_id = if !confined && !reasons.is_empty() && !accepted {
            Some(ledger.issue_for_identity(&identity, &reasons))
        } else {
            None
        };

        let setup_command = pkg
            .manifest
            .setup
            .as_ref()
            .map(|spec| format_command(&spec.command, &spec.args));
        let backend_command = pkg
            .manifest
            .backend
            .as_ref()
            .map(|spec| format_command(&spec.command, &spec.args));
        let file_count = pkg.files.len() + usize::from(pkg.skill_md.is_some());
        let skill_md_preview = pkg
            .skill_md
            .as_deref()
            .and_then(skill_doc_preview_from_bytes);

        Ok(DomappImportPreview {
            format: pkg.manifest.format,
            slug: pkg.manifest.slug,
            resolved_slug,
            slug_collision,
            title: pkg.manifest.title,
            icon: pkg.manifest.icon,
            description: pkg.manifest.description,
            protocol_version: pkg.manifest.protocol_version,
            entry: pkg.manifest.entry,
            open_handles: pkg.manifest.open_handles,
            opens: pkg.manifest.opens,
            embeds: pkg.manifest.embeds,
            when: pkg.manifest.when,
            cli: pkg.manifest.cli,
            skill: pkg.manifest.skill,
            audience: pkg.manifest.audience,
            forked_from: pkg.manifest.forked_from,
            content_hash: pkg.manifest.content_hash,
            file_hash: pkg.file_hash,
            exported_by: pkg.manifest.exported_by,
            file_count,
            total_bytes: pkg.total_bytes,
            has_skill_md: pkg.skill_md.is_some(),
            skill_md_preview,
            setup: pkg.manifest.setup,
            setup_command,
            backend: pkg.manifest.backend,
            backend_command,
            secrets: pkg.manifest.secrets,
            consent: DomappImportConsent {
                required: !reasons.is_empty(),
                accepted,
                reasons: reasons.into_iter().map(consent_reason_label).collect(),
                decision_id,
            },
        })
    }

    pub fn import_domapp(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        archive_bytes: &[u8],
        req: DomappImportRequest,
        api_port: u16,
    ) -> Result<DomappImportResponse, WorkspaceAppError> {
        self.import_domapp_with_ledger(
            svc,
            caller_tab_id,
            archive_bytes,
            req,
            api_port,
            ConsentLedger::global(),
        )
    }

    pub fn import_domapp_with_ledger(
        &self,
        svc: &ServiceContext,
        caller_tab_id: Option<&str>,
        archive_bytes: &[u8],
        req: DomappImportRequest,
        api_port: u16,
        ledger: &ConsentLedger,
    ) -> Result<DomappImportResponse, WorkspaceAppError> {
        if let Some(tab_id) = caller_tab_id {
            crate::service::execution_sandbox::refuse_confined_install(svc, tab_id)
                .map_err(WorkspaceAppError::Forbidden)?;
        }
        let pkg = read_domapp(archive_bytes)?;

        let effective_scope = match req.scope {
            Some(scope) => Some(scope),
            None if caller_tab_id.is_none() => Some(AppScope::General),
            None => None,
        };
        let target = scope::resolve_open_target(
            svc,
            caller_tab_id,
            effective_scope,
            req.workspace_id.as_deref(),
        )?;
        let team_ids = scope::app_team_ids(svc, None, &target.scope)?;
        let identities = scope::capture_app_team_identities(svc, &team_ids)?;

        let reasons = consent_reasons_for_package(&pkg);
        let identity = consent_identity(&pkg);
        let already_accepted = if caller_tab_id.is_none() {
            ledger.accepted_by_owner(&identity)
        } else {
            ledger.accepted_identity(&identity)
        };
        if !reasons.is_empty() && !already_accepted {
            let reason_labels: Vec<String> =
                reasons.iter().copied().map(consent_reason_label).collect();
            if !ledger.admits_identity(req.decision_id.as_deref(), &identity, &reasons) {
                return Err(WorkspaceAppError::ConsentRequired {
                    reasons: reason_labels,
                    message: "Confirmation (new_grants) is required before running app host commands; preview and confirm with --yes first.".into(),
                });
            }
            ledger
                .accept_identity_by(&identity, ConsentActor::from_tab_id(caller_tab_id))
                .map_err(|error| {
                    WorkspaceAppError::Internal(format!("record install consent: {error}"))
                })?;
        }

        let requested_slug = req
            .slug
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&pkg.manifest.slug)
            .to_string();
        let (effective_slug, slug_disambiguated) =
            resolve_import_slug(svc, &pkg.manifest.slug, req.slug.as_deref())?;

        let apps_paths = super::super::paths::AppsPaths::from_service(svc);
        let data_dir = apps_paths.root();
        let apps_root = store::global_saved_apps_root(data_dir);
        fs::create_dir_all(&apps_root).map_err(|error| {
            WorkspaceAppError::Internal(format!("create saved apps root: {error}"))
        })?;
        let staging_dir = apps_root.join(format!(".tmp-domapp-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&staging_dir).map_err(|error| {
            WorkspaceAppError::Internal(format!("create .domapp staging dir: {error}"))
        })?;
        let mut staging_guard = StagingGuard::new(staging_dir.clone());
        let staging_root = staging_dir
            .canonicalize()
            .unwrap_or_else(|_| staging_dir.clone());

        for (rel_path, bytes) in &pkg.files {
            let target_file = safe_stage_path(&staging_root, rel_path)?;
            if let Some(parent) = target_file.parent() {
                fs::create_dir_all(parent).map_err(|error| {
                    WorkspaceAppError::Internal(format!("create staged app parent dir: {error}"))
                })?;
                codeterm_util::safe_tree::refuse_linked_ancestors(parent)
                    .map_err(WorkspaceAppError::Forbidden)?;
            }
            codeterm_util::atomic_write::write_atomic(&target_file, bytes).map_err(|error| {
                WorkspaceAppError::Internal(format!("write staged app file '{rel_path}': {error}"))
            })?;
        }
        if let Some(skill_bytes) = pkg.skill_md.as_ref() {
            let target_skill = safe_stage_path(&staging_root, DOMAPP_SKILL_FILE)?;
            codeterm_util::atomic_write::write_atomic(&target_skill, skill_bytes).map_err(
                |error| {
                    WorkspaceAppError::Internal(format!(
                        "write staged {DOMAPP_SKILL_FILE}: {error}"
                    ))
                },
            )?;
        }

        resolve_safe_file(&staging_root, &pkg.manifest.entry).map_err(|_| {
            WorkspaceAppError::InvalidPackage(format!(
                "Package is missing declared entry file '{}'",
                pkg.manifest.entry
            ))
        })?;

        if let Some(setup_spec) = pkg.manifest.setup.as_ref() {
            run_bundled_app_setup(&staging_root, setup_spec)?;
            resolve_safe_file(&staging_root, &pkg.manifest.entry).map_err(|_| {
                WorkspaceAppError::Internal(format!(
                    "App '{}' entry file '{}' is missing after setup",
                    effective_slug, pkg.manifest.entry
                ))
            })?;
        }

        let now = now_epoch_ms();
        let saved_dir = store::global_saved_app_dir(data_dir, &effective_slug)?;
        let saved_app = SavedWorkspaceApp {
            id: new_app_id(),
            slug: effective_slug.clone(),
            workspace_id: target.workspace_id.clone(),
            scope: target.scope.clone(),
            installed_scopes: vec![target.scope.clone()],
            bundled_by_team: None,
            bundled_by_plugin: None,
            bundled_by_plugin_name: None,
            channel_version: None,
            core: false,
            audience: pkg.manifest.audience,
            title: pkg.manifest.title,
            description: pkg.manifest.description,
            icon: pkg.manifest.icon,
            open_handles: pkg.manifest.open_handles,
            opens: pkg.manifest.opens,
            embeds: pkg.manifest.embeds,
            when: pkg.manifest.when,
            cli: pkg.manifest.cli,
            skill: pkg.manifest.skill,
            // An import never arrives as a shadow fork: only the owner's fork may shadow a bundled slug.
            forked_from: pkg
                .manifest
                .forked_from
                .filter(|upstream| upstream.slug != effective_slug),
            imported_from: Some(AppImportProvenance {
                file_hash: pkg.file_hash,
                exported_by: pkg.manifest.exported_by,
            }),
            revision: 1,
            source: WorkspaceAppSource::Dir {
                path: clean_display_path(&saved_dir),
                entry: pkg.manifest.entry,
            },
            backend: pkg.manifest.backend,
            protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
            created_at: now,
            updated_at: now,
        };
        store::write_manifest(&staging_root, &saved_app)?;

        scope::with_app_lifecycle_commit(
            svc,
            &identities,
            caller_tab_id,
            Some(&target.scope),
            || {
                let current_paths = super::super::paths::AppsPaths::from_service(svc);
                if !super::super::paths::paths_equal(current_paths.root(), data_dir) {
                    return Err(WorkspaceAppError::Forbidden("Apps root changed".into()));
                }
                let current_target = scope::resolve_open_target(
                    svc,
                    caller_tab_id,
                    Some(target.scope.clone()),
                    req.workspace_id.as_deref(),
                )?;
                if current_target.scope != target.scope
                    || current_target.workspace_id != target.workspace_id
                    || scope::app_team_ids(svc, None, &target.scope)? != team_ids
                {
                    return Err(WorkspaceAppError::Forbidden("App target changed".into()));
                }
                let current_slug =
                    resolve_import_slug(svc, &pkg.manifest.slug, req.slug.as_deref())?;
                if current_slug != (effective_slug.clone(), slug_disambiguated) {
                    return Err(WorkspaceAppError::Forbidden(
                        "App slug availability changed".into(),
                    ));
                }
                match fs::symlink_metadata(&saved_dir) {
                    Ok(_) => {
                        return Err(WorkspaceAppError::BadRequest(format!(
                    "Cannot import into slug '{effective_slug}': target directory already exists"
                )))
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                    Err(error) => {
                        return Err(WorkspaceAppError::Internal(format!(
                            "inspect import target: {error}"
                        )))
                    }
                }
                fs::rename(&staging_dir, &saved_dir).map_err(|error| {
                    WorkspaceAppError::Internal(format!("commit imported app directory: {error}"))
                })
            },
        )?;
        staging_guard.disarm();

        emit_apps_changed(svc, &target.workspace_id);
        crate::service::workspace_apps::mem_index::refresh(svc);

        let instance = if req.launch {
            Some(self.launch(
                svc,
                caller_tab_id,
                LaunchWorkspaceAppRequest {
                    workspace_id:
                        (!target.workspace_id.is_empty()).then_some(target.workspace_id.clone()),
                    scope: Some(target.scope),
                    slug: effective_slug.clone(),
                    url: None,
                },
                api_port,
            )?)
        } else {
            None
        };

        Ok(DomappImportResponse {
            saved_app,
            dir: clean_display_path(&saved_dir),
            slug: effective_slug,
            requested_slug,
            slug_disambiguated,
            secrets: pkg.manifest.secrets,
            instance,
        })
    }
}
