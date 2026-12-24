pub use codeterm_service_core::service::curator_reconciliations::CuratorReconciliations;

#[cfg(test)]
pub(super) mod test_boundary {
    use codeterm_service_core::service::ServiceContext;
    use parking_lot::Mutex;
    use std::sync::Arc;

    pub struct Probe {
        pub plan_id: String,
        pub snapshot: Arc<dyn Fn() + Send + Sync>,
        pub contended: Arc<dyn Fn() + Send + Sync>,
    }

    #[derive(Default)]
    pub struct Boundary(pub Mutex<Option<Arc<Probe>>>);

    #[derive(Default)]
    struct ReconcileErrors(Mutex<Vec<(String, String)>>);

    pub(crate) fn observe(service: &ServiceContext, id: &str, snapshot: bool) {
        let probe = service.ext_or_init(Boundary::default).0.lock().clone();
        if let Some(probe) = probe.filter(|probe| probe.plan_id == id) {
            if snapshot {
                (probe.snapshot)();
            } else {
                (probe.contended)();
            }
        }
    }

    pub(crate) fn record_error(service: &ServiceContext, id: &str, error: &str) {
        service
            .ext_or_init(ReconcileErrors::default)
            .0
            .lock()
            .push((id.to_string(), error.to_string()));
    }

    pub(crate) fn errors_for(service: &ServiceContext, id: &str) -> Vec<String> {
        service
            .ext_or_init(ReconcileErrors::default)
            .0
            .lock()
            .iter()
            .filter(|(plan_id, _)| plan_id == id)
            .map(|(_, error)| error.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests;
