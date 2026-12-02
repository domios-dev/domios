use super::{DomplPackage, PluginPackageError, PluginPackageMeta};
use crate::service::package_container::format::{pack_package, read_package};
use crate::service::package_container::PackageKind;

/// Host-local plugin files that must never travel inside a portable `.dompl` archive.
pub const PLUGIN_FORBIDDEN_ROOT_FILES: &[&str] = &[
    ".codeterm-install.json",
    "config.yaml",
    "grants.yaml",
    "state.json",
];

fn validate_plugin_meta(meta: PluginPackageMeta) -> Result<PluginPackageMeta, PluginPackageError> {
    codeterm_plugin::plugin_id::validate(&meta.id).map_err(|error| {
        PluginPackageError::InvalidPackage(format!("Invalid plugin id: {error}"))
    })?;
    let version = meta.version.trim();
    if version.is_empty() || version.len() > 64 || version.chars().any(char::is_control) {
        return Err(PluginPackageError::InvalidPackage(
            "Plugin package version must be a non-empty string".into(),
        ));
    }
    let display_name = meta.display_name.trim();
    if display_name.is_empty()
        || display_name.len() > 160
        || display_name.chars().any(char::is_control)
    {
        return Err(PluginPackageError::InvalidPackage(
            "Plugin package display_name must be 1..=160 non-control characters".into(),
        ));
    }
    let entry = meta.entry.trim();
    if entry.is_empty()
        || entry.starts_with('/')
        || entry.contains(['\\', ':', '\0'])
        || entry.contains("..")
    {
        return Err(PluginPackageError::InvalidPackage(
            "Plugin package entry must be a safe relative path".into(),
        ));
    }
    Ok(PluginPackageMeta {
        id: meta.id,
        version: version.to_string(),
        display_name: display_name.to_string(),
        description: meta.description,
        entry: entry.to_string(),
        min_codeterm: meta.min_codeterm,
        host_api: meta.host_api,
        license: meta.license,
        homepage: meta.homepage,
        capabilities: meta.capabilities,
        bundled_apps: meta.bundled_apps,
    })
}

/// Packs one validated plugin into a deterministic `domios.package/1` `.dompl` ZIP archive.
pub fn pack_dompl(
    meta: PluginPackageMeta,
    exported_by: &str,
    files: Vec<(String, Vec<u8>)>,
    skill_md: Option<Vec<u8>>,
) -> Result<(DomplPackage, Vec<u8>), PluginPackageError> {
    let meta = validate_plugin_meta(meta)?;
    if !files.iter().any(|(path, _)| path == "plugin.json") {
        return Err(PluginPackageError::InvalidPackage(
            "Plugin package is missing required plugin.json".into(),
        ));
    }
    if !files.iter().any(|(path, _)| path == &meta.entry) {
        return Err(PluginPackageError::InvalidPackage(format!(
            "Plugin entry file '{}' is missing from the exported files",
            meta.entry
        )));
    }

    let (packed, zip_bytes) = pack_package(
        PackageKind::Plugin,
        meta,
        exported_by,
        files,
        skill_md,
        PLUGIN_FORBIDDEN_ROOT_FILES,
    )?;

    Ok((
        DomplPackage {
            format: packed.manifest.format,
            meta: packed.manifest.meta,
            content_hash: packed.manifest.content_hash,
            exported_by: packed.manifest.exported_by,
            files: packed.files,
            skill_md: packed.skill_md,
            file_hash: packed.file_hash,
            total_bytes: packed.total_bytes,
        },
        zip_bytes,
    ))
}

/// Reads and validates a `.dompl` archive through the shared `domios.package/1` container reader.
pub fn read_dompl(archive_bytes: &[u8]) -> Result<DomplPackage, PluginPackageError> {
    let packed = read_package::<PluginPackageMeta>(
        archive_bytes,
        PackageKind::Plugin,
        PLUGIN_FORBIDDEN_ROOT_FILES,
    )?;
    let meta = validate_plugin_meta(packed.manifest.meta)?;
    if !packed.files.iter().any(|(path, _)| path == "plugin.json") {
        return Err(PluginPackageError::InvalidPackage(
            "Plugin package is missing required files/plugin.json".into(),
        ));
    }
    if !packed.files.iter().any(|(path, _)| path == &meta.entry) {
        return Err(PluginPackageError::InvalidPackage(format!(
            "Plugin package is missing declared entry file 'files/{}'",
            meta.entry
        )));
    }
    Ok(DomplPackage {
        format: packed.manifest.format,
        meta,
        content_hash: packed.manifest.content_hash,
        exported_by: packed.manifest.exported_by,
        files: packed.files,
        skill_md: packed.skill_md,
        file_hash: packed.file_hash,
        total_bytes: packed.total_bytes,
    })
}
