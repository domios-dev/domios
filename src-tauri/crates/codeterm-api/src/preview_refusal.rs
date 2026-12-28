use axum::{
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use codeterm_service_core::{
    mesh::types::AccessLevel,
    service::local_preview::{
        html_preview::refusal_reason, reference_inventory::INDEXING, OwnFiles, SESSION_CHANGED,
    },
};

use crate::auth::{AuthenticatedOrigin, CallerIdentity};

/// Only the owner's own client or the tab itself; a peer daemon acting by itself is not the owner.
pub(crate) fn own_files(
    tab: &str,
    caller: Option<&CallerIdentity>,
    origin: Option<&AuthenticatedOrigin>,
) -> OwnFiles {
    match caller {
        Some(CallerIdentity::Local) => OwnFiles::Open,
        Some(CallerIdentity::Tab(caller)) if caller.tab_id == tab => OwnFiles::Itself,
        Some(CallerIdentity::Peer { access_level, .. })
            if matches!(access_level, AccessLevel::Full)
                && origin == Some(&AuthenticatedOrigin::Owner) =>
        {
            OwnFiles::Open
        }
        _ => OwnFiles::ReferencedOnly,
    }
}

/// A fixed reason the viewer can act on; it never carries a path or an OS message.
fn code(error: &str) -> &'static str {
    match error {
        INDEXING | SESSION_CHANGED | "Preview transcript changed" => return "preview_indexing",
        "Preview reference inventory capacity exceeded" => return "preview_busy",
        "Preview reference index capacity exceeded" => return "preview_index_full",
        "Preview transcript is unavailable"
        | "Session transcript is unavailable"
        | "Session provider is unavailable" => return "preview_index_failed",
        "Passive media source is empty" => return "preview_empty",
        _ => {}
    }
    match refusal_reason(error) {
        "unreferenced" => "preview_unshared",
        "invalid_path" => "preview_bad_path",
        "private_path" => "preview_private",
        "resolve_failed" if os_error(error, &[2, 3]) => "preview_missing",
        "resolve_failed" => "preview_unreadable",
        "secure_open_failed" if os_error(error, &[2, 3]) => "preview_missing",
        "secure_open_failed"
            if error.contains("Reparse points") || os_error(error, &[20, 40, 62]) =>
        {
            "preview_linked"
        }
        "secure_open_failed" => "preview_unreadable",
        "unsafe_file" => "preview_linked",
        "size_limit" => "preview_too_large",
        _ if error.starts_with("Image dimensions exceed")
            || error.starts_with("Image thumbnail exceeds") =>
        {
            "preview_too_large"
        }
        "binary_document" | "unsupported_kind" | "not_a_file" => "preview_unsupported",
        _ if error.starts_with("A host thumbnail is unavailable")
            || error.starts_with("Image could not be decoded") =>
        {
            "preview_unsupported"
        }
        _ => "preview_failed",
    }
}

fn os_error(error: &str, codes: &[u32]) -> bool {
    codes
        .iter()
        .any(|code| error.ends_with(&format!("(os error {code})")))
}

fn limit(error: &str) -> Option<String> {
    let mut words = error.split_whitespace().peekable();
    while let Some(word) = words.next() {
        if word.bytes().all(|byte| byte.is_ascii_digit()) {
            return words
                .peek()
                .filter(|unit| matches!(**unit, "bytes" | "pixels"))
                .map(|unit| format!("{word} {unit}"));
        }
    }
    None
}

fn body(code: &str, message: String) -> Json<serde_json::Value> {
    Json(serde_json::json!({"error": {"code": code, "message": message}}))
}

/// Callers without the own-files right get one answer, so it never tells whether a file exists.
pub(crate) fn refusal(error: &str, own_files: OwnFiles) -> Response {
    if own_files == OwnFiles::ReferencedOnly {
        return (
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({"error": "Preview unavailable"})),
        )
            .into_response();
    }
    let code = code(error);
    let message = match limit(error).filter(|_| code == "preview_too_large") {
        Some(limit) => format!("Preview exceeds {limit}"),
        None => "Preview unavailable".into(),
    };
    (StatusCode::NOT_FOUND, body(code, message)).into_response()
}

pub(crate) fn unsupported() -> Response {
    (
        StatusCode::UNSUPPORTED_MEDIA_TYPE,
        body("preview_unsupported", "Preview unavailable".into()),
    )
        .into_response()
}

pub(crate) fn busy(retry_after: std::time::Duration) -> Response {
    let milliseconds = retry_after.as_millis().max(1);
    (
        StatusCode::TOO_MANY_REQUESTS,
        body(
            "preview_busy",
            format!("Preview can be retried in {milliseconds} ms"),
        ),
    )
        .into_response()
}

#[cfg(test)]
mod tests;
