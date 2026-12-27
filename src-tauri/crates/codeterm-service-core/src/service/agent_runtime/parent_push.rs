//! Tells a task Worker's parent when a runtime turn leaves the task stalled.

use super::engine::{self, Session};
use super::events::RuntimeEvent;
use super::model::RuntimePhase;
use super::turn_end::{self, ProviderStop, TurnEndFacts, TurnEndNotice};
use crate::service::message_gateway::{DeliveryClass, MessageBody, MessageOrigin, OutboundMessage};
use crate::service::messenger::MessageEnvelope;
use crate::service::provider_signals::incident::{parent_target, plan_owner_target};
use crate::service::ServiceContext;
use codeterm_plugin::agent_runtime::{
    RuntimeErrorSignal, RuntimeRetryableErrorKind, RuntimeTurnState,
};
use codeterm_types::agent::AgentRole;
use std::sync::Arc;

#[derive(Default)]
struct QuotaTurns {
    turns: parking_lot::Mutex<Vec<String>>,
    causes: parking_lot::Mutex<Vec<String>>,
}

#[derive(Clone, Copy)]
enum Kind {
    Quota { resets_at_ms: Option<u64> },
    IdleWithoutReport,
}

pub(super) struct Stall {
    kind: Kind,
    epoch: u64,
    turn: String,
    completions_before: u64,
    sent_to: Vec<String>,
}

pub(super) struct Authority {
    plan: String,
    task: String,
    attempt: String,
    parent: Option<String>,
    title: String,
    profile: Option<String>,
}

/// Reads the event before its completion is recorded; only in-memory lookups.
pub(super) fn candidate(
    svc: &ServiceContext,
    session: &Session,
    event: &RuntimeEvent,
) -> Option<Stall> {
    if matches!(session.state.lock().phase, RuntimePhase::Loading) {
        return None;
    }
    let context = session.context.lock().clone();
    let owned = |thread: &str| context.thread_id.as_deref() == Some(thread);
    // Any turn end closes the window of messages sent during that turn.
    let sent_to = match event {
        RuntimeEvent::TurnUpdated {
            thread_id,
            state: RuntimeTurnState::Idle,
            ..
        } if owned(thread_id) => svc.gateway.take_turn_sends(&context.tab_id),
        _ => Vec::new(),
    };
    let (kind, turn) = match event {
        RuntimeEvent::ItemUpdated { thread_id, item }
            if owned(thread_id) && item.system_subtype.as_deref() == Some("api_error") =>
        {
            let signal: RuntimeErrorSignal =
                serde_json::from_value(item.tool_input.clone()?).ok()?;
            // Account limits belong to the account rotation owner, which may recover on its own.
            if signal.retryable
                || signal.account_limit.is_some()
                || signal.retryable_kind != Some(RuntimeRetryableErrorKind::RateLimitedUntil)
            {
                return None;
            }
            let kind = Kind::Quota {
                resets_at_ms: signal.retry_at_ms,
            };
            (kind, item.tool_flow_id.clone()?)
        }
        RuntimeEvent::TurnUpdated {
            thread_id,
            turn_id: Some(turn),
            state: RuntimeTurnState::Idle,
            detail: None,
            ..
        } if owned(thread_id) => (Kind::IdleWithoutReport, turn.clone()),
        _ => return None,
    };
    if context.active_turn_id.as_deref() != Some(turn.as_str()) {
        return None;
    }
    let completions_before = {
        let completions = session.completions.lock();
        if completions.contains(context.thread_id.as_deref()?, &turn) {
            return None;
        }
        completions.sequence()
    };
    let quota_turns = svc.ext_or_init::<QuotaTurns>(QuotaTurns::default);
    let key = format!("{}:{}:{turn}", context.tab_id, context.binding_nonce);
    match kind {
        Kind::Quota { resets_at_ms } => {
            codeterm_provider_signals::admit_key(&mut quota_turns.turns.lock(), &key);
            let cause = format!(
                "{}:{}:{}",
                context.tab_id,
                context.binding_nonce,
                quota_cause(resets_at_ms, &turn)
            );
            if !codeterm_provider_signals::admit_key(&mut quota_turns.causes.lock(), &cause) {
                return None;
            }
        }
        Kind::IdleWithoutReport => {
            if quota_turns.turns.lock().contains(&key) {
                return None;
            }
        }
    }
    Some(Stall {
        kind,
        epoch: context.epoch,
        turn,
        completions_before,
        sent_to,
    })
}

/// A limit without a reset time cannot be told apart from the next one, so it stays per turn.
fn quota_cause(resets_at_ms: Option<u64>, turn: &str) -> String {
    match resets_at_ms {
        Some(at) => format!("quota:{at}"),
        None => format!("quota-turn:{turn}"),
    }
}

/// Plan reads and delivery run off the runtime event path.
pub(super) fn dispatch(svc: &ServiceContext, session: &Arc<Session>, stall: Stall) {
    if svc
        .mux
        .read()
        .get_tab(&session.context.lock().tab_id)
        .is_none_or(|tab| tab.role != Some(AgentRole::Worker) || tab.task_binding.is_none())
    {
        return;
    }
    let svc = svc.clone();
    let session = Arc::clone(session);
    std::thread::spawn(move || deliver(&svc, &session, &stall));
}

/// `None` once the report, a question, a newer turn or a rebinding supersedes the stall.
pub(super) fn authority(
    svc: &ServiceContext,
    session: &Session,
    stall: &Stall,
) -> Option<Authority> {
    engine::validate_binding(svc, session).ok()?;
    let context = session.context.lock().clone();
    let thread = context.thread_id.as_deref()?;
    if context.epoch != stall.epoch
        || context
            .active_turn_id
            .as_ref()
            .is_some_and(|turn| *turn != stall.turn)
    {
        return None;
    }
    {
        let completions = session.completions.lock();
        // One turn may record its completion more than once; only a later turn supersedes.
        let settled = completions.sequence() == stall.completions_before
            || completions.latest_is(thread, &stall.turn);
        if !settled {
            return None;
        }
    }
    let idle = matches!(stall.kind, Kind::IdleWithoutReport);
    let prompted = !session.prompts.lock().is_empty();
    let (plan, task, tab_id, parent, title, profile, background, waiting, has_checklist) = {
        let mux = svc.mux.read();
        let tab = mux.get_tab(&context.tab_id)?;
        let waiting = tab.pending_prompt.is_some()
            || tab.pending_delivery.is_some()
            || tab
                .agent_runtime_questions
                .as_ref()
                .and_then(|value| value.as_array())
                .is_some_and(|questions| !questions.is_empty());
        if tab.role != Some(AgentRole::Worker) {
            return None;
        }
        let binding = tab.task_binding.as_ref()?;
        (
            binding.plan_id.clone()?,
            binding.task_id.clone()?,
            context.tab_id.clone(),
            tab.parent_tab_id.clone(),
            tab.title.clone(),
            tab.agent_runtime_config
                .as_ref()
                .and_then(|config| config.get("launchProfile")?.as_str().map(str::to_string)),
            !context.active_turns.is_empty()
                || crate::service::background_work::has_active_for_tab(tab),
            waiting,
            tab.has_checklist,
        )
    };
    let declared_wait =
        idle && has_checklist && svc.tab_todo_declared_wait_blocking(&tab_id).is_some();
    let messaged_parent = !stall.sent_to.is_empty() && {
        let owner = match plan_owner_target(svc, Some(&plan)) {
            Ok(owner) => owner,
            Err(error) => {
                log::warn!("[runtime-stall] owner routing read failed tab={tab_id}: {error}");
                return None;
            }
        };
        stall
            .sent_to
            .iter()
            .any(|target| Some(target) == parent.as_ref() || Some(target) == owner.as_ref())
    };
    let notice = turn_end::decide(TurnEndFacts {
        // The binding was validated above and only a clean or quota turn reaches here.
        provider_alive: true,
        ended_normally: idle,
        background_work: background,
        declared_wait,
        messaged_parent,
        question_pending: prompted || waiting,
        stop: match stall.kind {
            Kind::Quota { resets_at_ms } => Some(ProviderStop::Quota { resets_at_ms }),
            Kind::IdleWithoutReport => None,
        },
    });
    if notice == TurnEndNotice::Silent {
        return None;
    }
    let read = svc
        .plan_store
        .reminder_read_snapshot(crate::service::heartbeat_gate::scrubbed)
        .and_then(|snapshot| snapshot.admission(&plan))
        .and_then(|read| {
            read.map(|read| read.with_worker_gate_facts(&task))
                .transpose()
        });
    let read = match read {
        Ok(read) => read?,
        Err(error) => {
            log::warn!("[runtime-stall] plan read failed tab={tab_id}: {error}");
            return None;
        }
    };
    let row = read.tasks.iter().find(|row| row.id == task)?;
    if row.status != crate::plan::TaskStatus::InProgress || (idle && row.held) {
        return None;
    }
    let attempt = row.attempts.iter().find(|attempt| {
        !attempt.closed
            && attempt.executor_tab_id == tab_id
            && attempt
                .session_binding_nonce
                .as_ref()
                .is_none_or(|nonce| *nonce == context.binding_nonce)
    })?;
    if attempt.report_id.is_some() {
        return None;
    }
    Some(Authority {
        attempt: attempt.id.clone(),
        plan,
        task,
        parent,
        title,
        profile,
    })
}

fn deliver(svc: &ServiceContext, session: &Session, stall: &Stall) {
    let Some(found) = authority(svc, session, stall) else {
        return;
    };
    let tab_id = session.context.lock().tab_id.clone();
    let owner = match plan_owner_target(svc, Some(&found.plan)) {
        Ok(owner) => owner,
        Err(error) => {
            log::warn!("[runtime-stall] owner routing read failed tab={tab_id}: {error}");
            return;
        }
    };
    let Some(target) = parent_target(true, found.parent.clone(), owner, &tab_id) else {
        return;
    };
    let Authority {
        plan,
        task,
        attempt,
        title,
        profile,
        ..
    } = &found;
    let identity = format!(
        "Tab {title} ({tab_id}), plan {plan}, task {task}, attempt {attempt}, provider {}, profile {}",
        session.provider,
        profile.as_deref().unwrap_or("none"),
    );
    let respawn = format!(
        "domios plan task respawn {plan} {task} --attempt {attempt} --provider <OTHER_PROVIDER>"
    );
    let (topic, heading, body) = match stall.kind {
        Kind::Quota { resets_at_ms } => {
            let reset = resets_at_ms
                .and_then(|at| chrono::DateTime::from_timestamp_millis(i64::try_from(at).ok()?))
                .map(|at| at.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
                .unwrap_or_else(|| "unknown".into());
            (
                "provider-access-lost",
                "provider access lost",
                format!("{identity}: provider quota exhausted, resets at {reset}. Work is blocked. Respawn on another provider: {respawn}"),
            )
        }
        Kind::IdleWithoutReport => (
            "worker-idle-without-report",
            "worker idle without report",
            format!("{identity}: the turn completed with no report or question. Ask for the report with domios send --tab {tab_id}, or respawn: {respawn}"),
        ),
    };
    let id = svc.log_system_notice(heading.into(), Some(body.clone()), Some("error"));
    if authority(svc, session, stall).is_none_or(|now| now.attempt != found.attempt) {
        log::debug!("[runtime-stall] superseded before delivery tab={tab_id}");
        return;
    }
    svc.events.publish_generic(
        topic,
        serde_json::json!({"tab_id":tab_id,"plan_id":plan,"task_id":task,"attempt_id":attempt,"provider":session.provider,"notification_id":id,"target":target}),
    );
    let result = svc.gateway.submit(
        svc,
        OutboundMessage {
            target,
            body: MessageBody::Text {
                body: format!("[{heading}] {body}"),
            },
            envelope: Some(MessageEnvelope::codeterm_reminder(topic)),
            class: DeliveryClass::SystemNotice,
            origin: MessageOrigin::System,
            idempotency_key: Some(match stall.kind {
                Kind::Quota { resets_at_ms } => {
                    format!(
                        "{topic}:{attempt}:{}",
                        quota_cause(resets_at_ms, &stall.turn)
                    )
                }
                Kind::IdleWithoutReport => format!("{topic}:{attempt}:{}", stall.turn),
            }),
        },
    );
    if let Err(error) = result {
        log::warn!("[runtime-stall] parent route failed tab={tab_id}: {error:?}");
    }
}
