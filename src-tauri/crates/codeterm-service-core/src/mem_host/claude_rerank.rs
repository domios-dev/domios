use std::path::PathBuf;

use crate::mem::rerank::ClaudeSdkRerankTarget;
use crate::service::ServiceContext;

const RERANK_SCRIPT_REL: &str = "sdk-host/rerank.mjs";

pub(super) fn resolve_claude_sdk_rerank_target(
    svc: &ServiceContext,
) -> Option<ClaudeSdkRerankTarget> {
    let provider = svc.agent_registry.provider_arc("claude")?;
    let runtime = provider.agent_runtime()?;
    let sdk = runtime.sdk_runtime?;
    let bundle_dir = provider.bundle_dir()?;
    let canonical_root = std::fs::canonicalize(&bundle_dir).ok()?;
    let rerank_script = std::fs::canonicalize(canonical_root.join(RERANK_SCRIPT_REL)).ok()?;
    if !rerank_script.starts_with(&canonical_root) || !rerank_script.is_file() {
        return None;
    }

    let node_probe = provider.probe_cli_binary(&runtime.command.binary);
    let node_binary = match node_probe.resolution {
        codeterm_plugin::js_runtime::BinResolution::Found(path) => path,
        _ => return None,
    };

    let cli_name = sdk.required_cli_binary.as_deref().unwrap_or("claude");
    let cli_probe = provider.probe_cli_binary(cli_name);
    let claude_executable = match cli_probe.resolution {
        codeterm_plugin::js_runtime::BinResolution::Found(path) => path,
        _ => return None,
    };

    let installation_id = crate::service::agent_runtime::login::local_installation_id(svc);
    let account_id = crate::service::provider_accounts::starting_account(svc, "claude", None, None)
        .ok()
        .flatten()
        .unwrap_or_else(|| "default".to_owned());
    let billing_method = crate::service::provider_accounts::confirmed_billing_method(
        svc,
        installation_id.as_deref(),
        "claude",
        &account_id,
        None,
    );
    let config_dir: Option<PathBuf> =
        crate::service::agent_runtime::session_store::default_overlay_for_provider(svc, "claude")
            .and_then(|overlay| {
                overlay
                    .get("CLAUDE_CONFIG_DIR")
                    .and_then(|value| value.as_deref())
                    .map(PathBuf::from)
            });

    Some(ClaudeSdkRerankTarget {
        node_binary,
        rerank_script,
        claude_executable,
        sdk_package: sdk.sdk_package,
        sdk_version: sdk.sdk_version,
        config_dir,
        account_id: Some(account_id),
        installation_id,
        billing_method,
        subscriber_approval: Some("unverified".into()),
        timeout_ms: 20_000,
    })
}
