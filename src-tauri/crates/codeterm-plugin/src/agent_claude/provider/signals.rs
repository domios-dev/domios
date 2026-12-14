use crate::provider::{AuthStatus, AuthStatusProbe, SessionObservations};
use codeterm_provider_signals::{ApiErrorKind, PermissionMode};
use serde_json::Value;

#[path = "retry.rs"]
mod retry;

pub(super) fn probe() -> AuthStatusProbe {
    AuthStatusProbe {
        args: vec!["auth".into(), "status".into()],
        timeout_ms: 15000,
    }
}

/// Clouds whose sign-in lives outside this agent, so the CLI reports no account of its own.
fn external_provider(record: &Value) -> Option<&'static str> {
    Some(match record["apiProvider"].as_str()? {
        "bedrock" => "Amazon Bedrock",
        "vertex" => "Google Vertex AI",
        "foundry" => "Microsoft Foundry",
        "gateway" => "Gateway",
        "anthropicAws" => "Anthropic on AWS",
        "anthropicGoogleCloud" => "Anthropic on Google Cloud",
        "mantle" => "Mantle",
        _ => return None,
    })
}

pub(super) fn auth(record: &Value) -> Option<AuthStatus> {
    let field = |key: &str| -> Option<Option<String>> {
        match record.get(key) {
            None | Some(Value::Null) => Some(None),
            Some(Value::String(value)) if value.encode_utf16().count() <= 4096 => {
                Some(Some(value.clone()))
            }
            _ => None,
        }
    };
    let logged_in = record.get("loggedIn")?.as_bool()?;
    let reported = field("authMethod")?;
    let auth_method = match reported.as_deref() {
        // Access through a cloud or gateway is paid for outside the subscription.
        _ if logged_in && external_provider(record).is_some() => Some("api".to_owned()),
        Some("api_key_helper") => Some("api_key".to_owned()),
        Some("oauth_token") => Some("oauth".to_owned()),
        _ => reported,
    };
    Some(AuthStatus {
        logged_in,
        auth_method,
        subscription_type: field("subscriptionType")?,
        config_directory: field("configDirectory")?,
    })
}

pub(super) fn identity(
    record: &Value,
) -> Option<crate::provider_account::storage::AccountIdentity> {
    if record["loggedIn"] != true {
        return None;
    }
    let identity = |subject: &str, label: &str| {
        let identity = crate::provider_account::storage::AccountIdentity {
            subject: subject.into(),
            label: label.into(),
        };
        identity.validate().ok().map(|_| identity)
    };
    record["email"]
        .as_str()
        .filter(|email| email.contains('@') && email.bytes().all(|byte| (33..=126).contains(&byte)))
        .and_then(|email| identity(email, email))
        .or_else(|| identity(record["apiProvider"].as_str()?, external_provider(record)?))
}

/// A past-due subscription carries the same codes as a disabled organization; only the billing page tells them apart.
fn error_kind(record: &Value) -> ApiErrorKind {
    match ApiErrorKind::from_error(record.get("error"), record) {
        ApiErrorKind::Authentication if billing_page(record).is_some() => ApiErrorKind::Billing,
        kind => kind,
    }
}

fn billing_page(record: &Value) -> Option<String> {
    static PAGE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"https://[A-Za-z0-9.-]+/settings/billing").expect("billing page pattern")
    });
    record["message"]["content"]
        .as_array()?
        .iter()
        .filter(|part| part["type"] == "text")
        .filter_map(|part| part["text"].as_str())
        .find_map(|text| PAGE.find(text))
        .map(|page| page.as_str().to_string())
}

pub(super) fn session(record: &Value) -> Option<SessionObservations> {
    let permission_mode = record
        .get("permissionMode")
        .cloned()
        .and_then(|value| serde_json::from_value::<PermissionMode>(value).ok());
    let retry_error = retry::classify(record);
    let is_error = record.get("isApiErrorMessage").and_then(Value::as_bool) == Some(true)
        || retry_error.as_ref().is_some_and(|signal| {
            signal.retryable_kind
                == Some(codeterm_provider_signals::RuntimeRetryableErrorKind::OutputLimit)
        });
    let api_error = is_error.then(|| error_kind(record));
    log::debug!("[provider-access] Claude record error={api_error:?}");
    let clears_api_error = record.get("type").and_then(Value::as_str) == Some("assistant")
        && !is_error
        && record.get("message").is_some_and(Value::is_object);
    (is_error || permission_mode.is_some() || clears_api_error).then_some(SessionObservations {
        unavailable_model: None,
        retry_error,
        retry_succeeded: clears_api_error
            && record["isSidechain"] != true
            && matches!(
                record["message"]["stop_reason"].as_str(),
                Some("end_turn" | "stop_sequence")
            ),
        api_error,
        permission_mode,
        clears_api_error,
        retry_after_secs: ApiErrorKind::retry_after(record.get("error"), record),
        turn_id: ApiErrorKind::turn_id(record),
        action_url: (api_error == Some(ApiErrorKind::Billing))
            .then(|| billing_page(record))
            .flatten(),
        retrying: ApiErrorKind::retrying(record.get("error"), record),
    })
}
