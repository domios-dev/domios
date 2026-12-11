use std::path::Path;

use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use super::clean_display_path;
use crate::service::workspace_apps::types::{
    AppBackendSpec, AppCliSpec, AppEmbedSpec, AppForkProvenance, AppImportProvenance, AppScope,
    CoreAppAudience, SavedWorkspaceApp, WorkspaceAppError, WorkspaceAppSource,
};

const REQUIRED_MANIFEST_FIELDS: &[&str] = &[
    "id",
    "slug",
    "title",
    "source",
    "protocol_version",
    "created_at",
    "updated_at",
];

pub(super) fn parse_manifest(
    path: &Path,
    raw: &str,
) -> Result<SavedWorkspaceApp, WorkspaceAppError> {
    let manifest = serde_json::from_str::<SavedWorkspaceApp>(raw)
        .map_err(|err| diagnose_manifest_error(path, raw, &err))?;
    if manifest.id.trim().is_empty() {
        return Err(invalid_manifest_field(
            path,
            "id",
            "field 'id' must not be empty",
        ));
    }
    Ok(manifest)
}

pub(super) fn invalid_manifest_field(path: &Path, field: &str, detail: &str) -> WorkspaceAppError {
    let display_path = clean_display_path(path);
    WorkspaceAppError::InvalidManifest {
        path: display_path.clone(),
        field: Some(field.to_string()),
        message: format!("Invalid app manifest '{display_path}': {detail}"),
    }
}

fn extract_missing_field(detail: &str) -> Option<&str> {
    let rest = detail.strip_prefix("missing field `")?;
    let end = rest.find('`')?;
    let name = &rest[..end];
    (!name.is_empty()).then_some(name)
}

fn check_field<T: DeserializeOwned>(
    obj: &Map<String, Value>,
    name: &str,
) -> Option<(String, String)> {
    let val = obj.get(name)?;
    match serde_json::from_value::<T>(val.clone()) {
        Ok(_) => None,
        Err(err) => {
            let detail = err.to_string();
            let field = match extract_missing_field(&detail) {
                Some(nested) => format!("{name}.{nested}"),
                None => name.to_string(),
            };
            Some((field, detail))
        }
    }
}

fn find_invalid_field(obj: &Map<String, Value>) -> Option<(String, String)> {
    check_field::<String>(obj, "id")
        .or_else(|| check_field::<String>(obj, "slug"))
        .or_else(|| check_field::<String>(obj, "workspace_id"))
        .or_else(|| check_field::<AppScope>(obj, "scope"))
        .or_else(|| check_field::<Vec<AppScope>>(obj, "installed_scopes"))
        .or_else(|| check_field::<Option<String>>(obj, "bundled_by_team"))
        .or_else(|| check_field::<Option<String>>(obj, "bundled_by_plugin"))
        .or_else(|| check_field::<Option<String>>(obj, "bundled_by_plugin_name"))
        .or_else(|| check_field::<Option<String>>(obj, "channel_version"))
        .or_else(|| check_field::<bool>(obj, "core"))
        .or_else(|| check_field::<Option<CoreAppAudience>>(obj, "audience"))
        .or_else(|| check_field::<String>(obj, "title"))
        .or_else(|| check_field::<Option<String>>(obj, "description"))
        .or_else(|| check_field::<Option<String>>(obj, "icon"))
        .or_else(|| check_field::<Vec<String>>(obj, "open_handles"))
        .or_else(|| check_field::<Vec<String>>(obj, "opens"))
        .or_else(|| check_field::<Vec<AppEmbedSpec>>(obj, "embeds"))
        .or_else(|| check_field::<Vec<String>>(obj, "when"))
        .or_else(|| check_field::<Option<AppCliSpec>>(obj, "cli"))
        .or_else(|| check_field::<Option<String>>(obj, "skill"))
        .or_else(|| check_field::<Option<AppForkProvenance>>(obj, "forked_from"))
        .or_else(|| check_field::<Option<AppImportProvenance>>(obj, "imported_from"))
        .or_else(|| check_field::<u64>(obj, "revision"))
        .or_else(|| check_field::<WorkspaceAppSource>(obj, "source"))
        .or_else(|| check_field::<Option<AppBackendSpec>>(obj, "backend"))
        .or_else(|| check_field::<u32>(obj, "protocol_version"))
        .or_else(|| check_field::<u64>(obj, "created_at"))
        .or_else(|| check_field::<u64>(obj, "updated_at"))
}

fn diagnose_manifest_error(
    path: &Path,
    raw: &str,
    parse_err: &serde_json::Error,
) -> WorkspaceAppError {
    let display_path = clean_display_path(path);
    let value = match serde_json::from_str::<Value>(raw) {
        Ok(value) => value,
        Err(json_err) => {
            return WorkspaceAppError::InvalidManifest {
                path: display_path.clone(),
                field: None,
                message: format!(
                    "Invalid app manifest '{display_path}': malformed JSON ({json_err})"
                ),
            };
        }
    };
    let Some(obj) = value.as_object() else {
        return WorkspaceAppError::InvalidManifest {
            path: display_path.clone(),
            field: None,
            message: format!(
                "Invalid app manifest '{display_path}': root JSON value must be an object"
            ),
        };
    };

    if let Some((field, detail)) = find_invalid_field(obj) {
        return WorkspaceAppError::InvalidManifest {
            path: display_path.clone(),
            field: Some(field.clone()),
            message: format!(
                "Invalid app manifest '{display_path}': invalid field '{field}' ({detail})"
            ),
        };
    }

    for required in REQUIRED_MANIFEST_FIELDS {
        if !obj.contains_key(*required) {
            return WorkspaceAppError::InvalidManifest {
                path: display_path.clone(),
                field: Some((*required).to_string()),
                message: format!(
                    "Invalid app manifest '{display_path}': missing required field '{required}'"
                ),
            };
        }
    }

    let detail = parse_err.to_string();
    let field = extract_missing_field(&detail).map(str::to_owned);
    let message = match field.as_deref() {
        Some(name) => {
            format!("Invalid app manifest '{display_path}': missing required field '{name}'")
        }
        None => format!("Invalid app manifest '{display_path}': {detail}"),
    };
    WorkspaceAppError::InvalidManifest {
        path: display_path,
        field,
        message,
    }
}
