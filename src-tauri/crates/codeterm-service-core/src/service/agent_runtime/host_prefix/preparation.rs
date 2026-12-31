use super::*;
use std::sync::OnceLock;

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Key {
    launch: u64,
    nonce: String,
    thread: Option<String>,
    account: String,
}
impl Key {
    fn capture(session: &Session) -> Self {
        let context = session.context.lock().clone();
        Self {
            launch: context.epoch,
            nonce: context.binding_nonce,
            thread: context.thread_id,
            account: session.account_id(),
        }
    }
    pub(super) fn validate(
        &self,
        svc: &ServiceContext,
        session: &Arc<Session>,
    ) -> Result<(), String> {
        let tab = session.context.lock().tab_id.clone();
        if *self != Self::capture(session)
            || !super::super::engine::for_tab(&tab)
                .is_some_and(|owner| Arc::ptr_eq(&owner, session))
        {
            return Err("Runtime prefix preparation was superseded".into());
        }
        super::super::engine::validate_binding(svc, session).map_err(|error| error.to_string())
    }
}

pub(in crate::service::agent_runtime) struct Preparation {
    key: Key,
    result: OnceLock<Result<bool, String>>,
    reset_epoch: bool,
}

/// The slot lock only selects an operation. Neither waiting nor file I/O holds it.
pub(super) fn prepare(svc: &ServiceContext, session: &Arc<Session>) -> Result<bool, String> {
    let key = Key::capture(session);
    key.validate(svc, session)?;
    let operation = {
        let mut slot = session.transcript_io.prefix_preparation.lock();
        if key != Key::capture(session) {
            return Err("Runtime prefix preparation was superseded".into());
        }
        if slot.as_ref().is_none_or(|operation| operation.key != key) {
            let reset_epoch = slot.is_some();
            *slot = Some(Arc::new(Preparation {
                key: key.clone(),
                result: OnceLock::new(),
                reset_epoch,
            }));
        }
        slot.as_ref().unwrap().clone()
    };
    let result = operation
        .result
        .get_or_init(|| {
            key.validate(svc, session)?;
            super::prepare_once(svc, session, &key, operation.reset_epoch)
        })
        .clone();
    key.validate(svc, session)?;
    result
}

#[cfg(test)]
pub(in crate::service::agent_runtime) struct Probe(pub Mutex<Option<Box<dyn FnOnce() + Send>>>);
#[cfg(test)]
pub(super) fn after_open(svc: &ServiceContext) {
    if let Some(probe) = svc.try_ext::<Probe>() {
        let callback = probe.0.lock().take();
        if let Some(callback) = callback {
            callback();
        }
    }
}
