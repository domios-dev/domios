use super::{rpc, run_tracked, Process, RuntimeFailure, RuntimeOperation, ServiceContext, Session};
use crate::service::messenger::WorkOrigin;
use serde_json::Value;
use std::sync::{atomic::AtomicBool, Arc};

#[derive(Default)]
pub(super) struct OperationAuthority<'a> {
    pub(super) origin: WorkOrigin,
    pub(super) guard: Option<rpc::PrewriteGuard>,
    pub(super) auth_reply: Option<&'a mut Option<Value>>,
}

#[derive(Clone, Copy, Default)]
pub(in crate::service::agent_runtime) struct AuthProbe {
    /// Takes over a check of another tab that runs now, or lends this one.
    pub shared: bool,
    /// Nothing points to another account, so a check that reaches nothing changes nothing.
    pub keep_on_failure: bool,
}

pub(in crate::service::agent_runtime) async fn run_auth_probe(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    thread_id: Option<String>,
    request: AuthProbe,
) -> Result<Option<Value>, RuntimeFailure> {
    use super::super::account_check::{begin, enter};
    let entry = if request.shared {
        enter(svc, session).await
    } else {
        None
    };
    let (answer, lead) = begin(session, entry);
    let mut reply = None;
    run_tracked(
        svc,
        session,
        process,
        RuntimeOperation::Control {
            thread_id,
            action: "auth".into(),
            value: serde_json::json!({
                "sharedCheck": answer, "keepOnFailure": request.keep_on_failure,
            }),
        },
        &AtomicBool::new(false),
        OperationAuthority {
            auth_reply: Some(&mut reply),
            ..Default::default()
        },
    )
    .await?;
    if let Some(lead) = lead {
        lead.finish(session.login.lock().shared_check.take().as_ref());
    }
    Ok(reply)
}
