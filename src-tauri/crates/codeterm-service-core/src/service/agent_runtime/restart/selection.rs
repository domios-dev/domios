use super::{engine, AccountRestartResult, ServiceContext};

#[derive(PartialEq, Eq)]
pub struct ModelSelection {
    pub provider: String,
    pub binding_nonce: String,
    pub thread_id: Option<String>,
    pub model: String,
    pub effort: Option<String>,
}

pub enum RestartSelection<'a> {
    Account(&'a crate::service::agent_lifecycle::AccountRestartTarget),
    Model(&'a ModelSelection),
    /// Names the conversation to leave, so a second window cannot clear the one that follows it.
    Clear(Option<&'a str>),
}

#[inline(never)]
pub fn restart_with_selection<'a>(
    svc: &'a ServiceContext,
    tab: &'a str,
    provider: &'a str,
    old_nonce: &'a str,
    fresh_restart: Option<(
        &'a crate::service::agent_lifecycle::TabRestartSnapshot,
        bool,
    )>,
    retry_refused_start: bool,
    requested: Option<RestartSelection<'a>>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = AccountRestartResult> + Send + 'a>> {
    engine::stack_budget::record(tab, "restart.construct");
    Box::pin(super::restart_with_selection_inner(
        svc,
        tab,
        provider,
        old_nonce,
        fresh_restart,
        retry_refused_start,
        requested,
    ))
}
