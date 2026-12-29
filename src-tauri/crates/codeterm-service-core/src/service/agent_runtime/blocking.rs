use std::{future::Future, time::Duration};

pub(super) fn require_supported_context() -> Result<(), super::model::RuntimeFailure> {
    if tokio::runtime::Handle::try_current()
        .is_ok_and(|handle| handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::CurrentThread)
    {
        return Err(super::model::RuntimeFailure::Refused(
            "Synchronous runtime delivery requires a blocking thread or a multi-thread runtime"
                .into(),
        ));
    }
    Ok(())
}

pub(crate) fn deadline<F: Future>(
    duration: Duration,
    future: F,
) -> Result<F::Output, super::model::RuntimeFailure> {
    require_supported_context()?;
    let wait =
        || crate::async_runtime::block_on(async { tokio::time::timeout(duration, future).await });
    let result = if tokio::runtime::Handle::try_current().is_ok() {
        tokio::task::block_in_place(wait)
    } else {
        wait()
    };
    result.map_err(|_| super::model::RuntimeFailure::Deadline)
}

pub(crate) fn task<F>(future: F) -> Result<F::Output, String>
where
    F: Future + Send + 'static,
    F::Output: Send + 'static,
{
    let current = tokio::runtime::Handle::try_current().ok();
    require_supported_context().map_err(|reason| reason.to_string())?;
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    let future = Box::pin(future);
    crate::async_runtime::spawn(async move {
        let result = future.await;
        let _ = send.send(result);
    });
    let receive = || {
        receive
            .recv()
            .map_err(|error| format!("Runtime response task failed: {error}"))
    };
    if current
        .is_some_and(|handle| handle.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread)
    {
        tokio::task::block_in_place(receive)
    } else {
        receive()
    }
}

pub(super) fn ensure_if_not_stopped(
    svc: &crate::service::ServiceContext,
    tab: &str,
) -> Result<std::sync::Arc<super::engine::Session>, super::model::RuntimeFailure> {
    let (svc, tab) = (svc.clone(), tab.to_owned());
    task(async move { super::engine::ensure_if_not_stopped(&svc, &tab).await })
        .map_err(super::model::RuntimeFailure::HookFailed)?
}

#[cfg(test)]
mod tests;
