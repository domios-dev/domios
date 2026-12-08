use crate::{
    args::model_provider::{EndpointKind, ModelPresetAction, ModelProviderAction},
    client::RpcClient,
};
use serde_json::{json, Value};
use std::io::{IsTerminal, Read};

fn read_key(reader: impl Read) -> Result<String, &'static str> {
    let mut value = String::new();
    reader
        .take(65537)
        .read_to_string(&mut value)
        .map_err(|_| "could not read key from stdin")?;
    let value = value.trim_end_matches(['\r', '\n']).to_owned();
    if value.is_empty() || value.len() > 65536 {
        return Err("stdin must contain a nonempty key of at most 65536 bytes");
    }
    Ok(value)
}

pub fn handle(client: &mut dyn RpcClient, json_output: bool, action: ModelProviderAction) {
    if client.is_remote() {
        crate::cmd::print::fail(1, "model provider secrets and configuration are local-only");
    }
    if matches!(
        &action,
        ModelProviderAction::Add {
            secret: Some(_),
            ..
        }
    ) && std::io::stdin().is_terminal()
    {
        crate::cmd::print::fail(1, "pipe the key to model-provider add on stdin");
    }
    match run(client, action, std::io::stdin()) {
        Ok(value) if json_output => {
            println!("{}", crate::cmd::output::encode(&value).unwrap_or_default())
        }
        Ok(value) => crate::cmd::print::print_object(&value),
        Err(error) => crate::cmd::print::fail_with(1, &error),
    }
}

fn run(
    client: &mut dyn RpcClient,
    action: ModelProviderAction,
    reader: impl Read,
) -> Result<Value, crate::cmd::print::CliError> {
    if client.is_remote() {
        return Err(crate::cmd::print::CliError::new(
            "model provider operations are local-only",
        ));
    }
    let (method, params) = match action {
        ModelProviderAction::Preset { action } => match action {
            ModelPresetAction::List => ("model_provider.preset.list", json!({})),
            ModelPresetAction::Remove { name } => {
                ("model_provider.preset.remove", json!({"name":name}))
            }
            ModelPresetAction::Add {
                name,
                model,
                prompt,
                temperature,
                top_p,
                steps,
            } => {
                let mut params = json!({});
                if let Some(value) = temperature {
                    params["temperature"] = json!(value);
                }
                if let Some(value) = top_p {
                    params["top_p"] = json!(value);
                }
                if let Some(value) = steps {
                    params["steps"] = json!(value);
                }
                (
                    "model_provider.preset.add",
                    json!({"preset":{"name":name,"model":model,"prompt":prompt,"params":params}}),
                )
            }
        },
        ModelProviderAction::Add {
            name,
            kind,
            base_url,
            secret,
            models,
        } => {
            if let Some(secret) = secret {
                let key = read_key(reader).map_err(crate::cmd::print::CliError::new)?;
                add_request(name, kind, base_url, secret, models, key)
            } else {
                let kind = match kind {
                    EndpointKind::OpenaiCompatible => "openai-compatible",
                    EndpointKind::Anthropic => "anthropic",
                };
                (
                    "model_provider.add_no_auth",
                    json!({"provider": {"id": name, "kind": kind, "baseUrl": base_url, "models": models}}),
                )
            }
        }
        ModelProviderAction::Remove { name } => ("model_provider.remove", json!({ "name": name })),
        ModelProviderAction::List => ("model_provider.list", json!({})),
        ModelProviderAction::Test { name } => ("model_provider.test", json!({ "name": name })),
    };
    client
        .call_detailed(method, Some(params))
        .map_err(crate::cmd::print::CliError::from)
}

fn add_request(
    name: String,
    kind: EndpointKind,
    base_url: String,
    secret: String,
    models: Vec<String>,
    key: String,
) -> (&'static str, Value) {
    let kind = match kind {
        EndpointKind::OpenaiCompatible => "openai-compatible",
        EndpointKind::Anthropic => "anthropic",
    };
    (
        "model_provider.add",
        json!({
            "provider": { "id": name, "kind": kind, "baseUrl": base_url, "secretName": secret, "models": models },
            "value": key,
        }),
    )
}

#[cfg(test)]
mod tests;
