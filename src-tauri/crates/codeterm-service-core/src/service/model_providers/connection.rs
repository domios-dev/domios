use super::ModelProviderError;
use crate::secrets::SecretString;
use codeterm_plugin::model_providers::{EndpointKind, ModelProviderDefinition};
use std::{io::Read, time::Duration};

pub(super) fn validate_url(raw: &str) -> Result<url::Url, ModelProviderError> {
    let url = url::Url::parse(raw).map_err(|_| ModelProviderError::InvalidRequest)?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(ModelProviderError::InvalidRequest);
    }
    Ok(url)
}

pub(super) fn test(
    provider: &ModelProviderDefinition,
    key: &SecretString,
) -> Result<Vec<String>, ModelProviderError> {
    test_with_deadline(provider, Some(key), Duration::from_secs(10))
}

pub(super) fn test_no_auth(
    provider: &ModelProviderDefinition,
) -> Result<Vec<String>, ModelProviderError> {
    validate_loopback(&provider.base_url)?;
    test_with_deadline(provider, None, Duration::from_secs(10))
}

pub(super) fn validate_loopback(raw: &str) -> Result<(), ModelProviderError> {
    let url = validate_url(raw)?;
    let host = url.host().ok_or(ModelProviderError::InvalidRequest)?;
    if match host {
        url::Host::Domain(name) => name.eq_ignore_ascii_case("localhost"),
        url::Host::Ipv4(address) => address.is_loopback(),
        url::Host::Ipv6(address) => address.is_loopback(),
    } {
        Ok(())
    } else {
        Err(ModelProviderError::InvalidRequest)
    }
}

fn test_with_deadline(
    provider: &ModelProviderDefinition,
    key: Option<&SecretString>,
    deadline: Duration,
) -> Result<Vec<String>, ModelProviderError> {
    let mut url = validate_url(&provider.base_url)?;
    let base = url.path().trim_end_matches('/');
    let path = if provider.kind == EndpointKind::Anthropic && !base.ends_with("/v1") {
        format!("{base}/v1/models")
    } else {
        format!("{base}/models")
    };
    url.set_path(&path);
    let client = reqwest::blocking::Client::builder()
        .timeout(deadline)
        .connect_timeout(Duration::from_secs(3))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|_| ModelProviderError::Connection)?;
    let request = client.get(url);
    let request = match (&provider.kind, key) {
        (EndpointKind::Anthropic, Some(key)) => request
            .header("x-api-key", key.expose_secret())
            .header("anthropic-version", "2023-06-01"),
        (EndpointKind::Anthropic, None) => request.header("anthropic-version", "2023-06-01"),
        (EndpointKind::OpenaiCompatible, Some(key)) => request.bearer_auth(key.expose_secret()),
        (EndpointKind::OpenaiCompatible, None) => request,
    };
    let response = request.send().map_err(|e| {
        if e.is_timeout() {
            ModelProviderError::Timeout
        } else {
            ModelProviderError::Connection
        }
    })?;
    if matches!(response.status().as_u16(), 401 | 403) {
        return Err(ModelProviderError::Unauthorized);
    }
    if !response.status().is_success() {
        return Err(ModelProviderError::Connection);
    }
    let mut bytes = Vec::new();
    response
        .take(1_048_577)
        .read_to_end(&mut bytes)
        .map_err(|e| {
            if e.kind() == std::io::ErrorKind::TimedOut {
                ModelProviderError::Timeout
            } else {
                ModelProviderError::Connection
            }
        })?;
    if bytes.len() > 1_048_576 {
        return Err(ModelProviderError::InvalidResponse);
    }
    parse_models(&bytes)
}

fn parse_models(bytes: &[u8]) -> Result<Vec<String>, ModelProviderError> {
    let value: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| ModelProviderError::InvalidResponse)?;
    let data = value
        .get("data")
        .and_then(|v| v.as_array())
        .ok_or(ModelProviderError::InvalidResponse)?;
    let mut models = data
        .iter()
        .map(|row| {
            row.get("id")
                .and_then(|v| v.as_str())
                .filter(|id| !id.is_empty() && id.len() <= 256 && !id.chars().any(char::is_control))
                .map(str::to_owned)
                .ok_or(ModelProviderError::InvalidResponse)
        })
        .collect::<Result<Vec<_>, _>>()?;
    models.sort();
    models.dedup();
    if models.is_empty() {
        return Err(ModelProviderError::InvalidResponse);
    }
    Ok(models)
}

#[cfg(test)]
mod tests;
