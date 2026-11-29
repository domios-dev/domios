use crate::agent::chat_types::ChatMsg;
use crate::service::ServiceContext;
use serde_json::{json, Value};
use std::time::Duration;

const LOCAL_SYSTEM_PROMPT: &str = "/no_think\nPredict the next short message the user will send in this conversation. Reply with ONLY that prompt (2 to 12 words, written in the user's language and style). Do not include quotes, labels, or explanations. If there is no clear next step, reply with NONE.";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(3);
const MAX_CONTEXT_CHARS: usize = 1200;
const MAX_RESPONSE_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone)]
pub(crate) struct WarmLocalEndpoint {
    pub(crate) url: String,
    pub(crate) bearer_token: Option<String>,
    pub(crate) model: String,
}

fn is_loopback_http_url(raw: &str) -> bool {
    let Ok(parsed) = url::Url::parse(raw) else {
        return false;
    };
    if !matches!(parsed.scheme(), "http" | "https") {
        return false;
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    match parsed.host() {
        Some(url::Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

fn eligible_model(id: &str) -> bool {
    let trimmed = id.trim();
    !trimmed.is_empty() && !trimmed.to_ascii_lowercase().contains("embed")
}

pub(crate) fn chat_completions_url(base_url: &str) -> String {
    let trimmed = base_url.trim_end_matches('/');
    if trimmed.ends_with("/chat/completions") {
        trimmed.to_string()
    } else if trimmed.ends_with("/v1") {
        format!("{trimmed}/chat/completions")
    } else {
        format!("{trimmed}/v1/chat/completions")
    }
}

pub(crate) fn warm_local_endpoint(svc: &ServiceContext) -> Option<WarmLocalEndpoint> {
    let config = svc.supporter_decision_config();
    let mut ids = svc.supporter_models.ids();
    ids.sort();
    let active = config.active_id();
    active
        .into_iter()
        .chain(
            ids.iter()
                .map(String::as_str)
                .filter(|id| Some(*id) != active),
        )
        .find_map(|id| {
            let adapter = svc.supporter_models.get(id)?;
            if adapter.pricing().is_some() {
                return None;
            }
            let metadata_address = adapter.metadata().server_address?;
            let live =
                crate::service::live_transcript::cached_live_endpoint(svc, id, &metadata_address);
            let (url, bearer_token, live_model) = match live {
                Some(ep) => (ep.url, ep.bearer_token, ep.model),
                None => (metadata_address, None, None),
            };
            if !is_loopback_http_url(&url) {
                return None;
            }
            let model = live_model
                .filter(|m| eligible_model(m))
                .or_else(|| config.connection(id).model.filter(|m| eligible_model(m)))
                .or_else(|| adapter.model_id().filter(|m| eligible_model(m)))
                .or_else(|| {
                    adapter
                        .cached_models()
                        .into_iter()
                        .map(|m| m.id)
                        .find(|m| eligible_model(m))
                })?;
            Some(WarmLocalEndpoint {
                url,
                bearer_token,
                model,
            })
        })
}

fn truncate_chars(text: &str, max_chars: usize) -> String {
    let trimmed = text.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    let keep = max_chars.saturating_sub(1);
    let mut out: String = trimmed.chars().take(keep).collect();
    out.push('…');
    out
}

pub(crate) fn format_recent_messages(messages: &[&ChatMsg]) -> String {
    let selected: Vec<&ChatMsg> = messages
        .iter()
        .rev()
        .take(3)
        .copied()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect();
    if selected.is_empty() {
        return String::new();
    }
    let per_msg_budget = (MAX_CONTEXT_CHARS / selected.len()).saturating_sub(14);
    let mut parts = Vec::with_capacity(selected.len());
    for msg in selected {
        let label = if msg.kind == "user" {
            "User"
        } else {
            "Assistant"
        };
        let body = truncate_chars(&msg.content, per_msg_budget);
        parts.push(format!("{label}: {body}"));
    }
    truncate_chars(&parts.join("\n"), MAX_CONTEXT_CHARS)
}

pub(crate) async fn request_suggestion(
    endpoint: &WarmLocalEndpoint,
    context: &str,
) -> Option<String> {
    if context.trim().is_empty() {
        return None;
    }
    let client = reqwest::Client::builder()
        .connect_timeout(CONNECT_TIMEOUT)
        .timeout(REQUEST_TIMEOUT)
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let url = chat_completions_url(&endpoint.url);
    let body = json!({
        "model": endpoint.model,
        "messages": [
            { "role": "system", "content": LOCAL_SYSTEM_PROMPT },
            { "role": "user", "content": context },
        ],
        "max_tokens": 32,
        "temperature": 0.2,
        "stream": false,
    });
    let mut req = client.post(&url).json(&body);
    if let Some(token) = endpoint
        .bearer_token
        .as_deref()
        .map(str::trim)
        .filter(|t| !t.is_empty())
    {
        req = req.header(reqwest::header::AUTHORIZATION, format!("Bearer {token}"));
    }
    let response = match req.send().await {
        Ok(resp) => resp,
        Err(error) => {
            log::debug!(
                "[prompt-suggestion] local endpoint unavailable: {}",
                error.without_url()
            );
            return None;
        }
    };
    if !response.status().is_success() {
        log::debug!(
            "[prompt-suggestion] local endpoint returned HTTP {}",
            response.status()
        );
        return None;
    }
    let bytes = match response.bytes().await {
        Ok(bytes) if bytes.len() <= MAX_RESPONSE_BYTES => bytes,
        Ok(_) => {
            log::debug!("[prompt-suggestion] local response exceeded size limit");
            return None;
        }
        Err(error) => {
            log::debug!(
                "[prompt-suggestion] failed reading local response: {}",
                error.without_url()
            );
            return None;
        }
    };
    let parsed: Value = serde_json::from_slice(&bytes).ok()?;
    let raw = parsed["choices"][0]["message"]["content"].as_str()?;
    super::filter::accept_suggestion(raw)
}
