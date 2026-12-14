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

pub(in crate::service::agent_runtime) async fn run_auth_probe(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    thread_id: Option<String>,
) -> Result<Option<Value>, RuntimeFailure> {
    let mut reply = None;
    run_tracked(
        svc,
        session,
        process,
        RuntimeOperation::Control {
            thread_id,
            action: "auth".into(),
            value: Value::Null,
        },
        &AtomicBool::new(false),
        OperationAuthority {
            auth_reply: Some(&mut reply),
            ..Default::default()
        },
    )
    .await?;
    Ok(reply)
}
