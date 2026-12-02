use std::collections::BTreeSet;
use std::path::Path;

use codeterm_team_package::{DiagnosticCode, Limits};
use sha2::{Digest, Sha256};

use super::{
    DomappManifest, DomappPackage, DomappSecretAsk, DOMAPP_APP_PREFIX, DOMAPP_FORMAT_VERSION,
    DOMAPP_MANIFEST_FILE, DOMAPP_MAX_ARCHIVE_BYTES, DOMAPP_SKILL_FILE,
};
use crate::service::team_exchange::scrub::detect_app_secret;
use crate::service::team_template_payload::domios_apps::{
    is_sensitive_env_key, is_valid_atp_secret_name, validate_setup_spec,
};
use crate::service::workspace_apps::store;
use crate::service::workspace_apps::types::{
    AppBackendSpec, WorkspaceAppError, WORKSPACE_APP_PROTOCOL_VERSION,
};
use crate::service::workspace_apps::validation::{
    is_windows_reserved_name, normalize_title, validate_backend_spec, validate_cli_spec,
    validate_entry, validate_open_handles, validate_optional_skill, validate_required_description,
    validate_required_icon, validate_slug, validate_when,
};

const MAX_MANIFEST_BYTES: usize = 256 * 1024;
const MAX_ENTRY_BYTES: usize = 16 * 1024 * 1024;
const MAX_SECRETS: usize = 64;
const MAX_SECRET_PURPOSE_LEN: usize = 240;

pub fn domapp_limits() -> Limits {
    Limits {
        max_entries: store::MAX_SAVE_FILES + 2,
        max_entry_bytes: MAX_ENTRY_BYTES,
        max_total_bytes: store::MAX_SAVE_BYTES as usize + MAX_MANIFEST_BYTES,
        max_path_bytes: 255,
        ..Limits::default()
    }
}

pub fn compute_file_hash(archive_bytes: &[u8]) -> String {
    let mut hash = Sha256::new();
    hash.update(archive_bytes);
    format!("sha256:{:x}", hash.finalize())
}

fn canonical_manifest_for_hash(manifest: &DomappManifest) -> DomappManifest {
    let mut normalized = manifest.clone();
    normalized.content_hash = String::new();
    normalized
}

/// Deterministic SHA-256 over the manifest metadata (excluding `content_hash`), optional
/// `SKILL.md`, and every sorted `app/<path>` file so any package tampering invalidates the hash.
pub fn compute_content_hash(
    manifest: &DomappManifest,
    app_files: &[(String, Vec<u8>)],
    skill_md: Option<&[u8]>,
) -> Result<String, WorkspaceAppError> {
    let manifest_bytes =
        serde_json::to_vec(&canonical_manifest_for_hash(manifest)).map_err(|error| {
            WorkspaceAppError::Internal(format!("serialize domapp manifest: {error}"))
        })?;
    let mut sorted_files: Vec<(&str, &[u8])> = app_files
        .iter()
        .map(|(path, bytes)| (path.as_str(), bytes.as_slice()))
        .collect();
    sorted_files.sort_by(|left, right| left.0.cmp(right.0));

    let mut hash = Sha256::new();
    hash.update(b"domios.domapp/1\0");
    hash.update((manifest_bytes.len() as u64).to_le_bytes());
    hash.update(&manifest_bytes);
    if let Some(skill) = skill_md {
        hash.update([1u8]);
        hash.update((skill.len() as u64).to_le_bytes());
        hash.update(skill);
    } else {
        hash.update([0u8]);
    }
    hash.update((sorted_files.len() as u64).to_le_bytes());
    for (path, bytes) in sorted_files {
        hash.update((path.len() as u64).to_le_bytes());
        hash.update(path.as_bytes());
        hash.update((bytes.len() as u64).to_le_bytes());
        hash.update(bytes);
    }
    Ok(format!("sha256:{:x}", hash.finalize()))
}

fn validate_relative_app_path(rel_path: &str) -> Result<(), WorkspaceAppError> {
    if rel_path.is_empty()
        || rel_path.starts_with('/')
        || rel_path.ends_with('/')
        || rel_path.contains(['\\', ':', '\0'])
        || rel_path.chars().any(char::is_control)
    {
        return Err(WorkspaceAppError::InvalidPackage(format!(
            "Package file path '{rel_path}' must be a safe relative path"
        )));
    }
    for segment in rel_path.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || is_windows_reserved_name(segment)
        {
            return Err(WorkspaceAppError::InvalidPackage(format!(
                "Package file path '{rel_path}' contains a forbidden segment"
            )));
        }
    }
    if rel_path == store::MANIFEST_FILE {
        return Err(WorkspaceAppError::InvalidPackage(
            "Package must not contain host-local app/domios-app.json".into(),
        ));
    }
    Ok(())
}

fn validate_portable_backend(
    backend: &AppBackendSpec,
) -> Result<AppBackendSpec, WorkspaceAppError> {
    let spec = validate_backend_spec(backend)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    if let Some(raw_cwd) = spec.cwd.as_deref() {
        if raw_cwd.starts_with('/')
            || raw_cwd.contains('\\')
            || raw_cwd.contains(':')
            || Path::new(raw_cwd).is_absolute()
        {
            return Err(WorkspaceAppError::InvalidPackage(
                "backend.cwd must be relative to the app directory".into(),
            ));
        }
    }
    for (key, value) in &spec.env {
        if is_sensitive_env_key(key) || detect_app_secret(value).is_some() {
            return Err(WorkspaceAppError::InvalidPackage(format!(
                "refused package containing secret in backend.env.{key}; secrets must travel as names in `secrets` only"
            )));
        }
    }
    Ok(spec)
}

fn validate_secrets(
    secrets: &[DomappSecretAsk],
) -> Result<Vec<DomappSecretAsk>, WorkspaceAppError> {
    if secrets.len() > MAX_SECRETS {
        return Err(WorkspaceAppError::InvalidPackage(format!(
            "Package declares more than {MAX_SECRETS} secret asks"
        )));
    }
    let mut seen = BTreeSet::new();
    let mut out = Vec::with_capacity(secrets.len());
    for ask in secrets {
        let name = ask.name.trim();
        if !is_valid_atp_secret_name(name) {
            return Err(WorkspaceAppError::InvalidPackage(format!(
                "Invalid secret ask name '{name}': must be UPPER_SNAKE_CASE"
            )));
        }
        if !seen.insert(name.to_string()) {
            continue;
        }
        let purpose = match ask.purpose.as_deref() {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    None
                } else if trimmed.chars().count() > MAX_SECRET_PURPOSE_LEN
                    || trimmed.chars().any(char::is_control)
                {
                    return Err(WorkspaceAppError::InvalidPackage(format!(
                        "Secret ask '{name}' purpose must be <= {MAX_SECRET_PURPOSE_LEN} non-control characters"
                    )));
                } else {
                    Some(trimmed.to_string())
                }
            }
            None => None,
        };
        out.push(DomappSecretAsk {
            name: name.to_string(),
            purpose,
            required: ask.required,
        });
    }
    Ok(out)
}

fn scan_payload_secrets(
    app_files: &[(String, Vec<u8>)],
    skill_md: Option<&[u8]>,
) -> Result<(), WorkspaceAppError> {
    let mut findings = Vec::new();
    for (path, bytes) in app_files {
        if let Ok(text) = std::str::from_utf8(bytes) {
            if let Some(kind) = detect_app_secret(text) {
                findings.push(format!("app/{path} ({kind})"));
            }
        }
    }
    if let Some(bytes) = skill_md {
        if let Ok(text) = std::str::from_utf8(bytes) {
            if let Some(kind) = detect_app_secret(text) {
                findings.push(format!("{DOMAPP_SKILL_FILE} ({kind})"));
            }
        }
    }
    if !findings.is_empty() {
        return Err(WorkspaceAppError::InvalidPackage(format!(
            "Refused package containing secret(s): {}",
            findings.join(", ")
        )));
    }
    Ok(())
}

fn validate_and_normalize_manifest(
    manifest: DomappManifest,
) -> Result<DomappManifest, WorkspaceAppError> {
    if manifest.format != DOMAPP_FORMAT_VERSION {
        return Err(WorkspaceAppError::InvalidPackage(format!(
            "Unsupported .domapp format '{}'; this Domios only reads '{DOMAPP_FORMAT_VERSION}'.",
            manifest.format
        )));
    }
    if manifest.protocol_version != WORKSPACE_APP_PROTOCOL_VERSION {
        return Err(WorkspaceAppError::InvalidPackage(format!(
            "Unsupported Workspace App protocol version {}; this Domios supports version {WORKSPACE_APP_PROTOCOL_VERSION}.",
            manifest.protocol_version
        )));
    }
    validate_slug(&manifest.slug)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let title = normalize_title(Some(manifest.title))
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let icon = validate_required_icon(Some(manifest.icon))
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let description = validate_required_description(Some(manifest.description))
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let entry = validate_entry(&manifest.entry)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let open_handles = validate_open_handles(&manifest.open_handles)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let backend = manifest
        .backend
        .as_ref()
        .map(validate_portable_backend)
        .transpose()?;
    let setup = manifest
        .setup
        .as_ref()
        .map(validate_setup_spec)
        .transpose()
        .map_err(WorkspaceAppError::InvalidPackage)?;
    let secrets = validate_secrets(&manifest.secrets)?;
    let when = validate_when(&manifest.when)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let cli = manifest
        .cli
        .as_ref()
        .map(validate_cli_spec)
        .transpose()
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let skill = validate_optional_skill(manifest.skill)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    if let Some(forked) = manifest.forked_from.as_ref() {
        validate_slug(&forked.slug)
            .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    }
    let exported_by = manifest.exported_by.trim();
    if exported_by.is_empty() || exported_by.len() > 64 || exported_by.chars().any(char::is_control)
    {
        return Err(WorkspaceAppError::InvalidPackage(
            "domapp.json `exported_by` must be a non-empty version string".into(),
        ));
    }

    Ok(DomappManifest {
        format: DOMAPP_FORMAT_VERSION.to_string(),
        slug: manifest.slug,
        title,
        icon,
        description,
        protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
        entry,
        open_handles,
        backend,
        setup,
        secrets,
        when,
        cli,
        skill,
        audience: manifest.audience,
        forked_from: manifest.forked_from,
        content_hash: manifest.content_hash,
        exported_by: exported_by.to_string(),
    })
}

/// Packs one validated app into deterministic `.domapp` ZIP bytes using `codeterm-team-package`.
pub fn pack_domapp(
    mut manifest: DomappManifest,
    mut app_files: Vec<(String, Vec<u8>)>,
    skill_md: Option<Vec<u8>>,
) -> Result<(DomappPackage, Vec<u8>), WorkspaceAppError> {
    manifest.format = DOMAPP_FORMAT_VERSION.to_string();
    manifest.protocol_version = WORKSPACE_APP_PROTOCOL_VERSION;
    manifest.content_hash = String::new();
    let mut manifest = validate_and_normalize_manifest(manifest)?;

    if app_files.is_empty() {
        return Err(WorkspaceAppError::InvalidPackage(
            "App contains no exportable files".into(),
        ));
    }
    if app_files.len() > store::MAX_SAVE_FILES {
        return Err(WorkspaceAppError::PayloadTooLarge(format!(
            "App exceeds the {}-file limit",
            store::MAX_SAVE_FILES
        )));
    }
    app_files.sort_by(|left, right| left.0.cmp(&right.0));
    let mut seen_paths = BTreeSet::new();
    let mut total_bytes: u64 = 0;
    for (rel_path, bytes) in &app_files {
        validate_relative_app_path(rel_path)?;
        if !seen_paths.insert(rel_path.as_str()) {
            return Err(WorkspaceAppError::InvalidPackage(format!(
                "Duplicate app file path '{rel_path}'"
            )));
        }
        if bytes.len() > MAX_ENTRY_BYTES {
            return Err(WorkspaceAppError::PayloadTooLarge(format!(
                "App file '{rel_path}' exceeds {} MiB",
                MAX_ENTRY_BYTES / (1024 * 1024)
            )));
        }
        total_bytes = total_bytes.saturating_add(bytes.len() as u64);
    }
    if let Some(skill) = skill_md.as_ref() {
        if skill.len() > MAX_ENTRY_BYTES {
            return Err(WorkspaceAppError::PayloadTooLarge(format!(
                "{DOMAPP_SKILL_FILE} exceeds {} MiB",
                MAX_ENTRY_BYTES / (1024 * 1024)
            )));
        }
        total_bytes = total_bytes.saturating_add(skill.len() as u64);
    }
    if total_bytes > store::MAX_SAVE_BYTES {
        return Err(WorkspaceAppError::PayloadTooLarge(format!(
            "App exceeds the {} MiB size limit",
            store::MAX_SAVE_BYTES / (1024 * 1024)
        )));
    }
    if !app_files.iter().any(|(path, _)| path == &manifest.entry) {
        return Err(WorkspaceAppError::InvalidPackage(format!(
            "App entry file '{}' is missing from the exported files",
            manifest.entry
        )));
    }

    scan_payload_secrets(&app_files, skill_md.as_deref())?;

    manifest.content_hash = compute_content_hash(&manifest, &app_files, skill_md.as_deref())?;
    let manifest_bytes = serde_json::to_vec_pretty(&manifest)
        .map_err(|error| WorkspaceAppError::Internal(format!("serialize domapp.json: {error}")))?;
    if manifest_bytes.len() > MAX_MANIFEST_BYTES {
        return Err(WorkspaceAppError::PayloadTooLarge(
            "domapp.json exceeds the 256 KiB manifest limit".into(),
        ));
    }

    let mut entries = Vec::with_capacity(app_files.len() + 2);
    entries.push((DOMAPP_MANIFEST_FILE.to_string(), manifest_bytes));
    if let Some(skill) = skill_md.as_ref() {
        entries.push((DOMAPP_SKILL_FILE.to_string(), skill.clone()));
    }
    for (rel_path, bytes) in &app_files {
        entries.push((format!("{DOMAPP_APP_PREFIX}{rel_path}"), bytes.clone()));
    }

    let zip_bytes = codeterm_team_package::write_zip_entries(&entries)
        .map_err(|error| WorkspaceAppError::Internal(format!("pack .domapp archive: {error}")))?;
    if zip_bytes.len() > DOMAPP_MAX_ARCHIVE_BYTES {
        return Err(WorkspaceAppError::PayloadTooLarge(format!(
            "Packed .domapp archive exceeds {} MiB",
            DOMAPP_MAX_ARCHIVE_BYTES / (1024 * 1024)
        )));
    }
    let file_hash = compute_file_hash(&zip_bytes);

    Ok((
        DomappPackage {
            manifest,
            files: app_files,
            skill_md,
            file_hash,
            total_bytes,
        },
        zip_bytes,
    ))
}

fn check_raw_format_version(manifest_bytes: &[u8]) -> Result<(), WorkspaceAppError> {
    let raw: serde_json::Value = serde_json::from_slice(manifest_bytes).map_err(|error| {
        WorkspaceAppError::InvalidPackage(format!("Invalid domapp.json: {error}"))
    })?;
    let Some(obj) = raw.as_object() else {
        return Err(WorkspaceAppError::InvalidPackage(
            "Invalid domapp.json: expected a JSON object".into(),
        ));
    };
    match obj.get("format").and_then(serde_json::Value::as_str) {
        Some(DOMAPP_FORMAT_VERSION) => {}
        Some(other) => {
            return Err(WorkspaceAppError::InvalidPackage(format!(
                "Unsupported .domapp format '{other}'; this Domios only reads '{DOMAPP_FORMAT_VERSION}'."
            )));
        }
        None => {
            return Err(WorkspaceAppError::InvalidPackage(format!(
                "Missing .domapp format version; this Domios only reads '{DOMAPP_FORMAT_VERSION}'."
            )));
        }
    }
    if let Some(proto) = obj
        .get("protocol_version")
        .and_then(serde_json::Value::as_u64)
    {
        if proto != u64::from(WORKSPACE_APP_PROTOCOL_VERSION) {
            return Err(WorkspaceAppError::InvalidPackage(format!(
                "Unsupported Workspace App protocol version {proto}; this Domios supports version {WORKSPACE_APP_PROTOCOL_VERSION}."
            )));
        }
    }
    Ok(())
}

/// The single strict `.domapp` reader: validates archive safety, bounds, schema, version,
/// content hash integrity, and absence of leaked secrets before any byte touches disk.
pub fn read_domapp(archive_bytes: &[u8]) -> Result<DomappPackage, WorkspaceAppError> {
    if archive_bytes.is_empty() {
        return Err(WorkspaceAppError::InvalidPackage(
            "The .domapp package is empty".into(),
        ));
    }
    if archive_bytes.len() > DOMAPP_MAX_ARCHIVE_BYTES {
        return Err(WorkspaceAppError::PayloadTooLarge(format!(
            "The .domapp package exceeds the {} MiB limit",
            DOMAPP_MAX_ARCHIVE_BYTES / (1024 * 1024)
        )));
    }

    let entries = codeterm_team_package::read_zip_entries(archive_bytes, &domapp_limits())
        .map_err(|diagnostics| {
            let first = diagnostics.first();
            let message = first
                .map(|d| {
                    if d.file.is_empty() {
                        d.message.clone()
                    } else {
                        format!("{}: {}", d.file, d.message)
                    }
                })
                .unwrap_or_else(|| "Invalid .domapp archive".to_string());
            match first.map(|d| d.code) {
                Some(
                    DiagnosticCode::TooLarge
                    | DiagnosticCode::EntryTooLarge
                    | DiagnosticCode::TooManyEntries,
                ) => WorkspaceAppError::PayloadTooLarge(message),
                _ => WorkspaceAppError::InvalidPackage(message),
            }
        })?;

    let mut manifest_bytes: Option<Vec<u8>> = None;
    let mut skill_md: Option<Vec<u8>> = None;
    let mut app_files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total_bytes: u64 = 0;

    for (name, bytes) in entries {
        if name == DOMAPP_MANIFEST_FILE {
            if bytes.len() > MAX_MANIFEST_BYTES {
                return Err(WorkspaceAppError::PayloadTooLarge(
                    "domapp.json exceeds the 256 KiB limit".into(),
                ));
            }
            manifest_bytes = Some(bytes);
        } else if name == DOMAPP_SKILL_FILE {
            total_bytes = total_bytes.saturating_add(bytes.len() as u64);
            skill_md = Some(bytes);
        } else if let Some(rel) = name.strip_prefix(DOMAPP_APP_PREFIX) {
            validate_relative_app_path(rel)?;
            total_bytes = total_bytes.saturating_add(bytes.len() as u64);
            app_files.push((rel.to_string(), bytes));
        } else {
            return Err(WorkspaceAppError::InvalidPackage(format!(
                "Unexpected entry '{name}' outside domapp.json, SKILL.md, and app/"
            )));
        }
    }

    if app_files.len() > store::MAX_SAVE_FILES {
        return Err(WorkspaceAppError::PayloadTooLarge(format!(
            "Package exceeds the {}-file limit",
            store::MAX_SAVE_FILES
        )));
    }
    if total_bytes > store::MAX_SAVE_BYTES {
        return Err(WorkspaceAppError::PayloadTooLarge(format!(
            "Package exceeds the {} MiB size limit",
            store::MAX_SAVE_BYTES / (1024 * 1024)
        )));
    }

    let manifest_bytes = manifest_bytes.ok_or_else(|| {
        WorkspaceAppError::InvalidPackage("Package is missing required domapp.json".into())
    })?;
    check_raw_format_version(&manifest_bytes)?;
    let parsed_manifest: DomappManifest =
        serde_json::from_slice(&manifest_bytes).map_err(|error| {
            WorkspaceAppError::InvalidPackage(format!("Invalid domapp.json: {error}"))
        })?;
    let declared_hash = parsed_manifest.content_hash.trim().to_string();
    if declared_hash.is_empty() {
        return Err(WorkspaceAppError::InvalidPackage(
            "domapp.json is missing required content_hash".into(),
        ));
    }

    let expected_hash = compute_content_hash(&parsed_manifest, &app_files, skill_md.as_deref())?;
    if declared_hash != expected_hash {
        return Err(WorkspaceAppError::InvalidPackage(
            "Package integrity check failed: content_hash does not match the archive contents."
                .into(),
        ));
    }

    let manifest = validate_and_normalize_manifest(parsed_manifest)?;
    if app_files.is_empty() {
        return Err(WorkspaceAppError::InvalidPackage(
            "Package contains no files under app/".into(),
        ));
    }
    if !app_files.iter().any(|(path, _)| path == &manifest.entry) {
        return Err(WorkspaceAppError::InvalidPackage(format!(
            "Package is missing declared entry file 'app/{}'",
            manifest.entry
        )));
    }

    scan_payload_secrets(&app_files, skill_md.as_deref())?;
    app_files.sort_by(|left, right| left.0.cmp(&right.0));

    Ok(DomappPackage {
        manifest,
        files: app_files,
        skill_md,
        file_hash: compute_file_hash(archive_bytes),
        total_bytes,
    })
}
