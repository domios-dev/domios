//! Keeps the provider's own commands, such as a person's skills, in the composer menu.

use super::{engine, model::RuntimeFailure};
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{RuntimeAuthState, RuntimeOperation, RuntimeResult};
use std::sync::Arc;

const LIST_METHOD: &str = "skills/list";
const LIST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Reads the list in the background after the start gate settles; a provider without one is left alone.
pub(super) fn refresh(svc: &ServiceContext, session: &Arc<engine::Session>) {
    let context = session.context.lock().clone();
    let operation = RuntimeOperation::Control {
        thread_id: context.thread_id,
        action: "commands".into(),
        value: serde_json::Value::Null,
    };
    let supported = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .is_some_and(|capability| super::model::permits(&capability, &operation, LIST_METHOD));
    if !supported {
        return;
    }
    let owner = svc.clone();
    let session = session.clone();
    let task: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> =
        Box::pin(async move {
            if let Err(reason) = read(&owner, &session, context.epoch, operation).await {
                log::debug!("Provider command list unavailable: {reason}");
            }
        });
    drop(crate::async_runtime::spawn(task));
}

/// Another account can have other models, so the running agent is asked again.
pub(super) fn refresh_models(svc: &ServiceContext, session: &Arc<engine::Session>) {
    let supported = svc
        .agent_registry
        .with_provider(&session.provider, |provider| {
            provider
                .agent_runtime()
                .is_some_and(|capability| !capability.service_tiers.is_empty())
        })
        .unwrap_or(false);
    if !supported {
        return;
    }
    let epoch = session.context.lock().epoch;
    let owner = svc.clone();
    let session = session.clone();
    let task: std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>> =
        Box::pin(async move {
            let wait = super::controls::GATE_WAIT;
            let Ok(Ok(permit)) = tokio::time::timeout(wait, session.gate.acquire()).await else {
                return;
            };
            // Release the gate before the RPC so a background model refresh never blocks
            // account choices, rechecks, sends, or Stop.
            drop(permit);
            if engine::validate_binding(&owner, &session).is_err()
                || session.context.lock().epoch != epoch
            {
                return;
            }
            if let Err(reason) = super::controls::refresh_service_tiers(&owner, &session).await {
                log::debug!("Model list after sign-in unavailable: {reason}");
            }
        });
    drop(crate::async_runtime::spawn(task));
}

/// A new sign-in in a loaded session; the first load reads the list by itself.
pub(super) fn models_may_differ(
    previous: &RuntimeAuthState,
    now: &RuntimeAuthState,
    authority_changed: bool,
    loaded: bool,
) -> bool {
    loaded
        && matches!(now, RuntimeAuthState::SignedIn)
        && (authority_changed || matches!(previous, RuntimeAuthState::SignedOut))
}

async fn read(
    svc: &ServiceContext,
    session: &Arc<engine::Session>,
    epoch: u64,
    operation: RuntimeOperation,
) -> Result<(), RuntimeFailure> {
    let permit = tokio::time::timeout(std::time::Duration::from_secs(30), session.gate.acquire())
        .await
        .map_err(|_| RuntimeFailure::Deadline)?
        .map_err(|_| RuntimeFailure::Superseded)?;
    engine::validate_binding(svc, session)?;
    if session.context.lock().epoch != epoch {
        return Err(RuntimeFailure::Superseded);
    }
    let process = session
        .process
        .lock()
        .clone()
        .ok_or(RuntimeFailure::PipeEof)?;
    // Release the gate before the RPC so an unresponsive agent never blocks user sends or Stop.
    drop(permit);
    match tokio::time::timeout(
        LIST_TIMEOUT,
        engine::run(svc, &session.provider, session, &process, operation),
    )
    .await
    .map_err(|_| RuntimeFailure::Deadline)??
    {
        RuntimeResult::Done => Ok(()),
        _ => Err(RuntimeFailure::HookFailed(
            "Command list returned an invalid result".into(),
        )),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use RuntimeAuthState::{SignedIn, SignedOut, Unknown};

    #[test]
    fn only_a_new_sign_in_of_a_loaded_session_asks_for_the_models_again() {
        assert!(models_may_differ(&SignedOut, &SignedIn, false, true));
        assert!(models_may_differ(&SignedIn, &SignedIn, true, true));
        assert!(!models_may_differ(&SignedIn, &SignedIn, false, true));
        assert!(!models_may_differ(&SignedOut, &SignedIn, true, false));
        assert!(!models_may_differ(&SignedIn, &SignedOut, true, true));
        assert!(!models_may_differ(&SignedOut, &Unknown, true, true));
    }

    #[tokio::test]
    async fn refresh_models_does_not_hold_session_gate_while_service_tiers_rpc_is_in_flight() {
        use crate::multiplexer::{state::MultiplexerState, types::TabBacking};
        use crate::service::test_fixture::ServiceFixture;
        use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
        use serde_json::{json, Value};
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

        const PROVIDER: &str = "refresh-models-tiers-fixture";
        let source = engine::sync_fixture::RUNTIME_FIXTURE_SOURCE
            .replace(
                "initialize:'fixture/initialize'",
                "control:'fixture/control',initialize:'fixture/initialize'",
            )
            .replace(
                "if (op.kind === 'initialize')",
                "if (op.kind === 'control') return {kind:'complete',result:{kind:'done'},events:[]}; if (op.kind === 'initialize')",
            );
        let (mut mux, tab_id) = MultiplexerState::new();
        let nonce = uuid::Uuid::new_v4().to_string();
        {
            let tab = mux.get_tab_mut(&tab_id).unwrap();
            tab.agent_type = Some(PROVIDER.into());
            tab.agent_session_id = Some("own-thread".into());
            tab.session_binding_nonce = Some(nonce.clone());
            tab.reported_session_binding_nonce = Some(nonce);
            tab.cwd = Some(
                crate::test_support::fixture_manifest_dir()
                    .to_string_lossy()
                    .into_owned(),
            );
            tab.backing = TabBacking::ChatBackend {
                plugin_id: PROVIDER.into(),
                session_id: "own-thread".into(),
            };
        }
        let fixture = ServiceFixture::new(mux);
        let manifest = json!({
            "id": PROVIDER,
            "version": "1.0.0",
            "displayName": "Refresh Models Fixture",
            "capabilities": {
                "agentProvider": true,
                "chatBackend": { "spawnable": true, "sessionConfig": true, "agentTasks": true },
                "agentRuntime": {
                    "runtime": "stdio-jsonrpc",
                    "storedHistory": false,
                    "serviceTiers": [{ "id": "priority", "name": "Fast", "description": "" }],
                    "command": { "binary": "fixture-cli", "args": [] },
                    "requestMethods": {
                        "control": ["fixture/control"],
                        "initialize": ["fixture/initialize"],
                        "openThread": ["fixture/open"],
                        "resumeThread": ["fixture/resume"],
                        "readHistory": ["fixture/history"],
                        "submitTurn": ["fixture/submit"]
                    },
                    "notificationMethods": []
                }
            },
            "permissions": { "subprocess": { "allow": ["fixture-cli"] } }
        });
        let manifest = PluginManifest::from_json_str(&manifest.to_string()).unwrap();
        fixture
            .service
            .agent_registry
            .register_provider(Box::new(JsProvider::new(
                manifest,
                Arc::new(PluginVm::from_source(PROVIDER, source).unwrap()),
            )));
        let (peer, _cleanup) = engine::sync_fixture::attach_runtime_peer(&fixture, &tab_id);
        let mut peer = BufReader::new(peer);
        let session = engine::for_tab(&tab_id).unwrap();

        refresh_models(&fixture.service, &session);

        let mut line = String::new();
        tokio::time::timeout(std::time::Duration::from_secs(2), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(request["method"], "fixture/control");
        assert_eq!(request["params"]["action"], "serviceTiers");

        // While serviceTiers is still in flight, session.gate must stay free for account checks/sends.
        assert!(session.gate.try_acquire().is_ok());

        let frame = json!({ "jsonrpc": "2.0", "id": request["id"], "result": {} });
        peer.get_mut()
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .unwrap();
    }
}
