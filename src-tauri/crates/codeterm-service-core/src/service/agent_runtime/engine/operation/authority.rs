use super::{rpc, run_tracked, Process, RuntimeFailure, RuntimeOperation, ServiceContext, Session};
use crate::service::messenger::WorkOrigin;
use serde_json::Value;
use std::sync::{atomic::AtomicBool, Arc};

#[derive(Default)]
pub(super) struct OperationAuthority<'a> {
    pub(super) origin: WorkOrigin,
    pub(super) guard: Option<rpc::PrewriteGuard>,
    pub(super) auth_reply: Option<&'a mut Option<Value>>,
    pub(super) preserve_known_auth: bool,
}

pub(in crate::service::agent_runtime) async fn run_auth_probe(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    thread_id: Option<String>,
    shared: bool,
    preserve_known_auth: bool,
) -> Result<Option<Value>, RuntimeFailure> {
    use super::super::account_check::{begin, enter};
    let entry = if shared {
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
            value: serde_json::json!({ "sharedCheck": answer }),
        },
        &AtomicBool::new(false),
        OperationAuthority {
            auth_reply: Some(&mut reply),
            preserve_known_auth,
            ..Default::default()
        },
    )
    .await?;
    if let Some(lead) = lead {
        lead.finish(session);
    }
    Ok(reply)
}
