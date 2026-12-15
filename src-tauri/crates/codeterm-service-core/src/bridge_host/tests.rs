use super::*;
use crate::agent::provider::AgentProvider;
use crate::multiplexer::{state::MultiplexerState, types::TabBacking};
use crate::service::agent_runtime::engine::test_support::loaded_runtime;
use crate::service::chat_send_transaction::ChatSendState;
use crate::service::test_fixture::ServiceFixture;
use codeterm_bridge::bridge::traits::{InboundAttachment, InboundMessage, ReplyContext};
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

fn fixture() -> (ServiceFixture, String) {
    let provider = runtime_adapter().id().to_string();
    let mut mux = MultiplexerState::empty();
    general_agent::ensure_general_workspace(&mut mux, false);
    let id = mux.resolve_tab_id(general_agent::GENERAL_ALIAS).unwrap();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.agent_type = Some(provider.clone());
    tab.agent_session_id = Some("exact-session".into());
    tab.session_binding_nonce = Some("exact-nonce".into());
    tab.reported_session_binding_nonce = Some("exact-nonce".into());
    tab.backing = TabBacking::ChatBackend {
        plugin_id: provider.clone(),
        session_id: "exact-session".into(),
    };
    tab.cwd = Some(
        crate::test_support::fixture_manifest_dir()
            .to_string_lossy()
            .into_owned()
            .into(),
    );
    let fixture = ServiceFixture::new(mux);
    fixture.set_agent_full_access(false);
    (fixture, id)
}

fn runtime_adapter() -> codeterm_plugin::js_runtime::JsProvider {
    let root = crate::test_support::fixture_manifest_dir().join("../../..");
    let fixture: Value = serde_json::from_str(
        &std::fs::read_to_string(root.join("tests/fixtures/agent-runtime/bridge-provider.json"))
            .unwrap(),
    )
    .unwrap();
    codeterm_plugin::js_runtime::load_one(&root.join(fixture["manifest"].as_str().unwrap()))
        .expect("genuine bundled runtime adapter")
}

fn register_runtime(svc: &ServiceContext) {
    let adapter = runtime_adapter();
    let provider = adapter.id().to_string();
    svc.agent_registry.register_provider(Box::new(adapter));
    let launched: Vec<_> = svc
        .mux
        .read()
        .all_tabs()
        .filter(|tab| tab.agent_type.as_deref() == Some(provider.as_str()))
        .filter_map(|tab| Some((tab.id.clone(), tab.session_binding_nonce.clone()?)))
        .collect();
    for (tab, nonce) in launched {
        crate::service::agent_runtime::authority::record_spawn_for_test(
            svc, &tab, &provider, &nonce,
        );
    }
}
fn message() -> InboundMessage {
    InboundMessage {
        service: "telegram".into(),
        user_id: 101,
        user_name: "fixture".into(),
        text: "opaque-bridge-body".into(),
        attachments: Vec::new(),
        message_id: Some(202),
        edit_date: None,
        message_ids: Vec::new(),
        callback_data: None,
        reply_ctx: ReplyContext::Telegram {
            chat_id: 101,
            thread_id: None,
            reply_to_message_id: None,
        },
    }
}

#[test]
fn bridge_main_and_local_send_share_refreshed_runtime_exact_session() {
    let (fixture, id) = fixture();
    let provider = fixture
        .service
        .mux
        .read()
        .get_tab(&id)
        .unwrap()
        .agent_type
        .clone()
        .unwrap();
    register_runtime(&fixture.service);
    let before = fixture
        .service
        .agent_registry
        .provider_arc(&provider)
        .unwrap();
    register_runtime(&fixture.service);
    let adapter = fixture
        .service
        .agent_registry
        .provider_arc(&provider)
        .unwrap();
    assert!(!Arc::ptr_eq(&before, &adapter));
    assert!(fixture
        .service
        .chatbackend_registry
        .get(&provider)
        .is_none());
    let tab = fixture.service.mux.read().get_tab(&id).unwrap().clone();
    let mut runtime = loaded_runtime(&tab, Some(adapter));
    let session = crate::service::agent_runtime::engine::for_tab(&id).unwrap();
    codeterm_plugin::agent_runtime::validate_runtime_context(&session.context.lock()).unwrap();
    let port: Arc<dyn BridgeTabPort> = Arc::new(ServiceBridgeTabPort(fixture.service.clone()));
    crate::async_runtime::block_on(async {
        let mut peer = BufReader::new(&mut runtime.peer);
        let receive = async {
            let mut ids = Vec::new();
            for expected in ["opaque-bridge-body", "opaque-local-body"] {
                let mut line = String::new();
                tokio::time::timeout(std::time::Duration::from_secs(5), peer.read_line(&mut line))
                    .await
                    .unwrap()
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], "turn/start");
                assert_eq!(request["params"]["threadId"], "exact-session");
                assert!(request["params"]["input"][0]["text"]
                    .as_str()
                    .unwrap()
                    .contains(expected));
                let send = request["params"]["clientUserMessageId"]
                    .as_str()
                    .unwrap()
                    .to_string();
                assert!(!ids.contains(&send));
                ids.push(send);
                let response = format!("{}\n", json!({"id":request["id"],"result":{}}));
                peer.get_mut().write_all(response.as_bytes()).await.unwrap();
            }
            ids
        };
        let send = async {
            codeterm_bridge::bridge::manager::inject_message(
                &port,
                &message(),
                &VoiceTranscribeConfig::default(),
                &TextHooksConfig::default(),
            )
            .await
            .unwrap();
            let svc = fixture.service.clone();
            let target = id.clone();
            tokio::task::spawn_blocking(move || {
                svc.chatbackend_tab_send(
                    &target,
                    &crate::service::messenger::AgentInput::Human(
                        crate::service::messenger::HumanInput::composer("opaque-local-body"),
                    ),
                )
            })
            .await
            .unwrap()
            .unwrap();
        };
        let (ids, ()) = tokio::join!(receive, send);
        for send in ids {
            let ledger = &fixture.service.chat_send_ledger;
            assert_eq!(ledger.status(&send).unwrap().state, ChatSendState::Written);
            assert!(ledger
                .confirm_rpc_send(&id, "wrong-session", "exact-nonce", &send, Some("item"))
                .is_none());
            assert!(ledger
                .confirm_rpc_send(&id, "exact-session", "exact-nonce", &send, Some(&send))
                .is_some());
            assert_eq!(ledger.status(&send).unwrap().state, ChatSendState::Sent);
        }
    });
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&id)
        .unwrap()
        .pty_id
        .is_none());
}

#[test]
fn bridge_removed_provider_is_typed_and_never_uses_a_pty() {
    let (fixture, id) = fixture();
    let provider = fixture
        .service
        .mux
        .read()
        .get_tab(&id)
        .unwrap()
        .agent_type
        .clone()
        .unwrap();
    register_runtime(&fixture.service);
    assert!(fixture
        .service
        .agent_registry
        .unregister_provider(&provider));
    let port: Arc<dyn BridgeTabPort> = Arc::new(ServiceBridgeTabPort(fixture.service.clone()));
    let error = crate::async_runtime::block_on(codeterm_bridge::bridge::manager::inject_message(
        &port,
        &message(),
        &VoiceTranscribeConfig::default(),
        &TextHooksConfig::default(),
    ))
    .unwrap_err();
    let error: Value = serde_json::from_str(&error).unwrap();
    assert_eq!(error["code"], "chat_backend_plugin_removed");
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&id)
        .unwrap()
        .pty_id
        .is_none());
}

#[test]
fn bridge_runtime_rpc_failure_retains_uncertainty_without_replay_or_pty() {
    use std::future::Future;
    use std::task::Poll;

    let (fixture, id) = fixture();
    register_runtime(&fixture.service);
    let tab = fixture.service.mux.read().get_tab(&id).unwrap().clone();
    let adapter = fixture
        .service
        .agent_registry
        .provider_arc(tab.agent_type.as_deref().unwrap())
        .unwrap();
    let mut runtime = loaded_runtime(&tab, Some(adapter));
    let port: Arc<dyn BridgeTabPort> = Arc::new(ServiceBridgeTabPort(fixture.service.clone()));
    crate::async_runtime::block_on(async {
        let mut peer = BufReader::new(&mut runtime.peer);
        let receive = async {
            let mut line = String::new();
            tokio::time::timeout(std::time::Duration::from_secs(5), peer.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["method"], "turn/start");
            assert_eq!(request["params"]["threadId"], "exact-session");
            let send_id = request["params"]["clientUserMessageId"]
                .as_str()
                .unwrap()
                .to_owned();
            let response =
                json!({"id":request["id"],"error":{"code":-32603,"message":"opaque-failure"}});
            peer.get_mut()
                .write_all(format!("{response}\n").as_bytes())
                .await
                .unwrap();
            send_id
        };
        let voice = VoiceTranscribeConfig::default();
        let hooks = TextHooksConfig::default();
        let inbound = message();
        let inject =
            codeterm_bridge::bridge::manager::inject_message(&port, &inbound, &voice, &hooks);
        let (send_id, result) = tokio::join!(receive, inject);
        let error =
            crate::service::delivery_error::DeliveryError::from_opaque(&id, result.unwrap_err());
        assert_eq!(error.code(), "submit_unconfirmed");
        assert!(error.bytes_written());
        let ledger = &fixture.service.chat_send_ledger;
        assert_eq!(
            ledger.status(&send_id).unwrap().state,
            ChatSendState::Unknown
        );
        assert!(ledger.has_rpc_handoff(&send_id));
        assert_eq!(ledger.reconcile(&id).len(), 1);
        assert!(codeterm_bridge::bridge::inbound_buffer::drain(&id).is_empty());
        let mut extra = String::new();
        let mut read = std::pin::pin!(peer.read_line(&mut extra));
        let additional_rpc = std::future::poll_fn(|cx| {
            Poll::Ready(matches!(read.as_mut().poll(cx), Poll::Ready(_)))
        })
        .await;
        assert!(!additional_rpc);
    });
    assert!(fixture
        .service
        .mux
        .read()
        .get_tab(&id)
        .unwrap()
        .pty_id
        .is_none());
}

#[test]
fn bridge_disappeared_target_is_typed_instead_of_buffered() {
    let (fixture, _) = fixture();
    let port = ServiceBridgeTabPort(fixture.service.clone());
    let error = port
        .deliver_inbound("closed-tab", "opaque-body", None, None)
        .unwrap_err();
    let error: Value = serde_json::from_str(&error).unwrap();
    assert_eq!(error["code"], "bridge_target_not_found");
    assert!(codeterm_bridge::bridge::inbound_buffer::drain("closed-tab").is_empty());
}

#[test]
fn bridge_turn_scoped_written_awaiting_evidence_succeeds_without_replay() {
    use std::future::Future;
    use std::task::Poll;

    const TURN_SCOPED_SOURCE: &str = r#"
module.exports = {
  runtimePlan(ctx, op) {
    return {action:{kind:'request',call:{method:'fixture/submit',params:{threadId:op.threadId,sendId:op.sendId,text:op.input.text},target:{threadId:op.threadId,turnId:'turn'}}},state:null};
  },
  runtimeResponse(ctx, op, state, reply) {
    return {kind:'complete',result:{kind:'turnAccepted',threadId:op.threadId,sendId:op.sendId,turnId:'turn'},events:[{kind:'turnState',threadId:op.threadId,turnId:'turn',state:'idle'}]};
  },
  runtimeReduce(ctx, state, frames) { return {state,events:[]}; }
};
"#;
    let (fixture, id, peer, _cleanup) =
        crate::service::agent_runtime::engine::test_support::runtime_fixture_turn_scoped(
            TURN_SCOPED_SOURCE,
        );
    let port = ServiceBridgeTabPort(fixture.service.clone());
    let prefixed = codeterm_wire::message_markers::telegram_routed(
        "101",
        Some("202"),
        None,
        None,
        "opaque-turn-scoped-body",
    );
    let (agent, nonce) = {
        let mux = fixture.service.mux.read();
        let tab = mux.get_tab(&id).unwrap();
        (
            tab.agent_type.clone(),
            tab.session_binding_nonce.clone().unwrap(),
        )
    };

    crate::async_runtime::block_on(async {
        let mut peer = BufReader::new(peer);
        let (written_tx, written_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let mut line = String::new();
            tokio::time::timeout(std::time::Duration::from_secs(5), peer.read_line(&mut line))
                .await
                .unwrap()
                .unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(request["method"], "fixture/submit");
            assert_eq!(request["params"]["threadId"], "own-thread");
            assert!(request["params"]["text"]
                .as_str()
                .unwrap()
                .contains("opaque-turn-scoped-body"));
            let send_id = request["params"]["sendId"].as_str().unwrap().to_owned();
            written_tx.send(send_id).unwrap();
            // Hold the turn reply open so deliver_inbound settles while WrittenAwaitingEvidence.
            release_rx.await.unwrap();
            let mut extra = String::new();
            let mut read = std::pin::pin!(peer.read_line(&mut extra));
            let additional_rpc = std::future::poll_fn(|cx| {
                Poll::Ready(matches!(read.as_mut().poll(cx), Poll::Ready(_)))
            })
            .await;
            assert!(!additional_rpc);
            let reply = json!({"id":request["id"],"result":{"stopReason":"end_turn"}});
            peer.get_mut()
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
        });

        let deliver_tab = id.clone();
        let deliver_prefixed = prefixed.clone();
        let deliver_agent = agent.clone();
        let deliver_svc = fixture.service.clone();
        let result = tokio::task::spawn_blocking(move || {
            ServiceBridgeTabPort(deliver_svc).deliver_inbound(
                &deliver_tab,
                &deliver_prefixed,
                deliver_agent.as_deref(),
                Some("bridge:telegram:101:root:202"),
            )
        })
        .await
        .unwrap();
        assert!(
            result.is_ok(),
            "written awaiting evidence must not fail bridge delivery: {result:?}"
        );
        let send_id = written_rx.await.unwrap();
        let ledger = &fixture.service.chat_send_ledger;
        assert_eq!(
            ledger.status(&send_id).unwrap().state,
            ChatSendState::Written
        );
        assert!(ledger
            .confirm_rpc_send(&id, "own-thread", &nonce, &send_id, Some(&send_id))
            .is_some());
        assert_eq!(ledger.status(&send_id).unwrap().state, ChatSendState::Sent);
        release_tx.send(()).unwrap();
        server.await.unwrap();
    });

    // A real pre-write refusal still returns an error and writes nothing.
    fixture
        .service
        .mux
        .write()
        .get_tab_mut(&id)
        .unwrap()
        .role_profile = Some("curator".into());
    let refused = port.deliver_inbound(
        &id,
        &prefixed,
        agent.as_deref(),
        Some("bridge:telegram:101:root:203"),
    );
    assert!(refused.is_err(), "pre-write refusal must remain an error");
}

struct FixedTranscriber(&'static str);

#[async_trait::async_trait]
impl crate::transcribe::Transcriber for FixedTranscriber {
    fn id(&self) -> &str {
        "test-voice"
    }

    async fn status(&self) -> crate::transcribe::TranscriberStatus {
        crate::transcribe::TranscriberStatus::Ready
    }

    async fn transcribe(
        &self,
        _audio_path: &Path,
        _language: &str,
    ) -> Result<crate::transcribe::Transcript, crate::transcribe::TranscribeError> {
        Ok(crate::transcribe::Transcript {
            text: self.0.into(),
        })
    }
}

fn configure_runtime_general_tab(mux: &mut MultiplexerState) -> String {
    let provider = runtime_adapter().id().to_string();
    let id = mux.resolve_tab_id(general_agent::GENERAL_ALIAS).unwrap();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.restored_from_snapshot = false;
    tab.frozen = false;
    tab.agent_type = Some(provider.clone());
    tab.agent_session_id = Some("exact-session".into());
    tab.session_binding_nonce = Some("exact-nonce".into());
    tab.reported_session_binding_nonce = Some("exact-nonce".into());
    tab.backing = TabBacking::ChatBackend {
        plugin_id: provider,
        session_id: "exact-session".into(),
    };
    tab.cwd = Some(
        crate::test_support::fixture_manifest_dir()
            .to_string_lossy()
            .into_owned()
            .into(),
    );
    id
}

#[test]
fn bridge_replayed_update_and_retranscribed_voice_dedupe_across_restart_while_new_message_delivers()
{
    use std::future::Future;
    use std::task::Poll;

    let shared_dir = tempfile::tempdir().unwrap();
    let voice_path_a = shared_dir.path().join("voice-a.oga");
    let voice_path_b = shared_dir.path().join("voice-b.oga");
    std::fs::write(&voice_path_a, b"ogg-a").unwrap();
    std::fs::write(&voice_path_b, b"ogg-b").unwrap();
    let voice_cfg = VoiceTranscribeConfig {
        enabled: true,
        active: "test-voice".into(),
        ..VoiceTranscribeConfig::default()
    };
    let hooks_cfg = TextHooksConfig::default();

    let mut text_202 = message();
    text_202.text = "first-boot-text".into();
    text_202.message_id = Some(202);

    let voice_303_a = InboundMessage {
        service: "telegram".into(),
        user_id: 101,
        user_name: "fixture".into(),
        text: String::new(),
        attachments: vec![InboundAttachment {
            path: voice_path_a.to_string_lossy().into_owned(),
            kind: "voice".into(),
            filename: None,
            mime_type: Some("audio/ogg".into()),
        }],
        message_id: Some(303),
        edit_date: None,
        message_ids: Vec::new(),
        callback_data: None,
        reply_ctx: ReplyContext::Telegram {
            chat_id: 101,
            thread_id: None,
            reply_to_message_id: None,
        },
    };
    let mut voice_303_b = voice_303_a.clone();
    voice_303_b.attachments[0].path = voice_path_b.to_string_lossy().into_owned();

    let mut new_204 = message();
    new_204.text = "after-restart-new".into();
    new_204.message_id = Some(204);

    let mut regrouped_202_203 = message();
    regrouped_202_203.text = "first-boot-text\nregrouped-203".into();
    regrouped_202_203.message_id = Some(202);
    regrouped_202_203.message_ids = vec![(202, None), (203, None)];

    let (snapshot, tab_id) = {
        let mut mux = MultiplexerState::empty();
        general_agent::ensure_general_workspace(&mut mux, false);
        let id = configure_runtime_general_tab(&mut mux);
        let fixture = ServiceFixture::new_at(mux, shared_dir.path());
        fixture.set_agent_full_access(false);
        register_runtime(&fixture.service);
        fixture
            .service
            .ext::<Arc<crate::transcribe::TranscribeRegistry>>()
            .register(
                "test-voice",
                Arc::new(FixedTranscriber("first voice transcript")),
            );
        let tab = fixture.service.mux.read().get_tab(&id).unwrap().clone();
        let adapter = fixture
            .service
            .agent_registry
            .provider_arc(tab.agent_type.as_deref().unwrap())
            .unwrap();
        let mut runtime = loaded_runtime(&tab, Some(adapter));
        let port: Arc<dyn BridgeTabPort> = Arc::new(ServiceBridgeTabPort(fixture.service.clone()));

        crate::async_runtime::block_on(async {
            let mut peer = BufReader::new(&mut runtime.peer);
            let receive = async {
                for expected in ["first-boot-text", "first voice transcript"] {
                    let mut line = String::new();
                    tokio::time::timeout(
                        std::time::Duration::from_secs(5),
                        peer.read_line(&mut line),
                    )
                    .await
                    .unwrap()
                    .unwrap();
                    let request: Value = serde_json::from_str(&line).unwrap();
                    assert_eq!(request["method"], "turn/start");
                    assert!(
                        request["params"]["input"][0]["text"]
                            .as_str()
                            .unwrap()
                            .contains(expected),
                        "expected {expected:?} in boot-1 request: {request}"
                    );
                    let response = format!("{}\n", json!({"id": request["id"], "result": {}}));
                    peer.get_mut().write_all(response.as_bytes()).await.unwrap();
                }
            };
            let send = async {
                codeterm_bridge::bridge::manager::inject_message(
                    &port, &text_202, &voice_cfg, &hooks_cfg,
                )
                .await
                .unwrap();
                codeterm_bridge::bridge::manager::inject_message(
                    &port,
                    &voice_303_a,
                    &voice_cfg,
                    &hooks_cfg,
                )
                .await
                .unwrap();
            };
            tokio::join!(receive, send);
        });

        let snapshot = fixture.service.mux.read().to_session_snapshot();
        (snapshot, id)
    };

    // Fresh ServiceContext + fresh ChatSendLedger over the same durable user-sends directory.
    let mut mux2 = MultiplexerState::from_session_snapshot(&snapshot);
    general_agent::ensure_general_workspace(&mut mux2, false);
    let id2 = configure_runtime_general_tab(&mut mux2);
    assert_eq!(id2, tab_id);
    let fixture2 = ServiceFixture::new_at(mux2, shared_dir.path());
    fixture2.set_agent_full_access(false);
    register_runtime(&fixture2.service);
    fixture2
        .service
        .ext::<Arc<crate::transcribe::TranscribeRegistry>>()
        .register(
            "test-voice",
            Arc::new(FixedTranscriber("second different transcript")),
        );
    let tab2 = fixture2.service.mux.read().get_tab(&id2).unwrap().clone();
    let adapter2 = fixture2
        .service
        .agent_registry
        .provider_arc(tab2.agent_type.as_deref().unwrap())
        .unwrap();
    let mut runtime2 = loaded_runtime(&tab2, Some(adapter2));
    let port2: Arc<dyn BridgeTabPort> = Arc::new(ServiceBridgeTabPort(fixture2.service.clone()));

    crate::async_runtime::block_on(async {
        let mut peer = BufReader::new(&mut runtime2.peer);
        let receive = async {
            let mut texts = Vec::new();
            for expected in ["after-restart-new", "regrouped-203"] {
                let mut line = String::new();
                tokio::time::timeout(std::time::Duration::from_secs(5), peer.read_line(&mut line))
                    .await
                    .unwrap()
                    .unwrap();
                let request: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(request["method"], "turn/start");
                let text = request["params"]["input"][0]["text"]
                    .as_str()
                    .unwrap()
                    .to_string();
                assert!(
                    text.contains(expected),
                    "expected {expected:?} in boot-2 request, got {text:?}"
                );
                assert!(
                    !text.contains("second different transcript"),
                    "replayed voice message must not be sent again: {text:?}"
                );
                texts.push(text);
                let response = format!("{}\n", json!({"id": request["id"], "result": {}}));
                peer.get_mut().write_all(response.as_bytes()).await.unwrap();
            }
            let mut extra = String::new();
            let mut read = std::pin::pin!(peer.read_line(&mut extra));
            let additional_rpc = std::future::poll_fn(|cx| {
                Poll::Ready(matches!(read.as_mut().poll(cx), Poll::Ready(_)))
            })
            .await;
            assert!(!additional_rpc, "unexpected extra boot-2 RPC: {extra:?}");
            texts
        };
        let send = async {
            // Replayed text #202: deduped without error or RPC.
            codeterm_bridge::bridge::manager::inject_message(
                &port2, &text_202, &voice_cfg, &hooks_cfg,
            )
            .await
            .unwrap();
            // Replayed voice #303 with different path + different transcription: deduped.
            codeterm_bridge::bridge::manager::inject_message(
                &port2,
                &voice_303_b,
                &voice_cfg,
                &hooks_cfg,
            )
            .await
            .unwrap();
            // Brand-new message #204 after restart: delivered.
            codeterm_bridge::bridge::manager::inject_message(
                &port2, &new_204, &voice_cfg, &hooks_cfg,
            )
            .await
            .unwrap();
            // Regrouped [#202, #203] after restart: distinct token, so #203 is never lost.
            codeterm_bridge::bridge::manager::inject_message(
                &port2,
                &regrouped_202_203,
                &voice_cfg,
                &hooks_cfg,
            )
            .await
            .unwrap();
        };
        let (texts, ()) = tokio::join!(receive, send);
        assert_eq!(texts.len(), 2);
    });
}
