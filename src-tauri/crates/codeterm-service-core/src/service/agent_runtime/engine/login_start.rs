use super::*;

tokio::task_local! { static INITIALIZING: String; }

pub(in crate::service::agent_runtime) async fn ensure_for_login(
    svc: &ServiceContext,
    tab: &str,
) -> Result<Arc<Session>, RuntimeFailure> {
    INITIALIZING.scope(tab.to_owned(), ensure(svc, tab)).await
}

pub(super) fn initializing(tab: &str) -> bool {
    INITIALIZING
        .try_with(|expected| expected == tab)
        .unwrap_or(false)
}
