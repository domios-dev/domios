use super::{
    book::{Book, Phase},
    engine, ServiceContext, Session,
};
use crate::service::agent_runtime::process::Process;
use codeterm_types::agent::chat_types::ChatMsg;
use std::sync::{Arc, Weak};
use tokio::time::Instant;

#[derive(Default)]
pub(super) struct Owner {
    pub book: Book,
    process: Option<Weak<Process>>,
    observer_epoch: Option<u64>,
}

pub(super) fn now() -> u64 {
    chrono::Utc::now().timestamp_millis().max(0) as u64
}

fn publish(
    svc: &ServiceContext,
    session: &Session,
    context: &codeterm_plugin::agent_runtime::RuntimeContext,
    rows: Vec<ChatMsg>,
) {
    let epoch = context.epoch;
    let Some(thread) = context.thread_id.as_deref() else {
        return;
    };
    for mut row in rows {
        if row
            .tool_input
            .as_ref()
            .and_then(|input| input["epoch"].as_u64())
            != Some(epoch)
        {
            continue;
        }
        if let Some(input) = row
            .tool_input
            .as_mut()
            .and_then(serde_json::Value::as_object_mut)
        {
            input.insert("owner".into(), serde_json::json!({"epoch": epoch, "bindingNonce": context.binding_nonce, "threadId": thread}));
        }
        let (row, cursor) = {
            let mut cache = session.cache.lock();
            let row = cache.reconcile_live(row, now());
            let cursor = cache.items_cursor_for(&row);
            (row, cursor)
        };
        crate::service::agent_runtime::events::fold(
            &mut session.maps.lock(),
            epoch,
            &crate::service::agent_runtime::events::RuntimeEvent::ItemUpdated {
                thread_id: thread.into(),
                item: row.clone(),
            },
        );
        crate::service::tab_chat::structured_sink::emit_chat_msgs(
            svc.ui.as_ref(),
            &context.tab_id,
            &[row],
            Some(&cursor),
            Some(thread),
            Some(&context.binding_nonce),
        );
    }
}

fn ensure_process(session: &Session) -> Option<Arc<Process>> {
    let process = session.process.lock().clone()?;
    let mut compaction = session.compaction.lock();
    let owner = &mut compaction.presentation;
    let weak = Arc::downgrade(&process);
    if owner
        .process
        .as_ref()
        .is_none_or(|old| !Weak::ptr_eq(old, &weak))
    {
        owner.book = Book::default();
        owner.observer_epoch = None;
        owner.process = Some(weak);
    }
    Some(process)
}

fn change(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    update: impl FnOnce(&mut Book) -> Vec<ChatMsg>,
) {
    let context = session.context.lock().clone();
    if context.epoch != epoch || engine::validate_binding(svc, session).is_err() {
        return;
    }
    let mut compaction = session.compaction.lock();
    let rows = update(&mut compaction.presentation.book);
    if rows.is_empty() {
        return;
    }
    publish(svc, session, &context, rows);
    drop(compaction);
    session.control_changes.send_replace(());
}

pub(super) fn start(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    generation: u64,
    turn: Option<String>,
    operation_id: Option<&str>,
) {
    let Some(process) = ensure_process(session) else {
        return;
    };
    change(svc, session, epoch, |book| {
        book.begin(epoch, generation, turn, operation_id, now(), Instant::now())
    });
    observe(svc, session, epoch, process);
}

pub(super) fn native_started(
    svc: &ServiceContext,
    session: &Arc<Session>,
    epoch: u64,
    item: &ChatMsg,
) -> bool {
    if item.kind != "system" || item.system_subtype.as_deref() != Some("compaction_started") {
        return false;
    }
    let Some(id) = item
        .tool_input
        .as_ref()
        .and_then(|input| input["nativeId"].as_str())
        .filter(|id| !id.is_empty())
    else {
        return false;
    };
    let Some(process) = ensure_process(session) else {
        return true;
    };
    change(svc, session, epoch, |book| {
        book.native_started(epoch, id, item.tool_flow_id.clone(), now(), Instant::now())
    });
    observe(svc, session, epoch, process);
    true
}

pub(super) fn settle(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    generation: Option<u64>,
    phase: Phase,
) {
    change(svc, session, epoch, |book| {
        book.settle_generation(epoch, generation, phase, now())
    });
}

pub(super) fn ended(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    turn: Option<&str>,
    phase: Phase,
) {
    change(svc, session, epoch, |book| {
        book.settle_turn(epoch, turn, phase, now())
    });
}

pub(super) fn settle_operation(
    svc: &ServiceContext,
    session: &Session,
    epoch: u64,
    id: &str,
    phase: Phase,
) {
    change(svc, session, epoch, |book| {
        book.settle_operation(epoch, id, phase, now())
    });
}

pub(super) fn complete(svc: &ServiceContext, session: &Session, epoch: u64, item: &str) {
    change(svc, session, epoch, |book| {
        book.complete(epoch, item, now())
    });
}

pub(super) fn live_row(session: &Session, id: &str, epoch: u64) -> Option<ChatMsg> {
    let process = session.process.lock().clone()?;
    if process.ended.borrow().is_some() {
        return None;
    }
    let compaction = session.compaction.lock();
    let owner = &compaction.presentation;
    if !owner
        .process
        .as_ref()
        .is_some_and(|p| Weak::ptr_eq(p, &Arc::downgrade(&process)))
    {
        return None;
    }
    let row = owner.book.live_row(id, epoch)?;
    Some(session.cache.lock().get(id).cloned().unwrap_or(row))
}

fn observe(svc: &ServiceContext, session: &Arc<Session>, epoch: u64, process: Arc<Process>) {
    {
        let mut state = session.compaction.lock();
        if state.presentation.observer_epoch == Some(epoch) {
            return;
        }
        state.presentation.observer_epoch = Some(epoch);
    }
    let svc = svc.clone();
    let session = Arc::clone(session);
    let mut changes = session.control_changes.subscribe();
    let mut ended = process.ended.clone();
    drop(crate::async_runtime::spawn(async move {
        loop {
            let current_epoch = session.context.lock().epoch;
            let same_process = session
                .process
                .lock()
                .as_ref()
                .is_some_and(|p| Arc::ptr_eq(p, &process));
            if current_epoch != epoch || !same_process {
                break;
            }
            if ended.borrow().is_some() {
                settle(&svc, &session, epoch, None, Phase::Unknown);
                break;
            }
            let deadline = {
                let mut state = session.compaction.lock();
                let owner = &mut state.presentation;
                match owner.book.deadline(epoch) {
                    Some(deadline) => deadline,
                    None => {
                        owner.observer_epoch = None;
                        return;
                    }
                }
            };
            tokio::select! {
                _ = tokio::time::sleep_until(deadline) => {
                    change(&svc, &session, epoch, |book| book.expire(epoch, Instant::now(), now()));
                },
                result = changes.changed() => { if result.is_err() { break; } },
                result = ended.changed() => { if result.is_err() { settle(&svc, &session, epoch, None, Phase::Unknown); break; } },
            }
        }
        let mut state = session.compaction.lock();
        let owner = &mut state.presentation;
        if owner.observer_epoch == Some(epoch)
            && owner
                .process
                .as_ref()
                .is_some_and(|p| Weak::ptr_eq(p, &Arc::downgrade(&process)))
        {
            owner.observer_epoch = None;
        }
    }));
}
