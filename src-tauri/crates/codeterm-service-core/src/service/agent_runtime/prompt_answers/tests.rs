use super::*;
use crate::service::prompt_authority::AskedFor;

fn prompt() -> PendingPrompt {
    serde_json::from_value(serde_json::json!({"question":"opaque", "options":[{"label":"Allow", "value":"native-yes"},{"label":"Reject", "value":"native-no"}]})).unwrap()
}

#[test]
fn choices_send_native_values_and_reject_unknown_options() {
    assert_eq!(
        answer(&prompt(), "1").unwrap(),
        PromptAnswer::Choice {
            values: vec!["native-yes".into()]
        }
    );
    assert_eq!(
        answer(&prompt(), "native-no").unwrap(),
        PromptAnswer::Choice {
            values: vec!["native-no".into()]
        }
    );
    assert!(answer(&prompt(), "foreign").is_err());
}

#[test]
fn multiselect_keeps_opaque_values_and_refuses_foreign_values() {
    let mut prompt = prompt();
    prompt.multi_select = Some(true);
    assert_eq!(
        answer(&prompt, r#"["native-yes","native-no"]"#).unwrap(),
        PromptAnswer::Choice {
            values: vec!["native-yes".into(), "native-no".into()]
        }
    );
    assert!(answer(&prompt, r#"["other"]"#).is_err());
    assert!(answer(&prompt, "10001").is_err());
}
#[test]
fn exact_request_identity_rejects_epoch_binding_and_typed_id_changes() {
    let context = RuntimeContext {
        restricted_cli: None,
        epoch: 2,
        binding_nonce: "own".into(),
        ..Default::default()
    };
    let id = RpcId::Number(7);
    let mut prompt = prompt();
    prompt.request_id = Some(request_token(&context, &id));
    let identity = PromptIdentity::new(PromptKind::Structured, &prompt);
    let mut entry = Entry {
        request: id,
        epoch: 2,
        binding: "own".into(),
        thread: context.thread_id.clone(),
        prompt,
        kind: PromptKind::Structured,
        detail: None,
        claimed: false,
        notice: None,
        quiet: None,
        told: None,
    };
    assert!(matching_entry(&entry, &context, &identity));
    assert!(!matching_entry(
        &entry,
        &RuntimeContext {
            restricted_cli: None,
            epoch: 3,
            ..context.clone()
        },
        &identity
    ));
    assert!(!matching_entry(
        &entry,
        &RuntimeContext {
            restricted_cli: None,
            binding_nonce: "foreign".into(),
            ..context.clone()
        },
        &identity
    ));
    entry.thread = Some("foreign-session".into());
    assert!(!matching_entry(&entry, &context, &identity));
    entry.thread = context.thread_id.clone();
    entry.request = RpcId::String("7".into());
    assert!(!matching_entry(&entry, &context, &identity));
    entry.request = RpcId::Number(8);
    assert!(!matching_entry(&entry, &context, &identity));
    entry.request = RpcId::Number(7);
    entry.claimed = true;
    assert!(!matching_entry(&entry, &context, &identity));
}

#[test]
fn numeric_multiselect_rejects_unknown_bits_and_preserves_native_values() {
    let mut prompt = prompt();
    prompt.multi_select = Some(true);
    prompt.options[0].value = "1".into();
    prompt.options[1].value = "3".into();
    assert_eq!(
        answer(&prompt, "10005").unwrap(),
        PromptAnswer::Choice {
            values: vec!["1".into(), "3".into()]
        }
    );
    assert!(answer(&prompt, "10002").is_err());
}

#[test]
fn a_waiting_permission_request_follows_the_switch_to_allow_all_and_ask_leaves_it_waiting() {
    use codeterm_plugin::agent_runtime::{
        PendingRuntimeRequest, RuntimePermission, RuntimePermissionAction,
        RuntimePermissionDecision, RuntimePermissionOption,
    };
    use tokio::io::{AsyncBufReadExt, BufReader};
    crate::async_runtime::block_on(async {
        let source = r#"module.exports = {
            runtimePlan(ctx, op) {
                if (op.kind !== 'answer' || op.answer.kind !== 'choice') throw new Error('Expected a chosen answer');
                return {action:{kind:'reply',requestId:op.requestId,result:{kind:'success',value:{selected:op.answer.values[0]}}},state:null};
            },
            runtimeResponse() { return {kind:'complete',result:{kind:'done'}}; },
            runtimeReduce(ctx,state,frames) { return {state:null,events:[]}; }
        };"#;
        let (fixture, tab, peer, _cleanup) =
            engine::test_support::runtime_fixture_host_approvals_with(source);
        let _storage = fixture.install_seeded_storage_desk();
        let svc = &fixture.service;
        svc.set_tab_host_approvals(&tab, false).unwrap();
        let session = engine::for_tab(&tab).unwrap();
        let request = RpcId::Number(21);
        let shown = prompt();
        session.prompts.lock().insert(
            request.clone(),
            engine::OutstandingRequest {
                request: PendingRuntimeRequest {
                    request_id: request.clone(),
                    method: "session/request_permission".into(),
                    params: serde_json::json!({"sessionId":"own-thread"}),
                },
                prompt: Some(shown.clone()),
                permission: Some(RuntimePermission {
                    action: RuntimePermissionAction::Command,
                    options: vec![
                        RuntimePermissionOption {
                            value: "native-yes".into(),
                            decision: RuntimePermissionDecision::AllowOnce,
                        },
                        RuntimePermissionOption {
                            value: "native-no".into(),
                            decision: RuntimePermissionDecision::RejectOnce,
                        },
                    ],
                }),
                outlives_turn: false,
            },
        );
        publish(
            svc,
            &session,
            request.clone(),
            shown,
            PromptKind::Permission,
        );

        settle_after_policy_change(svc, &tab);
        assert!(
            session.prompts.lock().contains_key(&request),
            "the Ask choice leaves the request with the owner"
        );
        assert!(svc
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .pending_prompt
            .is_some());

        svc.set_tab_host_approvals(&tab, true).unwrap();
        let mut reader = BufReader::new(peer);
        let mut line = String::new();
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            reader.read_line(&mut line),
        )
        .await
        .unwrap()
        .unwrap();
        let frame: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(frame["id"], serde_json::json!(21));
        assert_eq!(
            frame["result"],
            serde_json::json!({"selected":"native-yes"})
        );
    });
}

#[test]
fn pending_requests_cancelled_before_interrupt_and_prompts_resolved() {
    use codeterm_plugin::agent_runtime::{PendingRuntimeRequest, RuntimeClientBridges};
    use tokio::io::{AsyncBufReadExt, BufReader};
    crate::async_runtime::block_on(async {
        let source = r#"module.exports = {
            runtimePlan(ctx, op) {
                if (op.kind !== 'answer' || op.answer.kind !== 'cancel' || ctx.pendingRequest.requestId !== op.requestId) throw new Error('Expected exact pending cancellation');
                return {action:{kind:'reply',requestId:op.requestId,result:{kind:'success',value:{outcome:{outcome:'cancelled'}}}},state:null};
            },
            runtimeResponse() { return {kind:'complete',result:{kind:'done'}}; },
            runtimeReduce(ctx,state,frames) { return {state:null,events:[]}; }
        };"#;
        let (fixture, tab, peer, _cleanup) = engine::test_support::runtime_fixture_with(source);
        let session = engine::for_tab(&tab).unwrap();
        session.context.lock().client_bridges = Some(RuntimeClientBridges {
            fs_read: true,
            fs_write: true,
            terminal: true,
        });
        let process = session.process.lock().clone().unwrap();
        for request in [RpcId::Number(11), RpcId::String("opaque-id".into())] {
            let shown = prompt();
            session.prompts.lock().insert(
                request.clone(),
                engine::OutstandingRequest {
                    request: PendingRuntimeRequest {
                        request_id: request.clone(),
                        method: "session/request_permission".into(),
                        params: serde_json::json!({"sessionId":"own-thread"}),
                    },
                    prompt: Some(shown.clone()),
                    permission: None,
                    outlives_turn: false,
                },
            );
            publish(
                &fixture.service,
                &session,
                request,
                shown,
                PromptKind::Permission,
            );
        }
        assert!(fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .pending_prompt
            .is_some());
        cancel_pending(&fixture.service, &session, &process)
            .await
            .unwrap();
        assert!(session.prompts.lock().is_empty());
        assert!(fixture
            .service
            .mux
            .read()
            .get_tab(&tab)
            .unwrap()
            .pending_prompt
            .is_none());
        let mut reader = BufReader::new(peer);
        let mut ids = Vec::new();
        for _ in 0..2 {
            let mut line = String::new();
            reader.read_line(&mut line).await.unwrap();
            let frame: serde_json::Value = serde_json::from_str(&line).unwrap();
            assert_eq!(
                frame["result"],
                serde_json::json!({"outcome":{"outcome":"cancelled"}})
            );
            ids.push(frame["id"].clone());
        }
        assert!(ids.contains(&serde_json::json!(11)));
        assert!(ids.contains(&serde_json::json!("opaque-id")));
    });
}

const ANSWERING: &str = r#"module.exports = {
    runtimePlan(ctx, op) {
        return {action:{kind:'reply',requestId:op.requestId,result:{kind:'success',value:{text:op.answer.text}}},state:null};
    },
    runtimeResponse() { return {kind:'complete',result:{kind:'done'}}; },
    runtimeReduce() { return {state:null,events:[]}; }
};"#;

fn ask(svc: &ServiceContext, session: &Session, id: &str) -> RpcId {
    let which = serde_json::json!({"mode":"questions","message":"Which?","questions":[
        {"id":"q","question":"Which?","options":[{"label":"A","description":""},{"label":"B","description":""}]}]});
    ask_with(svc, session, id, which)
}

fn ask_with(
    svc: &ServiceContext,
    session: &Session,
    id: &str,
    elicitation: serde_json::Value,
) -> RpcId {
    let request = RpcId::String(id.into());
    let shown: PendingPrompt =
        serde_json::from_value(serde_json::json!({"question":"Which?","options":[]})).unwrap();
    session.prompts.lock().insert(
        request.clone(),
        engine::OutstandingRequest {
            request: codeterm_plugin::agent_runtime::PendingRuntimeRequest {
                request_id: request.clone(),
                method: "elicitation/create".into(),
                params: serde_json::json!({"threadId":"own-thread"}),
            },
            prompt: Some(shown.clone()),
            permission: None,
            outlives_turn: false,
        },
    );
    publish_with_detail(
        svc,
        session,
        request.clone(),
        shown,
        PromptKind::Structured,
        None,
        Some(elicitation),
    );
    request
}

#[test]
fn a_question_interrupts_once_and_only_after_the_person_leaves_its_tab() {
    use super::super::{prompt_notices::person_left, window_presence::tests::set};
    use codeterm_notification_core::contract::NotifyLevel;
    crate::async_runtime::block_on(async {
        let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture_with(ANSWERING);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        let open = || -> Vec<Option<NotifyLevel>> {
            let store = svc.notif.lock();
            store
                .list(false)
                .into_iter()
                .filter(|notice| notice.tab_id.as_deref() == Some(tab.as_str()) && !notice.resolved)
                .map(|notice| notice.level)
                .collect()
        };

        set(&tab, 1, Some(&tab));
        let answered = ask(svc, &session, "answered-in-front");
        assert_eq!(open(), [None], "the bell keeps it, nothing interrupts");
        resolve(svc, &session, &answered);
        let waiting = ask(svc, &session, "left-open");
        assert_eq!(open(), [None]);

        set(&tab, 2, None);
        person_left(svc, &tab)
            .expect("the open question interrupts")
            .join()
            .unwrap();
        assert_eq!(open(), [Some(NotifyLevel::ActionNeeded)]);
        assert!(person_left(svc, &tab).is_none(), "once");
        resolve(svc, &session, &waiting);
        assert!(open().is_empty());

        ask(svc, &session, "nobody-there");
        assert_eq!(open(), [Some(NotifyLevel::ActionNeeded)]);
    });
}

#[test]
fn a_question_whose_orchestrator_went_away_reaches_the_person() {
    crate::async_runtime::block_on(async {
        let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture_with(ANSWERING);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        let lead = {
            let mut mux = svc.mux.write();
            let workspace = mux.find_workspace_for_tab(&tab).unwrap();
            let lead = mux.create_tab(&workspace).unwrap();
            mux.get_tab_mut(&lead).unwrap().frozen = true;
            let asking = mux.get_tab_mut(&tab).unwrap();
            asking.audience = crate::multiplexer::types::TabAudience::Automation;
            asking.parent_tab_id = Some(lead.clone());
            lead
        };
        let told_person = || {
            let store = svc.notif.lock();
            store
                .list(false)
                .into_iter()
                .filter(|notice| notice.tab_id.as_deref() == Some(tab.as_str()) && !notice.resolved)
                .count()
        };
        ask(svc, &session, "asleep");
        assert_eq!(told_person(), 1, "a sleeping agent hears nothing");
        assert!(take_told(&lead).is_empty());

        let opened = {
            let prompts = PROMPTS.lock();
            let entry = prompts[&tab].front().unwrap();
            Arc::new(
                Opened::new(
                    &tab,
                    "Worker".into(),
                    entry.prompt.request_id.clone().unwrap(),
                    entry.prompt.clone(),
                    entry.identity(),
                    entry.detail.as_ref(),
                )
                .unwrap(),
            )
        };
        told(&opened, &lead);
        assert!(take_told("another").is_empty());
        assert_eq!(take_told(&lead).len(), 1);
        assert!(take_told(&lead).is_empty(), "once");
    });
}

#[test]
fn a_question_its_orchestrator_leaves_unanswered_reaches_the_person_once() {
    use super::super::prompt_notices::unanswered_by_agent;
    crate::async_runtime::block_on(async {
        let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture_with(ANSWERING);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        let notices = || {
            let store = svc.notif.lock();
            store
                .list(false)
                .into_iter()
                .filter(|notice| notice.tab_id.as_deref() == Some(tab.as_str()))
                .count()
        };
        let asked_agent = |id: &str| {
            let request = ask(svc, &session, id);
            let prompts = PROMPTS.lock();
            let entry = prompts[&tab].back().unwrap();
            let opened = Opened::new(
                &tab,
                "Worker".into(),
                entry.prompt.request_id.clone().unwrap(),
                entry.prompt.clone(),
                entry.identity(),
                entry.detail.as_ref(),
            );
            drop(prompts);
            let opened = Arc::new(opened.unwrap());
            told(&opened, "lead");
            (request, opened)
        };

        {
            // A hidden run tells nobody by itself, so every notice below comes from the limit.
            let mut mux = svc.mux.write();
            let asking = mux.get_tab_mut(&tab).unwrap();
            asking.audience = crate::multiplexer::types::TabAudience::Automation;
            asking.hidden = true;
        }
        let (request, answered) = asked_agent("answered");
        resolve(svc, &session, &request);
        unanswered_by_agent(svc, &answered);
        assert_eq!(notices(), 0, "an answered question tells nobody");

        let (_, waiting) = asked_agent("waiting");
        unanswered_by_agent(svc, &answered);
        assert_eq!(notices(), 0);
        for _ in 0..2 {
            unanswered_by_agent(svc, &waiting);
            assert_eq!(notices(), 1, "once");
        }
    });
}

#[test]
fn an_answer_is_bound_to_a_request_and_a_permission_must_name_it() {
    crate::async_runtime::block_on(async {
        let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture_with(ANSWERING);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        let question = ask(svc, &session, "question");
        let unnamed = svc.answered_request(&tab, None, None).unwrap();
        assert!(unnamed.asked == AskedFor::Answer && unnamed.refusal.is_none());
        assert!(unnamed.identity.is_some(), "bound to the one shown now");

        let permission = RpcId::String("permission".into());
        session.prompts.lock().insert(
            permission.clone(),
            engine::OutstandingRequest {
                request: codeterm_plugin::agent_runtime::PendingRuntimeRequest {
                    request_id: permission.clone(),
                    method: "permission/request".into(),
                    params: serde_json::json!({"threadId":"own-thread"}),
                },
                prompt: Some(prompt()),
                permission: None,
                outlives_turn: false,
            },
        );
        publish(svc, &session, permission, prompt(), PromptKind::Permission);
        resolve(svc, &session, &question);

        let unnamed = svc.answered_request(&tab, None, None).unwrap();
        let token = unnamed.identity.unwrap().request_id.unwrap();
        let key = super::super::prompt_notices::request_key(&token);
        assert_eq!(unnamed.asked, AskedFor::Permission);
        assert!(unnamed.refusal.unwrap().contains(&key));
        let named = svc.answered_request(&tab, Some(&key), None).unwrap();
        assert!(named.asked == AskedFor::Permission && named.refusal.is_none());
        assert!(svc.answered_request(&tab, Some("closed"), None).is_none());
    });
}

#[test]
fn a_password_is_asked_of_the_person_only_whichever_form_it_comes_in() {
    crate::async_runtime::block_on(async {
        for secret in [
            serde_json::json!({"mode":"questions","message":"Token?","questions":[
                {"id":"q","question":"Token?","secret":true,"options":[]}]}),
            serde_json::json!({"mode":"form","message":"Token?","fields":[
                {"name":"token","type":"string","format":"password"}]}),
        ] {
            let (fixture, tab, _peer, _cleanup) =
                engine::test_support::runtime_fixture_with(ANSWERING);
            let svc = &fixture.service;
            let session = engine::for_tab(&tab).unwrap();
            let plain = ask(svc, &session, "plain");
            let first = shown_identity(&tab).unwrap().request_id.unwrap();
            ask_with(svc, &session, "secret", secret);
            assert_eq!(svc.prompt_asks_for(&tab, Some(&first)), AskedFor::Answer);
            assert_eq!(svc.prompt_asks_for(&tab, None), AskedFor::Secret);
            resolve(svc, &session, &plain);
            let answered = svc.answered_request(&tab, None, None).unwrap();
            assert_eq!(answered.asked, AskedFor::Secret);
        }
    });
}

#[test]
fn a_request_nobody_can_answer_is_declined_and_leaves_nothing_open() {
    use tokio::io::{AsyncBufReadExt, BufReader};
    const DECLINING: &str = r#"module.exports = {
        runtimePlan(ctx, op) {
            return {action:{kind:'reply',requestId:op.requestId,result:{kind:'success',value:{kind:op.answer.kind}}},state:null};
        },
        runtimeResponse() { return {kind:'complete',result:{kind:'done'}}; },
        runtimeReduce() { return {state:null,events:[]}; }
    };"#;
    crate::async_runtime::block_on(async {
        let (fixture, tab, peer, _cleanup) = engine::test_support::runtime_fixture_with(DECLINING);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        ask(svc, &session, "unanswered");
        let token = shown_identity(&tab).unwrap().request_id.unwrap();
        decline_unanswered(svc, &tab, &token).await;
        assert!(!is_open(&tab, &token));
        let mut line = String::new();
        BufReader::new(peer).read_line(&mut line).await.unwrap();
        let frame: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(frame["result"], serde_json::json!({"kind":"cancel"}));
    });
}

#[test]
fn one_answer_closes_the_question_and_its_notification_and_a_late_one_is_refused() {
    use codeterm_notification_core::contract::NotificationAction;
    crate::async_runtime::block_on(async {
        let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture_with(ANSWERING);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        session.context.lock().active_turn_id = Some("elicitation-turn".into());
        ask(svc, &session, "question-1");
        let (notice, value, identity) = {
            let store = svc.notif.lock();
            let notice = store
                .list(false)
                .into_iter()
                .find(|notice| notice.tab_id.as_deref() == Some(tab.as_str()))
                .expect("the question reaches the person")
                .clone();
            let Some(NotificationAction::RespondPromptOption {
                value, identity, ..
            }) = notice.actions.as_ref().and_then(|actions| actions.get(1))
            else {
                panic!("the options are buttons: {:?}", notice.actions);
            };
            (notice.id.clone(), value.clone(), identity.clone())
        };

        let first = respond(svc, &tab, &value, Some(&identity))
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(first, RespondPromptOutcome::Structured));
        {
            let store = svc.notif.lock();
            let closed = store.notification(&notice).unwrap();
            assert!(closed.resolved);
            assert_eq!(
                closed.answer.as_ref().unwrap().answered.as_deref(),
                Some("B")
            );
        }
        let late = respond(svc, &tab, "1", Some(&identity))
            .await
            .unwrap()
            .unwrap();
        assert!(matches!(late, RespondPromptOutcome::StalePrompt));
        let rows = session.cache.lock().snapshot();
        let answered: Vec<_> = rows
            .iter()
            .filter(|row| row.id.starts_with("answered-question:"))
            .collect();
        assert_eq!(answered.len(), 1);
        assert_eq!(answered[0].tool_status.as_deref(), Some("completed"));
        assert_eq!(
            answered[0].tool_input.as_ref().unwrap()["questions"][0]["question"],
            "Which?"
        );
        assert_eq!(
            answered[0].tool_input.as_ref().unwrap()["answers"]["Which?"],
            "B"
        );
        let thread = session.context.lock().thread_id.clone().unwrap();
        let unrelated = codeterm_types::agent::chat_types::ChatMsg {
            id: "unrelated-native-question".into(),
            kind: "tool_call".into(),
            tool_flow_id: Some("elicitation-turn".into()),
            tool_status: Some("completed".into()),
            tool_input: Some(serde_json::json!({"questions":[{"question":"Unrelated?"}]})),
            ..Default::default()
        };
        let epoch = session.context.lock().epoch;
        super::super::subscriber::publish_host_rows(
            svc,
            &session,
            epoch,
            &thread,
            vec![unrelated],
            1,
        )
        .await
        .unwrap();
        ask_with(
            svc,
            &session,
            "question-2",
            serde_json::json!({"mode":"questions","message":"Where?","questions":[
                {"id":"where","question":"Where?","options":[{"label":"East"},{"label":"West"}]}
            ]}),
        );
        assert!(matches!(
            respond(svc, &tab, "1", None).await.unwrap().unwrap(),
            RespondPromptOutcome::Structured
        ));
        let stored = super::super::transcript::fallback_rows(&session.provider, &thread)
            .unwrap()
            .unwrap();
        let mut restored = model::ItemCache::default();
        restored.restore_transcript(stored);
        let rows = restored.snapshot();
        let answered: Vec<_> = rows
            .iter()
            .filter(|row| row.id.starts_with("answered-question:"))
            .collect();
        assert_eq!(answered.len(), 2);
        assert_ne!(answered[0].id, answered[1].id);
        assert_eq!(
            answered[0].tool_input.as_ref().unwrap()["answers"]["Which?"],
            "B"
        );
        assert_eq!(
            answered[1].tool_input.as_ref().unwrap()["questions"][0]["question"],
            "Where?"
        );
        assert_eq!(
            answered[1].tool_input.as_ref().unwrap()["answers"]["Where?"],
            "East"
        );
        assert_eq!(
            rows.iter()
                .filter(|row| row.id == "unrelated-native-question")
                .count(),
            1
        );
    });
}

#[test]
fn permission_publishes_single_notification_and_structured_question_stays_independent() {
    use codeterm_plugin::agent_runtime::PendingRuntimeRequest;
    crate::async_runtime::block_on(async {
        let source = r#"module.exports = {
            runtimePlan(ctx, op) {
                return {action:{kind:'reply',requestId:op.requestId,result:{kind:'success',value:{ok:true}}},state:null};
            },
            runtimeResponse() { return {kind:'complete',result:{kind:'done'}}; },
            runtimeReduce() { return {state:null,events:[]}; }
        };"#;
        let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture_with(source);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();

        // 1. Permission prompt emits one action_needed notification; resolving clears it.
        let perm_id = RpcId::String("perm-notif-1".into());
        let perm_prompt = prompt();
        session.prompts.lock().insert(
            perm_id.clone(),
            engine::OutstandingRequest {
                request: PendingRuntimeRequest {
                    request_id: perm_id.clone(),
                    method: "permission/request".into(),
                    params: serde_json::json!({"threadId":"own-thread"}),
                },
                prompt: Some(perm_prompt.clone()),
                permission: None,
                outlives_turn: false,
            },
        );
        let before_count = svc.notif.lock().list(false).len();
        publish_with_detail(
            svc,
            &session,
            perm_id.clone(),
            perm_prompt,
            PromptKind::Permission,
            Some(serde_json::json!([{"path":"a.ts"}])),
            None,
        );
        assert_eq!(svc.notif.lock().list(false).len(), before_count + 1);
        assert!(session.state.lock().pending_prompt_detail.is_some());

        // 2. Concurrent structured AskUserQuestion does NOT emit a permission notification
        //    and takes over pending_prompt_detail once head permission resolves.
        let q_id = RpcId::String("q-elic-2".into());
        let q_prompt: PendingPrompt = serde_json::from_value(serde_json::json!({
            "question": "Pick one?",
            "options": []
        }))
        .unwrap();
        session.prompts.lock().insert(
            q_id.clone(),
            engine::OutstandingRequest {
                request: PendingRuntimeRequest {
                    request_id: q_id.clone(),
                    method: "question/request".into(),
                    params: serde_json::json!({"threadId":"own-thread"}),
                },
                prompt: Some(q_prompt.clone()),
                permission: None,
                outlives_turn: false,
            },
        );
        publish_with_detail(
            svc,
            &session,
            q_id.clone(),
            q_prompt,
            PromptKind::Structured,
            None,
            Some(serde_json::json!({"mode":"questions","message":"Pick one?","questions":[]})),
        );
        assert_eq!(svc.notif.lock().list(false).len(), before_count + 1);

        resolve(svc, &session, &perm_id);
        let detail = session.state.lock().pending_prompt_detail.clone();
        assert_eq!(
            detail
                .as_ref()
                .and_then(|d| d.get("elicitation"))
                .and_then(|e| e.get("mode"))
                .and_then(|m| m.as_str()),
            Some("questions")
        );
        resolve(svc, &session, &q_id);
        assert!(session.state.lock().pending_prompt_detail.is_none());
    });
}

#[test]
fn the_end_of_a_turn_leaves_only_the_questions_of_background_work() {
    use codeterm_plugin::agent_runtime::PendingRuntimeRequest;
    crate::async_runtime::block_on(async {
        let source = r#"module.exports = {
            runtimePlan() { throw new Error('unused'); },
            runtimeResponse() { return {kind:'complete',result:{kind:'done'}}; },
            runtimeReduce(ctx,state,frames) { return {state:null,events:[]}; }
        };"#;
        let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture_with(source);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        let (main, background) = (RpcId::Number(1), RpcId::Number(2));
        for (request, outlives_turn) in [(&main, false), (&background, true)] {
            session.prompts.lock().insert(
                request.clone(),
                engine::OutstandingRequest {
                    request: PendingRuntimeRequest {
                        request_id: request.clone(),
                        method: "opaque".into(),
                        params: serde_json::json!({}),
                    },
                    prompt: Some(prompt()),
                    permission: None,
                    outlives_turn,
                },
            );
            publish(
                svc,
                &session,
                request.clone(),
                prompt(),
                PromptKind::Permission,
            );
        }
        let context = session.context.lock().clone();
        let shown = || {
            svc.mux
                .read()
                .get_tab(&tab)
                .unwrap()
                .pending_prompt
                .as_ref()
                .and_then(|prompt| prompt.request_id.clone())
        };
        assert_eq!(shown(), Some(request_token(&context, &main)));
        for _ in 0..2 {
            expire(svc, &session, &context);
            assert_eq!(shown(), Some(request_token(&context, &background)));
            let open = session.prompts.lock().keys().cloned().collect::<Vec<_>>();
            assert_eq!(open, vec![background.clone()]);
        }
    });
}

#[test]
fn answered_elicitation_never_stores_a_secret_or_a_cancelled_answer() {
    crate::async_runtime::block_on(async {
        let (fixture, tab, _peer, _cleanup) = engine::test_support::runtime_fixture_with(ANSWERING);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        ask_with(
            svc,
            &session,
            "secret",
            serde_json::json!({"mode":"questions","message":"Token?","questions":[
                {"id":"token","question":"Token?","secret":true,"options":[]}
            ]}),
        );
        let reply = r#"{"action":"answer","answers":{"token":"opaque-secret-value"}}"#;
        assert!(matches!(
            respond(svc, &tab, reply, None).await.unwrap().unwrap(),
            RespondPromptOutcome::Structured
        ));
        let rows = session.cache.lock().snapshot();
        let answered = rows
            .iter()
            .find(|row| row.id.starts_with("answered-question:"))
            .unwrap();
        assert_eq!(
            answered.tool_input.as_ref().unwrap()["answers"]["Token?"],
            "Hidden answer"
        );
        assert!(!serde_json::to_string(&rows)
            .unwrap()
            .contains("opaque-secret-value"));
        ask_with(
            svc,
            &session,
            "form",
            serde_json::json!({"mode":"form","message":"Configure target","fields":[
                {"name":"retries","title":"Retries","type":"integer"},
                {"name":"password","title":"Token","type":"string","format":"password"}
            ]}),
        );
        let reply =
            r#"{"action":"accept","content":{"retries":3,"password":"opaque-form-secret"}}"#;
        assert!(matches!(
            respond(svc, &tab, reply, None).await.unwrap().unwrap(),
            RespondPromptOutcome::Structured
        ));
        let rows = session.cache.lock().snapshot();
        let form = rows
            .iter()
            .filter(|row| row.id.starts_with("answered-question:"))
            .last()
            .unwrap();
        assert_eq!(
            form.tool_input.as_ref().unwrap()["answers"]["Configure target · Retries"],
            "3"
        );
        assert_eq!(
            form.tool_input.as_ref().unwrap()["answers"]["Configure target · Token"],
            "Hidden answer"
        );
        assert!(!serde_json::to_string(&rows)
            .unwrap()
            .contains("opaque-form-secret"));
        let context = session.context.lock().clone();
        let detail = serde_json::json!({"elicitation":{"mode":"questions","questions":[{"id":"q","question":"Which?"}]}});
        answered::record(
            svc,
            &session,
            &context,
            &RpcId::String("cancelled".into()),
            Some(&detail),
            r#"{"action":"cancel"}"#,
        )
        .await
        .unwrap();
        assert_eq!(
            session
                .cache
                .lock()
                .snapshot()
                .iter()
                .filter(|row| row.id.starts_with("answered-question:"))
                .count(),
            2
        );
    });
}

#[test]
fn native_question_call_prompt_answer_result_and_reload_keep_one_provider_row() {
    use codeterm_types::agent::chat_types::ChatMsg;
    use tokio::io::AsyncBufReadExt;
    crate::async_runtime::block_on(async {
        let (fixture, tab, peer, _cleanup) = engine::test_support::runtime_fixture_with(ANSWERING);
        let svc = &fixture.service;
        let session = engine::for_tab(&tab).unwrap();
        session.context.lock().active_turn_id = Some("native-turn".into());
        let context = session.context.lock().clone();
        let thread = context.thread_id.clone().unwrap();
        let input = serde_json::json!({"questions":[{"question":"Which?","options":[{"label":"A"},{"label":"B"}]}]});
        let mut row = ChatMsg {
            id: "native-question".into(),
            kind: "tool_call".into(),
            tool_id: Some("native-question".into()),
            tool_name: Some("AskUserQuestion".into()),
            tool_flow_id: Some("native-turn".into()),
            tool_status: Some("running".into()),
            tool_input: Some(input),
            ..Default::default()
        };
        super::super::subscriber::publish_host_rows(
            svc,
            &session,
            context.epoch,
            &thread,
            vec![row.clone()],
            1,
        )
        .await
        .unwrap();
        let request = ask(svc, &session, "native-prompt");
        {
            let mut pending = session.prompts.lock();
            let pending = pending.get_mut(&request).unwrap();
            pending.request.method = "question/request".into();
            pending.request.params["toolUseId"] = "native-question".into();
        }
        assert!(matches!(
            respond(svc, &tab, "2", None).await.unwrap().unwrap(),
            RespondPromptOutcome::Structured
        ));
        let mut peer = tokio::io::BufReader::new(peer);
        let mut line = String::new();
        tokio::time::timeout(std::time::Duration::from_secs(5), peer.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        let reply: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(reply["id"], "native-prompt");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(reply["result"]["text"].as_str().unwrap())
                .unwrap(),
            serde_json::json!({"action":"answer","answers":{"q":"B"}})
        );
        assert_eq!(session.cache.lock().snapshot().len(), 1);
        row.tool_status = Some("completed".into());
        row.tool_result = Some(r#""Which?"="B""#.into());
        super::super::subscriber::publish_host_rows(
            svc,
            &session,
            context.epoch,
            &thread,
            vec![row],
            2,
        )
        .await
        .unwrap();
        engine::persist_transcript(&session).await;
        let stored = super::super::transcript::fallback_rows(&session.provider, &thread)
            .unwrap()
            .unwrap();
        let mut restored = model::ItemCache::default();
        restored.restore_transcript(stored);
        let rows = restored.snapshot();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "native-question");
        assert_eq!(rows[0].tool_status.as_deref(), Some("completed"));
        assert_eq!(rows[0].tool_result.as_deref(), Some(r#""Which?"="B""#));
        assert!(!rows
            .iter()
            .any(|row| row.id.starts_with("answered-question:")));
    });
}
