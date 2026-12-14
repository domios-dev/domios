//! Native/JS parity for stopping and steering Codex inline `/review` across
//! all three lifecycle phases: before the inner review sub-turn starts, during
//! the inner sub-turn, and after the inner sub-turn ends before the outer review
//! turn completes, plus the single expected-active-turn retry guard.

use super::*;
use crate::agent_runtime::{
    validate_runtime_plan, validate_runtime_reduction, validate_runtime_step, AgentRuntimeEvent,
    RpcFailure, RpcReply, RuntimeAction, RuntimeActiveTurn, RuntimeCallTarget, RuntimeContext,
    RuntimeFrame, RuntimeOperation, RuntimeStep, TurnInput,
};
use serde_json::{json, Value};

fn review_context(control_turn_id: Option<&str>) -> RuntimeContext {
    RuntimeContext {
        epoch: 1,
        tab_id: "tab".into(),
        binding_nonce: "nonce".into(),
        cwd: "/work".into(),
        host_version: "1".into(),
        thread_id: Some("root".into()),
        active_turn_id: Some("r".into()),
        active_turns: vec![RuntimeActiveTurn {
            thread_id: "root".into(),
            turn_id: "r".into(),
            parent_thread_id: None,
            control_turn_id: control_turn_id.map(str::to_owned),
        }],
        ..Default::default()
    }
}

fn apply_control_events(ctx: &mut RuntimeContext, events: &[AgentRuntimeEvent]) {
    for event in events {
        if let AgentRuntimeEvent::ControlTurn {
            thread_id,
            turn_id,
            control_turn_id,
        } = event
        {
            if let Some(active) = ctx
                .active_turns
                .iter_mut()
                .find(|turn| &turn.thread_id == thread_id && &turn.turn_id == turn_id)
            {
                active.control_turn_id = control_turn_id.clone();
            }
        }
    }
}

#[tokio::test]
async fn codex_review_stop_addresses_inner_turn_only_while_active_and_retries_once() {
    if require_plugins().is_none() {
        return;
    }
    let provider = codex();
    let cap = provider.agent_runtime().expect("codex runtime capability");
    let mut ctx = review_context(None);
    let mut state = Value::Null;
    let interrupt = RuntimeOperation::Interrupt {
        thread_id: "root".into(),
        active_turn_id: Some("r".into()),
    };

    // 1. Before inner sub-turn starts: Stop targets outer turn "r".
    let entered = RuntimeFrame::Notification {
        method: "item/completed".into(),
        params: json!({
            "threadId": "root",
            "turnId": "r",
            "item": { "type": "enteredReviewMode", "id": "in", "review": "current changes" }
        }),
    };
    let reduced = provider
        .runtime_reduce(&ctx, &state, &[entered])
        .await
        .expect("reduce enteredReviewMode");
    validate_runtime_reduction(&ctx, &reduced).expect("valid enteredReviewMode reduction");
    state = reduced.state;
    apply_control_events(&mut ctx, &reduced.events);
    assert_eq!(ctx.active_turns[0].control_turn_id, None);

    let before_plan = provider
        .runtime_plan(&ctx, &interrupt)
        .await
        .expect("plan stop before inner turn");
    validate_runtime_plan(&cap, &ctx, &interrupt, &before_plan)
        .expect("valid stop plan before inner turn");
    match &before_plan.action {
        RuntimeAction::Request { call } => {
            assert_eq!(call.method, "turn/interrupt");
            assert_eq!(call.params, json!({ "threadId": "root", "turnId": "r" }));
            assert_eq!(
                call.target,
                Some(RuntimeCallTarget {
                    thread_id: "root".into(),
                    turn_id: Some("r".into()),
                })
            );
        }
        other => panic!("expected request action, got {other:?}"),
    }

    // 2. During inner sub-turn: outer identity stays "r", Stop and steer address "r-sub".
    let sub_started = RuntimeFrame::Notification {
        method: "turn/started".into(),
        params: json!({
            "threadId": "root",
            "turn": { "id": "r-sub", "clientTurnId": null, "rootTurnId": "r", "items": [], "status": "inProgress", "error": null }
        }),
    };
    let reduced = provider
        .runtime_reduce(&ctx, &state, &[sub_started.clone()])
        .await
        .expect("reduce sub-turn start");
    validate_runtime_reduction(&ctx, &reduced).expect("valid sub-turn start reduction");
    assert_eq!(
        reduced.events,
        vec![AgentRuntimeEvent::ControlTurn {
            thread_id: "root".into(),
            turn_id: "r".into(),
            control_turn_id: Some("r-sub".into()),
        }]
    );
    state = reduced.state;
    apply_control_events(&mut ctx, &reduced.events);
    assert_eq!(ctx.active_turn_id.as_deref(), Some("r"));
    assert_eq!(ctx.active_turns[0].turn_id, "r");
    assert_eq!(ctx.active_turns[0].control_turn_id.as_deref(), Some("r-sub"));

    let during_plan = provider
        .runtime_plan(&ctx, &interrupt)
        .await
        .expect("plan stop during inner turn");
    validate_runtime_plan(&cap, &ctx, &interrupt, &during_plan)
        .expect("valid stop plan during inner turn");
    match &during_plan.action {
        RuntimeAction::Request { call } => {
            assert_eq!(call.method, "turn/interrupt");
            assert_eq!(call.params, json!({ "threadId": "root", "turnId": "r-sub" }));
            assert_eq!(
                call.target,
                Some(RuntimeCallTarget {
                    thread_id: "root".into(),
                    turn_id: Some("r".into()),
                })
            );
        }
        other => panic!("expected request action, got {other:?}"),
    }

    let submit = RuntimeOperation::SubmitTurn {
        thread_id: "root".into(),
        active_turn_id: Some("r".into()),
        send_id: "send-during-review".into(),
        input: TurnInput {
            text: "hi".into(),
            attachments: vec![],
        },
        settings: Default::default(),
    };
    let steer_plan = provider
        .runtime_plan(&ctx, &submit)
        .await
        .expect("plan steer during inner turn");
    validate_runtime_plan(&cap, &ctx, &submit, &steer_plan)
        .expect("valid steer plan during inner turn");
    match &steer_plan.action {
        RuntimeAction::Request { call } => {
            assert_eq!(call.method, "turn/steer");
            assert_eq!(call.params["expectedTurnId"], "r-sub");
        }
        other => panic!("expected steer request, got {other:?}"),
    }

    // 3. After inner sub-turn ends before outer completes: inner id is forgotten and Stop targets "r".
    let sub_completed = RuntimeFrame::Notification {
        method: "turn/completed".into(),
        params: json!({
            "threadId": "root",
            "turn": { "id": "r-sub", "rootTurnId": "r", "status": "completed", "items": [], "error": null }
        }),
    };
    let reduced = provider
        .runtime_reduce(&ctx, &state, &[sub_completed])
        .await
        .expect("reduce sub-turn end");
    validate_runtime_reduction(&ctx, &reduced).expect("valid sub-turn end reduction");
    assert_eq!(
        reduced.events,
        vec![AgentRuntimeEvent::ControlTurn {
            thread_id: "root".into(),
            turn_id: "r".into(),
            control_turn_id: None,
        }]
    );
    apply_control_events(&mut ctx, &reduced.events);
    assert_eq!(ctx.active_turns[0].control_turn_id, None);

    let after_plan = provider
        .runtime_plan(&ctx, &interrupt)
        .await
        .expect("plan stop after inner turn ended");
    validate_runtime_plan(&cap, &ctx, &interrupt, &after_plan)
        .expect("valid stop plan after inner turn ended");
    match &after_plan.action {
        RuntimeAction::Request { call } => {
            assert_eq!(call.method, "turn/interrupt");
            assert_eq!(call.params, json!({ "threadId": "root", "turnId": "r" }));
            assert_eq!(
                call.target,
                Some(RuntimeCallTarget {
                    thread_id: "root".into(),
                    turn_id: Some("r".into()),
                })
            );
        }
        other => panic!("expected request action, got {other:?}"),
    }

    // 4. Expected-active-turn mismatch retries once with Codex's named turn id, never twice.
    let stale_ctx = review_context(None);
    let initial = provider
        .runtime_plan(&stale_ctx, &interrupt)
        .await
        .expect("plan initial stop");
    let first_error = RpcReply::Error {
        error: RpcFailure {
            code: -32600,
            message: "expected active turn id r but found r-sub".into(),
            data: None,
        },
    };
    let retry_step = provider
        .runtime_response(&stale_ctx, &interrupt, &initial.state, &first_error)
        .await
        .expect("retry response");
    validate_runtime_step(&cap, &stale_ctx, &interrupt, &first_error, &retry_step)
        .expect("valid single retry step");
    let retry_plan = match retry_step {
        RuntimeStep::Continue { plan, .. } => plan,
        other => panic!("expected retry continue step, got {other:?}"),
    };
    match &retry_plan.action {
        RuntimeAction::Request { call } => {
            assert_eq!(call.method, "turn/interrupt");
            assert_eq!(call.params, json!({ "threadId": "root", "turnId": "r-sub" }));
            assert_eq!(
                call.target,
                Some(RuntimeCallTarget {
                    thread_id: "root".into(),
                    turn_id: Some("r".into()),
                })
            );
        }
        other => panic!("expected retry request, got {other:?}"),
    }
    let second_error = RpcReply::Error {
        error: RpcFailure {
            code: -32600,
            message: "expected active turn id r-sub but found r-sub-2".into(),
            data: None,
        },
    };
    let second_step = provider
        .runtime_response(&stale_ctx, &interrupt, &retry_plan.state, &second_error)
        .await
        .expect("second mismatch refuses");
    validate_runtime_step(&cap, &stale_ctx, &interrupt, &second_error, &second_step)
        .expect("valid refusal step");
    assert!(matches!(second_step, RuntimeStep::Refused { .. }));
}
