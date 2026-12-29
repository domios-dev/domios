use super::{rpc, run_tracked, Process, RuntimeFailure, RuntimeOperation, ServiceContext, Session};
use crate::service::messenger::WorkOrigin;
use serde_json::Value;
use std::sync::{atomic::AtomicBool, Arc};

pub(super) type OperationFuture<'a> = std::pin::Pin<
    Box<dyn std::future::Future<Output = Result<super::RuntimeResult, RuntimeFailure>> + Send + 'a>,
>;

#[derive(Default)]
pub(super) struct OperationAuthority<'a> {
    pub(super) origin: WorkOrigin,
    pub(super) guard: Option<rpc::PrewriteGuard>,
    pub(super) apply_guard: Option<rpc::PrewriteGuard>,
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
    auth_probe(
        svc,
        session,
        process,
        thread_id,
        shared,
        preserve_known_auth,
        None,
    )
    .await
}

pub(in crate::service::agent_runtime) async fn run_auth_probe_guarded(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    thread_id: Option<String>,
    guard: rpc::PrewriteGuard,
) -> Result<Option<Value>, RuntimeFailure> {
    auth_probe(svc, session, process, thread_id, false, true, Some(guard)).await
}

async fn auth_probe(
    svc: &ServiceContext,
    session: &Arc<Session>,
    process: &Arc<Process>,
    thread_id: Option<String>,
    shared: bool,
    preserve_known_auth: bool,
    guard: Option<rpc::PrewriteGuard>,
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
            guard: guard.clone(),
            apply_guard: guard,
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
