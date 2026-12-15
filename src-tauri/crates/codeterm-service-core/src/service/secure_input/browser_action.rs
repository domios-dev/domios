use serde::{Deserialize, Serialize};
use zeroize::Zeroize;

use super::SecureInputRequestView;

const MAX_OFFICIAL_URL_LEN: usize = 4096;

/// Owner-only browser sign-in action metadata. Never returned to agent tabs.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecureInputLoginMethodOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub paid_billing: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SecureInputBrowserAction {
    pub url: String,
    pub destination_host: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub billing_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cli_auth_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sdk_auth_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entitlement_state: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recovery_action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callback_supported: Option<bool>,
}

/// Validates that `raw_url` is a verified official HTTPS provider login destination
/// matching the provider's declared `cliLogin.urlPattern` with zero smuggling or userinfo.
pub fn validate_official_provider_login_url(
    raw_url: &str,
    url_pattern: &str,
) -> Result<(String, String), String> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_OFFICIAL_URL_LEN {
        return Err("Sign-in URL must be non-empty and within 4096 bytes".into());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("Sign-in URL must not contain whitespace or control characters".into());
    }
    let parsed = url::Url::parse(trimmed).map_err(|_| "Sign-in URL is malformed".to_owned())?;
    if parsed.scheme() != "https" {
        return Err("Sign-in URL must use HTTPS".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Sign-in URL must not include embedded credentials".into());
    }
    let host = parsed
        .host_str()
        .filter(|h| !h.is_empty())
        .ok_or("Sign-in URL must include a valid host")?
        .to_owned();
    let regex = regex::Regex::new(url_pattern)
        .map_err(|_| "Provider sign-in URL pattern is invalid".to_owned())?;
    let probe = format!("{trimmed}\n");
    let matched = regex
        .captures(&probe)
        .and_then(|caps| caps.get(1))
        .map(|m| m.as_str());
    if matched != Some(trimmed) {
        return Err("Sign-in URL does not match the provider's official HTTPS destination".into());
    }
    Ok((trimmed.to_owned(), host))
}

pub fn scrub_urls_from_text(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(idx) = rest.find("https://").or_else(|| rest.find("http://")) {
        let lower_idx = match (rest.find("https://"), rest.find("http://")) {
            (Some(a), Some(b)) => a.min(b),
            _ => idx,
        };
        out.push_str(&rest[..lower_idx]);
        let after = &rest[lower_idx..];
        let end = after
            .find(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '<' | '>' | ')' | ']'))
            .unwrap_or(after.len());
        out.push_str("<redacted-url>");
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}

pub fn redact_view_for_requester(view: &SecureInputRequestView) -> SecureInputRequestView {
    let mut redacted = view.clone();
    redacted.browser_action = None;
    redacted.owner_start_methods = None;
    redacted.vault_destination = None;
    redacted.reason_detail = redacted.reason_detail.as_deref().map(scrub_urls_from_text);
    redacted
}

/// Zeroizes any string values stored under sensitive keys in a JSON tree.
pub fn zeroize_secure_input_json_value(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Object(map) => {
            for (k, v) in map.iter_mut() {
                if matches!(
                    k.as_str(),
                    "value" | "code" | "apiKey" | "api_key" | "secret" | "token" | "password"
                ) {
                    if let serde_json::Value::String(secret) = v {
                        secret.zeroize();
                    }
                } else {
                    zeroize_secure_input_json_value(v);
                }
            }
        }
        serde_json::Value::Array(items) => {
            for item in items.iter_mut() {
                zeroize_secure_input_json_value(item);
            }
        }
        _ => {}
    }
}

pub fn sanitize_detail(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let collapsed = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() > 240 {
        collapsed.chars().take(239).chain(['…']).collect()
    } else {
        collapsed
    }
}

pub fn scrub_secret(message: &str, secret: &str) -> String {
    let mut scrubbed = if secret.is_empty() {
        message.to_owned()
    } else {
        message.replace(secret, "<redacted>")
    };
    let trimmed = secret.trim();
    if !trimmed.is_empty() && trimmed != secret {
        scrubbed = scrubbed.replace(trimmed, "<redacted>");
    }
    sanitize_detail(&scrubbed)
}
