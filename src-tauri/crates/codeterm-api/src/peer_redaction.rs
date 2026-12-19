//! Local desk state a mesh peer never receives, whichever route answers it.

use axum::body::Body;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use serde_json::Value;

const LOCAL_SURFACE_FIELDS: &[&str] = &["resume_url", "resume_profile"];
const MARKER: &[u8] = b"resume_";

/// Strips surface resume points from any surface backing in `value`; true when one was removed.
pub(crate) fn redact_for_peer(value: &mut Value) -> bool {
    match value {
        Value::Object(map) => {
            let mut changed = false;
            if map.contains_key("plugin_id") && map.contains_key("surface_id") {
                for field in LOCAL_SURFACE_FIELDS {
                    changed |= map.remove(*field).is_some();
                }
            }
            for child in map.values_mut() {
                changed |= redact_for_peer(child);
            }
            changed
        }
        Value::Array(items) => items
            .iter_mut()
            .fold(false, |changed, item| redact_for_peer(item) | changed),
        _ => false,
    }
}

/// What names the owner's account, or lets someone compare two of them.
const ACCOUNT_FIELDS: &[&str] = &[
    "accountLabel",
    "account_label",
    "organization",
    "credentialFingerprint",
    "billingSubject",
    "declinableKey",
];
const ACCOUNT_MARKERS: &[&[u8]] = &[
    b"\"authAuthority\"",
    b"\"accountInUse\"",
    b"\"accountLabel\"",
    b"\"account_label\"",
];

/// Hides whose account a tab runs on from a peer without full access; true when something was hidden.
pub(crate) fn redact_account(value: &mut Value) -> bool {
    match value {
        Value::Object(map) => {
            let mut changed = false;
            let names_account = map.contains_key("cliAuth") || map.contains_key("billingMode");
            for field in ACCOUNT_FIELDS {
                if *field == "organization" && !names_account {
                    continue;
                }
                if let Some(value) = map.get_mut(*field).filter(|value| !value.is_null()) {
                    *value = Value::Null;
                    changed = true;
                }
            }
            if let Some(change) = map
                .get_mut("accountInUse")
                .and_then(|account| account.get_mut("change"))
                .and_then(Value::as_object_mut)
            {
                change.insert("from".into(), "another account".into());
                change.insert("to".into(), "the account signed in now".into());
                change.remove("id");
                changed = true;
            }
            for child in map.values_mut() {
                changed |= redact_account(child);
            }
            changed
        }
        Value::Array(items) => items
            .iter_mut()
            .fold(false, |changed, item| redact_account(item) | changed),
        _ => false,
    }
}

fn is_json(response: &Response) -> bool {
    response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.starts_with("application/json"))
}

/// A JSON answer to a peer request, re-encoded only when it carried a resume point.
pub(crate) async fn redact_peer_response(response: Response, full_access: bool) -> Response {
    if !is_json(&response) {
        return response;
    }
    let (mut parts, body) = response.into_parts();
    let Ok(bytes) = axum::body::to_bytes(body, usize::MAX).await else {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    let scanned = bytes.clone();
    match tokio::task::spawn_blocking(move || redacted_json(&scanned, full_access)).await {
        Ok(Some(body)) => {
            parts.headers.remove(header::CONTENT_LENGTH);
            Response::from_parts(parts, Body::from(body))
        }
        Ok(None) => Response::from_parts(parts, Body::from(bytes)),
        Err(_) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}

/// Large listings make the scan and re-encode CPU work, so it runs on the blocking pool.
fn redacted_json(bytes: &[u8], full_access: bool) -> Option<Vec<u8>> {
    let holds = |marker: &[u8]| bytes.windows(marker.len()).any(|window| window == marker);
    let account = !full_access && ACCOUNT_MARKERS.iter().any(|marker| holds(marker));
    if !account && !holds(MARKER) {
        return None;
    }
    let mut value = serde_json::from_slice::<Value>(bytes).ok()?;
    let hidden = account && redact_account(&mut value);
    (redact_for_peer(&mut value) | hidden).then(|| serde_json::to_vec(&value).unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn peer_redaction_strips_resume_points_from_tab_and_leaf_backings() {
        let mut value = json!({
            "tabs": [{
                "id": "t1",
                "backing": {
                    "kind": "surface",
                    "plugin_id": "browser",
                    "surface_id": "browser",
                    "instance_id": "i",
                    "resume_url": "https://mail.example.com/",
                    "resume_profile": "work"
                }
            }],
            "split_tree": { "surface": {
                "plugin_id": "browser",
                "surface_id": "browser",
                "instance_id": "i",
                "resume_url": "https://mail.example.com/"
            }}
        });
        assert!(redact_for_peer(&mut value));
        let text = value.to_string();
        assert!(!text.contains("resume_"), "{text}");
        assert_eq!(value["tabs"][0]["backing"]["instance_id"], "i");
        assert!(!redact_for_peer(&mut value));
    }

    #[test]
    fn peer_redaction_leaves_unrelated_resume_keys_alone() {
        let mut value = json!({ "resume_url": "kept", "items": [1, "two"] });
        assert!(!redact_for_peer(&mut value));
        assert_eq!(value["resume_url"], "kept");
    }

    #[tokio::test]
    async fn only_a_full_access_peer_sees_whose_account_a_tab_runs_on() {
        let body = json!({"tabs": [{"agent_runtime_state": {
            "authAuthority": {
                "accountLabel": "owner@example.test", "organization": "Opaque Org",
                "credentialFingerprint": "f1", "billingSubject": "f2", "declinableKey": "f3",
                "billingMode": "api", "cliAuth": "authenticated",
            },
            "accountInUse": {"change": {"from": "owner@example.test", "to": "next@example.test", "id": "f4"}},
        }}], "organization": "unrelated"});
        for (full_access, shown) in [(true, true), (false, false)] {
            let response = axum::Json(body.clone()).into_response();
            let redacted = redact_peer_response(response, full_access).await;
            let bytes = axum::body::to_bytes(redacted.into_body(), usize::MAX)
                .await
                .unwrap();
            let text = String::from_utf8_lossy(&bytes).into_owned();
            for private in ["@example.test", "Opaque Org", "f1", "f2", "f3", "f4"] {
                assert_eq!(text.contains(private), shown, "{private} {full_access}");
            }
            assert!(text.contains("unrelated") && text.contains("\"billingMode\":\"api\""));
        }
    }

    #[tokio::test]
    async fn peer_redaction_rewrites_only_json_bodies_that_carry_a_resume_point() {
        let leaky = json!({ "backing": {
            "plugin_id": "browser",
            "surface_id": "browser",
            "resume_url": "https://a.dev/"
        }});
        let response = axum::Json(leaky).into_response();
        let redacted = redact_peer_response(response, true).await;
        let bytes = axum::body::to_bytes(redacted.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("resume_url"));

        let plain = (
            [(header::CONTENT_TYPE, "text/plain")],
            "resume_url: https://a.dev/",
        )
            .into_response();
        let untouched = redact_peer_response(plain, true).await;
        let bytes = axum::body::to_bytes(untouched.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&bytes[..], b"resume_url: https://a.dev/");
    }
}
