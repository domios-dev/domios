use super::batch::{drain_ready, handle, Drained, Poll};
use super::bookkeeping::Step;
use super::*;
use serde_json::{json, Value};
use std::sync::atomic::Ordering;
use tokio::io::BufReader;

fn delta(seq: usize) -> RuntimeFrame {
    RuntimeFrame::Notification {
        method: "fixture/compacted".into(),
        params: json!({ "seq": seq }),
    }
}

#[test]
fn resumed_replay_stays_idle_and_first_new_turn_completes_once() {
    crate::async_runtime::block_on(async {
        let scene = fixtures::scene();
        let fixture: Value = serde_json::from_str(include_str!(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../../plugins/provider-acp/tests/fixtures/runtime/resume-buffered-replay-new-turn.json"
        )))
        .unwrap();
        let events: Vec<AgentRuntimeEvent> =
            serde_json::from_value(fixture["expected"]["events"].clone()).unwrap();
        // The durable row is restored by the host; replay no longer re-emits it once history exists.
        let restored = serde_json::json!({"kind":"chatItem","threadId":"thread","item":{
            "id":"thread:turn:0:item:2","seq":2,"type":"assistant","content":"old reply"}});
        let AgentRuntimeEvent::ChatItem { item: original, .. } =
            serde_json::from_value::<AgentRuntimeEvent>(restored).unwrap()
        else {
            unreachable!("fixture row is a chat item")
        };
        let epoch = {
            let mut state = scene.session.state.lock();
            let epoch = state.begin();
            state.load(epoch, "thread");
            epoch
        };
        scene.session.context.lock().epoch = epoch;
        let context = scene.session.context.lock().clone();
        assert!(scene.session.maps.lock().prepare_restore(&context));
        super::super::transcript::apply_restored_rows(
            &scene.session.cache,
            &scene.session.maps,
            &context,
            vec![original.clone()],
            || true,
        )
        .unwrap();
        let boundary = events
            .iter()
            .position(|event| {
                matches!(event,
                    AgentRuntimeEvent::ChatItem { item, .. } if item.id == "thread:turn:8:item:1"
                )
            })
            .unwrap();
        publish_events(
            &scene.fixture.service,
            &scene.session,
            epoch,
            events[..boundary].to_vec(),
            10,
        )
        .await
        .unwrap();
        assert!(scene.session.context.lock().active_turn_id.is_none());
        assert!(scene
            .session
            .state
            .lock()
            .active_turn_started_at_ms
            .is_none());
        scene.session.context.lock().claimed_sends =
            serde_json::from_value(fixture["operations"][2]["context"]["claimedSends"].clone())
                .unwrap();
        publish_events(
            &scene.fixture.service,
            &scene.session,
            epoch,
            events[boundary..].to_vec(),
            20,
        )
        .await
        .unwrap();
        assert!(scene.session.context.lock().active_turn_id.is_none());
        assert!(scene.session.context.lock().active_turns.is_empty());
        assert!(scene
            .session
            .state
            .lock()
            .active_turn_started_at_ms
            .is_none());
        assert!(scene.session.state.lock().notice.is_none());
        let live = serde_json::to_value(
            &scene
                .fixture
                .service
                .mux
                .read()
                .get_tab(&context.tab_id)
                .unwrap()
                .agent_state,
        )
        .unwrap();
        assert_eq!(live["state"], "idle");
        assert!(scene
            .session
            .completions
            .lock()
            .contains("thread", "thread:turn:8"));
        let rows = scene.session.cache.lock().snapshot();
        assert_eq!(
            rows.iter()
                .filter(|row| row.kind == "assistant" && row.content == "NEW-TURN-OK")
                .count(),
            1
        );
        assert_eq!(rows.iter().filter(|row| row.id == original.id).count(), 1);
        assert_eq!(
            rows.iter()
                .find(|row| row.id == original.id)
                .unwrap()
                .content,
            "old reply"
        );
        publish_events(
            &scene.fixture.service,
            &scene.session,
            epoch,
            vec![AgentRuntimeEvent::ChatItemAppend {
                thread_id: "thread".into(),
                item_id: original.id.clone(),
                content: "late".into(),
                offset: original.content.len(),
            }],
            30,
        )
        .await
        .unwrap();
        assert!(scene.session.state.lock().notice.is_none());
        assert_eq!(scene.session.cache.lock().snapshot(), rows);
    });
}

fn request(id: &str) -> RuntimeFrame {
    RuntimeFrame::Request {
        request_id: RpcId::String(id.into()),
        method: "fixture/known".into(),
        params: json!({}),
    }
}

async fn answer_resync(peer: &mut BufReader<tokio::io::DuplexStream>) -> Vec<Value> {
    let mut other = Vec::new();
    loop {
        let line = fixtures::read(peer).await;
        if line["method"] == "thread/read" {
            fixtures::write(peer, json!({"id": line["id"], "result": {}})).await;
            return other;
        }
        other.push(line);
    }
}

async fn run(
    scene: &mut fixtures::Scene,
    frames: Vec<RuntimeFrame>,
    lagged: bool,
    resync: bool,
) -> (Step, Vec<Value>) {
    let process = scene.session.process.lock().clone().unwrap();
    let epoch = scene.session.context.lock().epoch;
    let svc = scene.fixture.service.clone();
    let session = scene.session.clone();
    let sequences = (1..=frames.len() as u64).collect();
    let work = handle(&svc, &session, &process, epoch, frames, sequences, lagged);
    if resync {
        tokio::join!(work, answer_resync(&mut scene.peer))
    } else {
        (work.await, Vec::new())
    }
}

fn polls(count: usize, tail: Poll<usize>) -> impl FnMut() -> Poll<usize> {
    let mut next = 1;
    let mut tail = Some(tail);
    move || {
        if next < count {
            next += 1;
            Poll::Frame(next - 1)
        } else {
            tail.take().unwrap_or(Poll::Empty)
        }
    }
}

#[test]
fn drain_takes_every_ready_frame_in_order_and_stops_at_empty() {
    let Drained::Ready { frames, lagged } =
        drain_ready(Poll::Frame(0), polls(5, Poll::Empty), 1024)
    else {
        panic!("expected ready")
    };
    assert_eq!(frames, vec![0, 1, 2, 3, 4]);
    assert!(!lagged);
}

#[test]
fn drain_respects_the_batch_cap_and_reports_lag_and_close() {
    let Drained::Ready { frames, .. } = drain_ready(Poll::Frame(0), polls(100, Poll::Empty), 8)
    else {
        panic!("expected ready")
    };
    assert_eq!(frames.len(), 8);
    let Drained::Ready { frames, lagged } = drain_ready(Poll::Frame(0), polls(3, Poll::Lagged), 8)
    else {
        panic!("expected ready")
    };
    assert_eq!((frames.len(), lagged), (3, true));
    let Drained::Closed { frames } = drain_ready(Poll::Frame(0), polls(3, Poll::Closed), 8) else {
        panic!("expected closed")
    };
    assert_eq!(frames.len(), 3);
}

#[tokio::test]
async fn one_drained_batch_is_one_reduce_with_frames_in_order() {
    let mut scene = fixtures::scene();
    let frames: Vec<_> = (0..40).map(delta).collect();
    let (step, _) = run(&mut scene, frames.clone(), false, false).await;
    assert!(matches!(step, Step::Continue));
    let calls = scene.probe.reduces.lock();
    assert_eq!(calls.len(), 1);
    assert_eq!(calls[0], frames);
}

#[tokio::test]
async fn unmapped_server_requests_reply_in_arrival_order() {
    let mut scene = fixtures::scene();
    let frames = vec![request("a"), delta(0), request("b"), request("c")];
    let (step, _) = run(&mut scene, frames, false, false).await;
    assert!(matches!(step, Step::Continue));
    assert_eq!(scene.probe.reduces.lock().len(), 1);
    for expected in ["a", "b", "c"] {
        let reply = fixtures::read(&mut scene.peer).await;
        assert_eq!(reply["id"], expected);
        assert_eq!(reply["error"]["code"], -32601);
    }
    assert!(scene.session.prompts.lock().is_empty());
}

#[test]
fn non_bridge_provider_native_named_request_keeps_existing_batch_behavior() {
    crate::async_runtime::block_on(async {
        let mut scene = fixtures::scene();
        let frame = RuntimeFrame::Request {
            request_id: RpcId::String("opaque-native-name".into()),
            method: "fs/write_text_file".into(),
            params: json!({"sessionId":"thread","path":"/outside","content":"opaque"}),
        };
        let (step, _) = run(&mut scene, vec![frame.clone()], false, false).await;
        assert!(matches!(step, Step::Continue));
        assert_eq!(*scene.probe.reduces.lock(), vec![vec![frame]]);
        let response = fixtures::read(&mut scene.peer).await;
        assert_eq!(response["error"]["code"], json!(-32601));
        assert_eq!(
            response["error"]["message"],
            json!("Request not handled by host")
        );
        assert_eq!(*scene.session.hook_state.lock(), Value::Null);
    });
}

#[test]
fn native_request_reducer_failure_and_prompt_id_reuse_are_refused_before_service() {
    for malicious in [false, true] {
        crate::async_runtime::block_on(async {
            let mut scene = fixtures::scene();
            scene.probe.bridges.store(true, Ordering::SeqCst);
            scene.probe.native_prompt.store(malicious, Ordering::SeqCst);
            if !malicious {
                scene.probe.fail_next.store(1, Ordering::SeqCst);
            }
            let frame = RuntimeFrame::Request {
                request_id: RpcId::String("native-only".into()),
                method: "fs/write_text_file".into(),
                params: json!({"sessionId":"thread","path":"/outside","content":"opaque"}),
            };
            let (_step, frames) = run(&mut scene, vec![frame], false, true).await;
            assert!(frames
                .iter()
                .any(|frame| frame["id"] == "native-only" && frame["error"]["code"] == -32602));
            let tab = scene.session.context.lock().tab_id.clone();
            assert!(scene
                .fixture
                .service
                .mux
                .read()
                .get_tab(&tab)
                .unwrap()
                .pending_prompt
                .is_none());
            assert!(scene.session.prompts.lock().is_empty());
        });
    }
}

#[cfg(any(unix, windows))]
#[test]
fn native_first_request_starts_provider_turn_before_approval_and_commits() {
    use crate::agent::provider::AgentProvider;
    use codeterm_plugin::js_runtime::{JsProvider, PluginManifest, PluginVm};
    crate::async_runtime::block_on(async {
        let mut scene = fixtures::scene();
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let mut context = scene.session.context.lock().clone();
        context.cwd = root.to_string_lossy().into_owned();
        assert!(context.active_turn_id.is_none());
        let plugin =
            crate::test_support::fixture_manifest_dir().join("../../../plugins/provider-acp");
        let mut raw: Value =
            serde_json::from_str(&std::fs::read_to_string(plugin.join("plugin.json")).unwrap())
                .unwrap();
        raw["id"] = json!(scene.session.provider);
        let adapter = JsProvider::new(
            PluginManifest::from_json_str(&raw.to_string()).unwrap(),
            Arc::new(
                PluginVm::from_source(
                    &scene.session.provider,
                    std::fs::read_to_string(plugin.join("plugin.js")).unwrap(),
                )
                .unwrap(),
            ),
        );
        let unbound = RuntimeContext {
            thread_id: None,
            ..context.clone()
        };
        let init = adapter
            .runtime_plan(&unbound, &RuntimeOperation::Initialize)
            .await
            .unwrap();
        adapter
            .runtime_response(
                &unbound,
                &RuntimeOperation::Initialize,
                &init.state,
                &RpcReply::Success {
                    value: json!({"protocolVersion":1,"agentCapabilities":{},"authMethods":[]}),
                },
            )
            .await
            .unwrap();
        let open = RuntimeOperation::OpenThread {
            instructions: String::new(),
            settings: Default::default(),
        };
        let planned = adapter.runtime_plan(&unbound, &open).await.unwrap();
        adapter
            .runtime_response(
                &unbound,
                &open,
                &planned.state,
                &RpcReply::Success {
                    value: json!({"sessionId":"thread"}),
                },
            )
            .await
            .unwrap();
        let submit = RuntimeOperation::SubmitTurn {
            thread_id: "thread".into(),
            active_turn_id: None,
            send_id: "first-request-send".into(),
            input: TurnInput {
                text: "opaque".into(),
                attachments: Vec::new(),
            },
            settings: Default::default(),
        };
        let planned = adapter.runtime_plan(&context, &submit).await.unwrap();
        let declared = adapter.agent_runtime().unwrap().client_bridges;
        scene
            .fixture
            .service
            .agent_registry
            .register_provider(Box::new(adapter));
        *scene.session.adapter.lock() = scene
            .fixture
            .service
            .agent_registry
            .provider_arc(&scene.session.provider);
        context.client_bridges = super::super::client_bridge::install(&context, declared).unwrap();
        *scene.session.context.lock() = context.clone();
        // The real manifest declares host approvals, whose unset choice never asks.
        scene
            .fixture
            .service
            .mux
            .write()
            .get_tab_mut(&context.tab_id)
            .unwrap()
            .restorable_launch
            .host_approval_choice = Some(crate::multiplexer::types::HostApprovalChoice::Ask);
        let process = scene.session.process.lock().clone().unwrap();
        let (submitted, request) = tokio::join!(
            super::super::turn_requests::run(
                &scene.fixture.service,
                &scene.session,
                &process,
                context.clone(),
                submit,
                planned,
                None,
            ),
            fixtures::read(&mut scene.peer),
        );
        assert!(matches!(
            submitted,
            Err(RuntimeFailure::WrittenAwaitingEvidence)
        ));
        assert_eq!(request["method"], "session/prompt");
        assert_eq!(request["params"]["sessionId"], "thread");
        let window = super::super::turn_requests::stream_window(&scene.session, vec![1]).await;
        assert!(window.turn_requests[0].written);
        assert_eq!(window.turn_requests[0].after_sequence, Some(0));
        let frame = RuntimeFrame::Request {
            request_id: RpcId::String("first-write".into()),
            method: "fs/write_text_file".into(),
            params: json!({"sessionId":"thread","path":root.join("file"),"content":"approved-first-request"}),
        };
        let (step, _) = run(&mut scene, vec![frame], false, false).await;
        assert!(matches!(step, Step::Continue));
        assert_eq!(
            scene.session.context.lock().active_turn_id.as_deref(),
            Some("thread:turn:1")
        );
        assert!(!root.join("file").exists());
        assert!(scene
            .session
            .prompts
            .lock()
            .get(&RpcId::String("first-write".into()))
            .unwrap()
            .prompt
            .is_some());
        super::super::client_bridge::answer(
            &scene.fixture.service,
            &scene.session,
            &process,
            &RpcId::String("first-write".into()),
            &PromptAnswer::Choice {
                values: vec!["allow_once".into()],
            },
        )
        .await
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(root.join("file")).unwrap(),
            "approved-first-request"
        );
        assert_eq!(fixtures::read(&mut scene.peer).await["result"], json!({}));
        super::super::client_bridge::cancel(&scene.fixture.service, &scene.session, &process, true)
            .await
            .unwrap();
        let mut changes = scene.session.control_changes.subscribe();
        fixtures::write(
            &mut scene.peer,
            json!({"id":request["id"],"result":{"stopReason":"end_turn"}}),
        )
        .await;
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            loop {
                changes.borrow_and_update();
                if scene.session.turn_requests.lock().is_empty() {
                    break;
                }
                changes.changed().await.unwrap();
            }
        })
        .await
        .unwrap();
    });
}

fn replacement(next: &str) -> RuntimeFrame {
    RuntimeFrame::Request {
        request_id: RpcId::String("move-1".into()),
        method: "fixture/replaced".into(),
        params: json!({"event":{"kind":"threadReplaced","threadId":"thread","newThreadId":next,"requestId":"move-1"}}),
    }
}

/// The agent follows the host's answer, so a refusal must leave the tab where it was.
#[test]
fn a_refused_replacement_keeps_the_old_thread_and_says_why() {
    crate::async_runtime::block_on(async {
        let mut scene = fixtures::scene();
        {
            let mut mux = scene.fixture.service.mux.write();
            let workspace = mux.create_workspace("Other".into(), None).id;
            let other = mux.create_tab(&workspace).unwrap();
            mux.get_tab_mut(&other).unwrap().agent_session_id = Some("taken".into());
        }
        run(&mut scene, vec![replacement("taken")], false, false).await;

        let reply = fixtures::read(&mut scene.peer).await;
        assert_eq!(reply["id"], "move-1");
        assert!(reply["error"]["message"]
            .as_str()
            .is_some_and(|reason| !reason.is_empty()));
        let context = scene.session.context.lock().clone();
        assert_eq!(context.thread_id.as_deref(), Some("thread"));
        assert!(scene.session.prompts.lock().is_empty());
        let mux = scene.fixture.service.mux.read();
        let tab = mux.get_tab(&context.tab_id).unwrap();
        assert_eq!(tab.agent_session_id.as_deref(), Some("thread"));
        assert!(tab.context_epoch_archives.is_empty());
        assert!(!super::super::turn_requests::holds_new_submit(
            &scene.session
        ));
    });
}

/// The frame that names the new thread and the first row of that thread can arrive together.
#[test]
fn a_replaced_thread_moves_the_tab_and_the_frames_behind_it() {
    crate::async_runtime::block_on(async {
        let mut scene = fixtures::scene();
        let frame = |event: Value| RuntimeFrame::Notification {
            method: "fixture/compacted".into(),
            params: json!({ "event": event }),
        };
        let row = |thread: &str| {
            frame(json!({"kind":"chatItem","threadId":thread,"item":{
                "id":format!("{thread}:row"),"seq":1,"type":"assistant","content":thread}}))
        };
        run(
            &mut scene,
            vec![row("thread"), replacement("next"), row("next")],
            false,
            false,
        )
        .await;

        let reply = fixtures::read(&mut scene.peer).await;
        assert_eq!(reply["id"], "move-1");
        assert!(reply.get("result").is_some());
        assert!(scene.session.prompts.lock().is_empty());
        let context = scene.session.context.lock().clone();
        assert_eq!(context.thread_id.as_deref(), Some("next"));
        assert_eq!(
            scene.session.state.lock().thread_id.as_deref(),
            Some("next")
        );
        let mux = scene.fixture.service.mux.read();
        let tab = mux.get_tab(&context.tab_id).unwrap();
        assert_eq!(tab.agent_session_id.as_deref(), Some("next"));
        assert_eq!(tab.session_binding_nonce.as_deref(), Some("nonce"));
        assert_eq!(
            tab.agent_runtime_config.as_ref().unwrap()["unusedThreadId"],
            "next"
        );
        let archived: Vec<_> = tab
            .context_epoch_archives
            .iter()
            .map(|archive| archive.session_id.as_str())
            .collect();
        assert_eq!(archived, ["thread"]);
        let rows = scene.session.cache.lock().snapshot();
        let contents: Vec<_> = rows.iter().map(|row| row.content.as_str()).collect();
        assert_eq!(contents, ["next"]);
        assert!(!super::super::turn_requests::holds_new_submit(
            &scene.session
        ));
    });
}
