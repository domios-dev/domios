//! Tells the owner when a cold launch holds its first prompt.

use super::*;

/// Runs while the prompt is handed off without evidence; the admission bound stays the only
/// failure deadline.
pub(super) async fn explain(
    svc: ServiceContext,
    session: Arc<Session>,
    process: Arc<Process>,
    pending: Arc<PendingTurn>,
) {
    use rpc::admission::{cold_start_notice, Admission, ColdStartNotice};
    let mut admission = pending.witness.admission();
    let mut cancelled = pending.cancelled.subscribe();
    let mut shown = false;
    loop {
        let current = admission.borrow_and_update().clone();
        match cold_start_notice(&current, process.client.warm(), shown) {
            ColdStartNotice::Show => {
                if publish_cold_start(&svc, &session, &pending, true)
                    .await
                    .is_err()
                {
                    return;
                }
                shown = true;
            }
            ColdStartNotice::Clear => {
                let _ = publish_cold_start(&svc, &session, &pending, false).await;
                return;
            }
            ColdStartNotice::Keep => {
                if matches!(current, Admission::Written | Admission::Failed(_)) {
                    return;
                }
            }
        }
        tokio::select! {
            changed = admission.changed() => if changed.is_err() { return; },
            _ = cancelled.changed() => {
                if shown {
                    let _ = publish_cold_start(&svc, &session, &pending, false).await;
                }
                return;
            }
        }
    }
}

fn cold_start_text(agent: &str) -> String {
    format!("{agent} is starting its first session…")
}

async fn publish_cold_start(
    svc: &ServiceContext,
    session: &Arc<Session>,
    pending: &PendingTurn,
    show: bool,
) -> Result<(), RuntimeFailure> {
    validate(svc, session, &pending.context)?;
    let thread_id = pending
        .context
        .thread_id
        .clone()
        .ok_or(RuntimeFailure::Superseded)?;
    let agent = session
        .adapter
        .lock()
        .clone()
        .ok_or(RuntimeFailure::Superseded)?
        .display_name()
        .to_string();
    subscriber::publish_events(
        svc,
        session,
        pending.context.epoch,
        vec![AgentRuntimeEvent::ChatItem {
            item: codeterm_types::agent::chat_types::ChatMsg {
                id: format!("{thread_id}:cold-start:{}", pending.send_id),
                kind: "status".into(),
                content: if show {
                    cold_start_text(&agent)
                } else {
                    String::new()
                },
                ..Default::default()
            },
            thread_id,
        }],
        now(),
    )
    .await
}
