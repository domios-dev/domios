use std::collections::BTreeSet;

use codeterm_team_package::{DiagnosticCode, Limits};
use serde::de::DeserializeOwned;
use serde::Serialize;
use sha2::{Digest, Sha256};

use super::{
    PackageError, PackageKind, PackageManifest, PackedPackage, PACKAGE_FILES_PREFIX,
    PACKAGE_FORMAT_VERSION, PACKAGE_MANIFEST_FILE, PACKAGE_MAX_ARCHIVE_BYTES,
    PACKAGE_MAX_ENTRY_BYTES, PACKAGE_MAX_FILES, PACKAGE_MAX_MANIFEST_BYTES,
    PACKAGE_MAX_UNPACKED_BYTES, PACKAGE_SKILL_FILE,
};
use crate::service::team_exchange::scrub::detect_app_secret;
use crate::service::workspace_apps::validation::is_windows_reserved_name;

pub fn package_limits() -> Limits {
    Limits {
        max_entries: PACKAGE_MAX_FILES + 2,
        max_entry_bytes: PACKAGE_MAX_ENTRY_BYTES,
        max_total_bytes: PACKAGE_MAX_UNPACKED_BYTES as usize + PACKAGE_MAX_MANIFEST_BYTES,
        max_path_bytes: 255,
        ..Limits::default()
    }
}

pub fn compute_file_hash(archive_bytes: &[u8]) -> String {
    let mut hash = Sha256::new();
    hash.update(archive_bytes);
    format!("sha256:{:x}", hash.finalize())
}

pub fn validate_exported_by(raw: &str) -> Result<String, PackageError> {
    let exported_by = raw.trim();
    if exported_by.is_empty() || exported_by.len() > 64 || exported_by.chars().any(char::is_control)
    {
        return Err(PackageError::InvalidPackage(
            "manifest.json `exported_by` must be a non-empty version string".into(),
        ));
    }
    Ok(exported_by.to_string())
}

pub fn validate_relative_payload_path(
    rel_path: &str,
    forbidden_root_files: &[&str],
) -> Result<(), PackageError> {
    if rel_path.is_empty()
        || rel_path.starts_with('/')
        || rel_path.ends_with('/')
        || rel_path.contains(['\\', ':', '\0'])
        || rel_path.chars().any(char::is_control)
    {
        return Err(PackageError::InvalidPackage(format!(
            "Package file path '{rel_path}' must be a safe relative path"
        )));
    }
    for segment in rel_path.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || is_windows_reserved_name(segment)
        {
            return Err(PackageError::InvalidPackage(format!(
                "Package file path '{rel_path}' contains a forbidden segment"
            )));
        }
    }
    if forbidden_root_files.contains(&rel_path) {
        return Err(PackageError::InvalidPackage(format!(
            "Package must not contain host-local file '{PACKAGE_FILES_PREFIX}{rel_path}'"
        )));
    }
    Ok(())
}

/// Deterministic SHA-256 over the manifest envelope (with `content_hash` cleared), optional
/// `SKILL.md`, and every sorted `files/<path>` payload file so any 1-byte tamper is detected.
pub fn compute_content_hash<M: Serialize>(
    manifest: &PackageManifest<M>,
    files: &[(String, Vec<u8>)],
    skill_md: Option<&[u8]>,
) -> Result<String, PackageError> {
    let canonical = PackageManifest {
        format: manifest.format.clone(),
        kind: manifest.kind,
        content_hash: String::new(),
        exported_by: manifest.exported_by.clone(),
        meta: &manifest.meta,
    };
    let manifest_bytes = serde_json::to_vec(&canonical)
        .map_err(|error| PackageError::Internal(format!("serialize package manifest: {error}")))?;
    let mut sorted_files: Vec<(&str, &[u8])> = files
        .iter()
        .map(|(path, bytes)| (path.as_str(), bytes.as_slice()))
        .collect();
    sorted_files.sort_by(|left, right| left.0.cmp(right.0));

    let mut hash = Sha256::new();
    hash.update(b"domios.package/1\0");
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

pub fn scan_payload_secrets(
    files: &[(String, Vec<u8>)],
    skill_md: Option<&[u8]>,
) -> Result<(), PackageError> {
    let mut findings = Vec::new();
    for (path, bytes) in files {
        if let Ok(text) = std::str::from_utf8(bytes) {
            if let Some(kind) = detect_app_secret(text) {
                findings.push(format!("{PACKAGE_FILES_PREFIX}{path} ({kind})"));
            }
        }
    }
    if let Some(bytes) = skill_md {
        if let Ok(text) = std::str::from_utf8(bytes) {
            if let Some(kind) = detect_app_secret(text) {
                findings.push(format!("{PACKAGE_SKILL_FILE} ({kind})"));
            }
        }
    }
    if !findings.is_empty() {
        return Err(PackageError::InvalidPackage(format!(
            "Refused package containing secret(s): {}",
            findings.join(", ")
        )));
    }
    Ok(())
}

/// Packs one validated payload into deterministic `domios.package/1` ZIP bytes.
pub fn pack_package<M: Serialize>(
    kind: PackageKind,
    meta: M,
    exported_by: &str,
    mut files: Vec<(String, Vec<u8>)>,
    skill_md: Option<Vec<u8>>,
    forbidden_root_files: &[&str],
) -> Result<(PackedPackage<M>, Vec<u8>), PackageError> {
    let exported_by = validate_exported_by(exported_by)?;

    if files.is_empty() {
        return Err(PackageError::InvalidPackage(format!(
            "{} contains no exportable files",
            kind.label()
        )));
    }
    if files.len() > PACKAGE_MAX_FILES {
        return Err(PackageError::PayloadTooLarge(format!(
            "Package exceeds the {PACKAGE_MAX_FILES}-file limit"
        )));
    }
    files.sort_by(|left, right| left.0.cmp(&right.0));
    let mut seen_paths = BTreeSet::new();
    let mut total_bytes: u64 = 0;
    for (rel_path, bytes) in &files {
        validate_relative_payload_path(rel_path, forbidden_root_files)?;
        if !seen_paths.insert(rel_path.as_str()) {
            return Err(PackageError::InvalidPackage(format!(
                "Duplicate package file path '{rel_path}'"
            )));
        }
        if bytes.len() > PACKAGE_MAX_ENTRY_BYTES {
            return Err(PackageError::PayloadTooLarge(format!(
                "Package file '{rel_path}' exceeds {} MiB",
                PACKAGE_MAX_ENTRY_BYTES / (1024 * 1024)
            )));
        }
        total_bytes = total_bytes.saturating_add(bytes.len() as u64);
    }
    if let Some(skill) = skill_md.as_ref() {
        if skill.len() > PACKAGE_MAX_ENTRY_BYTES {
            return Err(PackageError::PayloadTooLarge(format!(
                "{PACKAGE_SKILL_FILE} exceeds {} MiB",
                PACKAGE_MAX_ENTRY_BYTES / (1024 * 1024)
            )));
        }
        total_bytes = total_bytes.saturating_add(skill.len() as u64);
    }
    if total_bytes > PACKAGE_MAX_UNPACKED_BYTES {
        return Err(PackageError::PayloadTooLarge(format!(
            "Package exceeds the {} MiB size limit",
            PACKAGE_MAX_UNPACKED_BYTES / (1024 * 1024)
        )));
    }

    scan_payload_secrets(&files, skill_md.as_deref())?;

    let mut manifest = PackageManifest {
        format: PACKAGE_FORMAT_VERSION.to_string(),
        kind,
        content_hash: String::new(),
        exported_by,
        meta,
    };
    manifest.content_hash = compute_content_hash(&manifest, &files, skill_md.as_deref())?;

    let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|error| {
        PackageError::Internal(format!("serialize {PACKAGE_MANIFEST_FILE}: {error}"))
    })?;
    if manifest_bytes.len() > PACKAGE_MAX_MANIFEST_BYTES {
        return Err(PackageError::PayloadTooLarge(format!(
            "{PACKAGE_MANIFEST_FILE} exceeds the 256 KiB manifest limit"
        )));
    }

    let mut entries = Vec::with_capacity(files.len() + 2);
    entries.push((PACKAGE_MANIFEST_FILE.to_string(), manifest_bytes));
    if let Some(skill) = skill_md.as_ref() {
        entries.push((PACKAGE_SKILL_FILE.to_string(), skill.clone()));
    }
    for (rel_path, bytes) in &files {
        entries.push((format!("{PACKAGE_FILES_PREFIX}{rel_path}"), bytes.clone()));
    }

    let zip_bytes = codeterm_team_package::write_zip_entries(&entries).map_err(|error| {
        PackageError::Internal(format!("pack {} archive: {error}", kind.extension()))
    })?;
    if zip_bytes.len() > PACKAGE_MAX_ARCHIVE_BYTES {
        return Err(PackageError::PayloadTooLarge(format!(
            "Packed {} archive exceeds {} MiB",
            kind.extension(),
            PACKAGE_MAX_ARCHIVE_BYTES / (1024 * 1024)
        )));
    }
    let file_hash = compute_file_hash(&zip_bytes);

    Ok((
        PackedPackage {
            manifest,
            files,
            skill_md,
            file_hash,
            total_bytes,
        },
        zip_bytes,
    ))
}

fn check_raw_header(
    manifest_bytes: &[u8],
    expected_kind: PackageKind,
) -> Result<serde_json::Map<String, serde_json::Value>, PackageError> {
    let raw: serde_json::Value = serde_json::from_slice(manifest_bytes).map_err(|error| {
        PackageError::InvalidPackage(format!("Invalid {PACKAGE_MANIFEST_FILE}: {error}"))
    })?;
    let Some(obj) = raw.as_object().cloned() else {
        return Err(PackageError::InvalidPackage(format!(
            "Invalid {PACKAGE_MANIFEST_FILE}: expected a JSON object"
        )));
    };
    match obj.get("format").and_then(serde_json::Value::as_str) {
        Some(PACKAGE_FORMAT_VERSION) => {}
        Some(other) => {
            return Err(PackageError::InvalidPackage(format!(
                "Unsupported package format '{other}'; this Domios only reads '{PACKAGE_FORMAT_VERSION}'."
            )));
        }
        None => {
            return Err(PackageError::InvalidPackage(format!(
                "Missing package format version; this Domios only reads '{PACKAGE_FORMAT_VERSION}'."
            )));
        }
    }
    match obj.get("kind").and_then(serde_json::Value::as_str) {
        Some(raw_kind) if raw_kind == expected_kind.label() => {}
        Some(other) => {
            return Err(PackageError::InvalidPackage(format!(
                "Expected a {} ({}) package, but this archive has kind '{other}'.",
                expected_kind.label(),
                expected_kind.extension()
            )));
        }
        None => {
            return Err(PackageError::InvalidPackage(format!(
                "Missing package kind in {PACKAGE_MANIFEST_FILE}; expected '{}'.",
                expected_kind.label()
            )));
        }
    }
    Ok(obj)
}

/// The single strict `domios.package/1` reader shared by `.domapp` and `.dompl`: enforces
/// archive safety, bounds, schema, kind, format version, SHA-256 `content_hash`, and secret scan.
pub fn read_package<M>(
    archive_bytes: &[u8],
    expected_kind: PackageKind,
    forbidden_root_files: &[&str],
) -> Result<PackedPackage<M>, PackageError>
where
    M: Serialize + DeserializeOwned,
{
    if archive_bytes.is_empty() {
        return Err(PackageError::InvalidPackage(format!(
            "The {} package is empty",
            expected_kind.extension()
        )));
    }
    if archive_bytes.len() > PACKAGE_MAX_ARCHIVE_BYTES {
        return Err(PackageError::PayloadTooLarge(format!(
            "The {} package exceeds the {} MiB limit",
            expected_kind.extension(),
            PACKAGE_MAX_ARCHIVE_BYTES / (1024 * 1024)
        )));
    }

    let entries = codeterm_team_package::read_zip_entries(archive_bytes, &package_limits())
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
                .unwrap_or_else(|| format!("Invalid {} archive", expected_kind.extension()));
            match first.map(|d| d.code) {
                Some(
                    DiagnosticCode::TooLarge
                    | DiagnosticCode::EntryTooLarge
                    | DiagnosticCode::TooManyEntries,
                ) => PackageError::PayloadTooLarge(message),
                _ => PackageError::InvalidPackage(message),
            }
        })?;

    let mut manifest_bytes: Option<Vec<u8>> = None;
    let mut skill_md: Option<Vec<u8>> = None;
    let mut files: Vec<(String, Vec<u8>)> = Vec::new();
    let mut total_bytes: u64 = 0;

    for (name, bytes) in entries {
        if name == PACKAGE_MANIFEST_FILE {
            if bytes.len() > PACKAGE_MAX_MANIFEST_BYTES {
                return Err(PackageError::PayloadTooLarge(format!(
                    "{PACKAGE_MANIFEST_FILE} exceeds the 256 KiB limit"
                )));
            }
            manifest_bytes = Some(bytes);
        } else if name == PACKAGE_SKILL_FILE {
            total_bytes = total_bytes.saturating_add(bytes.len() as u64);
            skill_md = Some(bytes);
        } else if let Some(rel) = name.strip_prefix(PACKAGE_FILES_PREFIX) {
            validate_relative_payload_path(rel, forbidden_root_files)?;
            total_bytes = total_bytes.saturating_add(bytes.len() as u64);
            files.push((rel.to_string(), bytes));
        } else {
            return Err(PackageError::InvalidPackage(format!(
                "Unexpected entry '{name}' outside {PACKAGE_MANIFEST_FILE}, {PACKAGE_SKILL_FILE}, and {PACKAGE_FILES_PREFIX}"
            )));
        }
    }

    if files.len() > PACKAGE_MAX_FILES {
        return Err(PackageError::PayloadTooLarge(format!(
            "Package exceeds the {PACKAGE_MAX_FILES}-file limit"
        )));
    }
    if total_bytes > PACKAGE_MAX_UNPACKED_BYTES {
        return Err(PackageError::PayloadTooLarge(format!(
            "Package exceeds the {} MiB size limit",
            PACKAGE_MAX_UNPACKED_BYTES / (1024 * 1024)
        )));
    }

    let manifest_bytes = manifest_bytes.ok_or_else(|| {
        PackageError::InvalidPackage(format!(
            "Package is missing required {PACKAGE_MANIFEST_FILE}"
        ))
    })?;
    check_raw_header(&manifest_bytes, expected_kind)?;
    let mut parsed_manifest: PackageManifest<M> =
        serde_json::from_slice(&manifest_bytes).map_err(|error| {
            PackageError::InvalidPackage(format!("Invalid {PACKAGE_MANIFEST_FILE}: {error}"))
        })?;
    let declared_hash = parsed_manifest.content_hash.trim().to_string();
    if declared_hash.is_empty() {
        return Err(PackageError::InvalidPackage(format!(
            "{PACKAGE_MANIFEST_FILE} is missing required content_hash"
        )));
    }

    let expected_hash = compute_content_hash(&parsed_manifest, &files, skill_md.as_deref())?;
    if declared_hash != expected_hash {
        return Err(PackageError::InvalidPackage(
            "Package integrity check failed: content_hash does not match the archive contents."
                .into(),
        ));
    }
    parsed_manifest.exported_by = validate_exported_by(&parsed_manifest.exported_by)?;
    if files.is_empty() {
        return Err(PackageError::InvalidPackage(format!(
            "Package contains no files under {PACKAGE_FILES_PREFIX}"
        )));
    }

    scan_payload_secrets(&files, skill_md.as_deref())?;
    files.sort_by(|left, right| left.0.cmp(&right.0));

    Ok(PackedPackage {
        manifest: parsed_manifest,
        files,
        skill_md,
        file_hash: compute_file_hash(archive_bytes),
        total_bytes,
    })
}
