use std::collections::BTreeSet;
use std::path::Path;

use super::{
    AppPackageMeta, DomappManifest, DomappPackage, DomappSecretAsk, DOMAPP_FORMAT_VERSION,
};
use crate::service::package_container::format::{pack_package, read_package};
use crate::service::package_container::{PackageKind, PackageManifest, PackedPackage};
use crate::service::team_exchange::scrub::detect_app_secret;
use crate::service::team_template_payload::domios_apps::{
    is_sensitive_env_key, is_valid_atp_secret_name, validate_setup_spec,
};
use crate::service::workspace_apps::store;
use crate::service::workspace_apps::types::{
    AppBackendSpec, WorkspaceAppError, WORKSPACE_APP_PROTOCOL_VERSION,
};
use crate::service::workspace_apps::validation::{
    normalize_title, validate_backend_spec, validate_cli_spec, validate_embeds, validate_entry,
    validate_open_handles, validate_opens, validate_optional_skill, validate_required_description,
    validate_required_icon, validate_slug, validate_when,
};

const MAX_SECRETS: usize = 64;
const MAX_SECRET_PURPOSE_LEN: usize = 240;
const APP_FORBIDDEN_ROOT_FILES: &[&str] = &[store::MANIFEST_FILE];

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

fn validate_and_normalize_meta(meta: AppPackageMeta) -> Result<AppPackageMeta, WorkspaceAppError> {
    if meta.protocol_version != WORKSPACE_APP_PROTOCOL_VERSION {
        return Err(WorkspaceAppError::InvalidPackage(format!(
            "Unsupported Workspace App protocol version {}; this Domios supports version {WORKSPACE_APP_PROTOCOL_VERSION}.",
            meta.protocol_version
        )));
    }
    validate_slug(&meta.slug)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let title = normalize_title(Some(meta.title))
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let icon = validate_required_icon(Some(meta.icon))
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let description = validate_required_description(Some(meta.description))
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let entry = validate_entry(&meta.entry)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let open_handles = validate_open_handles(&meta.open_handles)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let opens = validate_opens(&meta.opens)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let embeds = validate_embeds(&meta.embeds)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let backend = meta
        .backend
        .as_ref()
        .map(validate_portable_backend)
        .transpose()?;
    let setup = meta
        .setup
        .as_ref()
        .map(validate_setup_spec)
        .transpose()
        .map_err(WorkspaceAppError::InvalidPackage)?;
    let secrets = validate_secrets(&meta.secrets)?;
    let when = validate_when(&meta.when)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let cli = meta
        .cli
        .as_ref()
        .map(validate_cli_spec)
        .transpose()
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    let skill = validate_optional_skill(meta.skill)
        .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    if let Some(forked) = meta.forked_from.as_ref() {
        validate_slug(&forked.slug)
            .map_err(|error| WorkspaceAppError::InvalidPackage(error.to_string()))?;
    }

    Ok(AppPackageMeta {
        slug: meta.slug,
        title,
        icon,
        description,
        protocol_version: WORKSPACE_APP_PROTOCOL_VERSION,
        entry,
        open_handles,
        opens,
        embeds,
        backend,
        setup,
        secrets,
        when,
        cli,
        skill,
        audience: meta.audience,
        forked_from: meta.forked_from,
    })
}

fn manifest_to_meta(manifest: DomappManifest) -> (AppPackageMeta, String) {
    let exported_by = manifest.exported_by;
    let meta = AppPackageMeta {
        slug: manifest.slug,
        title: manifest.title,
        icon: manifest.icon,
        description: manifest.description,
        protocol_version: manifest.protocol_version,
        entry: manifest.entry,
        open_handles: manifest.open_handles,
        opens: manifest.opens,
        embeds: manifest.embeds,
        backend: manifest.backend,
        setup: manifest.setup,
        secrets: manifest.secrets,
        when: manifest.when,
        cli: manifest.cli,
        skill: manifest.skill,
        audience: manifest.audience,
        forked_from: manifest.forked_from,
    };
    (meta, exported_by)
}

fn package_to_domapp(pkg: PackedPackage<AppPackageMeta>) -> DomappPackage {
    let PackageManifest {
        format,
        content_hash,
        exported_by,
        meta,
        ..
    } = pkg.manifest;
    DomappPackage {
        manifest: DomappManifest {
            format,
            slug: meta.slug,
            title: meta.title,
            icon: meta.icon,
            description: meta.description,
            protocol_version: meta.protocol_version,
            entry: meta.entry,
            open_handles: meta.open_handles,
            opens: meta.opens,
            embeds: meta.embeds,
            backend: meta.backend,
            setup: meta.setup,
            secrets: meta.secrets,
            when: meta.when,
            cli: meta.cli,
            skill: meta.skill,
            audience: meta.audience,
            forked_from: meta.forked_from,
            content_hash,
            exported_by,
        },
        files: pkg.files,
        skill_md: pkg.skill_md,
        file_hash: pkg.file_hash,
        total_bytes: pkg.total_bytes,
    }
}

/// Packs one validated app into a deterministic `domios.package/1` `.domapp` ZIP archive.
pub fn pack_domapp(
    mut manifest: DomappManifest,
    app_files: Vec<(String, Vec<u8>)>,
    skill_md: Option<Vec<u8>>,
) -> Result<(DomappPackage, Vec<u8>), WorkspaceAppError> {
    manifest.format = DOMAPP_FORMAT_VERSION.to_string();
    manifest.protocol_version = WORKSPACE_APP_PROTOCOL_VERSION;
    let (raw_meta, exported_by) = manifest_to_meta(manifest);
    let meta = validate_and_normalize_meta(raw_meta)?;

    if !app_files.iter().any(|(path, _)| path == &meta.entry) {
        return Err(WorkspaceAppError::InvalidPackage(format!(
            "App entry file '{}' is missing from the exported files",
            meta.entry
        )));
    }

    let (packed, zip_bytes) = pack_package(
        PackageKind::App,
        meta,
        &exported_by,
        app_files,
        skill_md,
        APP_FORBIDDEN_ROOT_FILES,
    )?;

    Ok((package_to_domapp(packed), zip_bytes))
}

/// Reads and validates a `.domapp` archive through the shared `domios.package/1` reader.
pub fn read_domapp(archive_bytes: &[u8]) -> Result<DomappPackage, WorkspaceAppError> {
    let mut packed =
        read_package::<AppPackageMeta>(archive_bytes, PackageKind::App, APP_FORBIDDEN_ROOT_FILES)?;
    packed.manifest.meta = validate_and_normalize_meta(packed.manifest.meta)?;
    if !packed
        .files
        .iter()
        .any(|(path, _)| path == &packed.manifest.meta.entry)
    {
        return Err(WorkspaceAppError::InvalidPackage(format!(
            "Package is missing declared entry file 'files/{}'",
            packed.manifest.meta.entry
        )));
    }
    Ok(package_to_domapp(packed))
}
