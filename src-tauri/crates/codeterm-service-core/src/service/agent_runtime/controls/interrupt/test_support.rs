use super::*;

type BeforeGateAcquireGate = (
    tokio::sync::oneshot::Sender<()>,
    tokio::sync::oneshot::Receiver<()>,
);

static BEFORE_GATE_ACQUIRE: LazyLock<
    Mutex<std::collections::HashMap<String, BeforeGateAcquireGate>>,
> = LazyLock::new(Default::default);

pub(super) struct BeforeGateAcquireGuard(String);

impl BeforeGateAcquireGuard {
    pub(super) fn install(
        tab: &str,
    ) -> (
        Self,
        tokio::sync::oneshot::Receiver<()>,
        tokio::sync::oneshot::Sender<()>,
    ) {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        assert!(BEFORE_GATE_ACQUIRE
            .lock()
            .insert(tab.to_owned(), (entered_tx, release_rx))
            .is_none());
        (Self(tab.to_owned()), entered_rx, release_tx)
    }
}

impl Drop for BeforeGateAcquireGuard {
    fn drop(&mut self) {
        BEFORE_GATE_ACQUIRE.lock().remove(&self.0);
    }
}

pub(super) async fn before_gate_acquire(tab: &str) {
    let gate = BEFORE_GATE_ACQUIRE.lock().remove(tab);
    if let Some((entered, release)) = gate {
        let _ = entered.send(());
        let _ = tokio::time::timeout(Duration::from_secs(10), release).await;
    }
}
