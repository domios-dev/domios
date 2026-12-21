use crate::service::ServiceContext;

#[cfg(test)]
#[derive(Default)]
pub(in crate::service::agent_runtime) struct TestTurnTasks(
    pub crate::service::test_fixture::TestReadySendTasks,
);

pub(super) fn spawn_turn_task(
    _svc: &ServiceContext,
    _tab: &str,
    work: impl std::future::Future<Output = ()> + Send + 'static,
) {
    #[cfg(test)]
    if let Some(tasks) = _svc.try_ext::<TestTurnTasks>() {
        let task = tasks.0.start(_tab);
        tokio::spawn(async move {
            let _task = task;
            work.await;
        });
        return;
    }
    tokio::spawn(work);
}
