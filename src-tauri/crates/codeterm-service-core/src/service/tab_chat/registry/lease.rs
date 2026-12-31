use super::*;
use crate::{multiplexer::types::Tab, service::ServiceContext};

fn binding_key(tab: &Tab) -> Result<String, serde_json::Error> {
    serde_json::to_string(&(
        &tab.agent_type,
        &tab.agent_session_id,
        &tab.session_binding_nonce,
        &tab.cwd,
        &tab.restorable_launch.account_id,
        &tab.restorable_launch.account_namespace,
        &tab.restorable_launch.session_store,
        crate::service::agent_runtime::launch_profile::of_tab(tab),
    ))
}

fn same_owner(expected: &Tab, current: &Tab) -> bool {
    crate::service::messenger::switch_handoff::same_binding(expected, current)
        && expected.restorable_launch.session_store == current.restorable_launch.session_store
        && crate::service::agent_runtime::launch_profile::of_tab(expected)
            == crate::service::agent_runtime::launch_profile::of_tab(current)
}

impl ChatRegistry {
    pub(crate) fn bind_current(
        &self,
        svc: &ServiceContext,
        expected: &Tab,
        session: &str,
        path: &Path,
    ) -> Result<Arc<JsonlSource>, String> {
        loop {
            let mux = svc.mux.read();
            let current = mux
                .get_tab(&expected.id)
                .ok_or("Transcript tab has closed")?;
            if !same_owner(expected, current)
                || !super::super::snapshot_source::effective_tab_provider_session(current)
                    .is_some_and(|(_, current_session)| current_session == session)
            {
                return Err("Transcript source binding changed before source adoption".into());
            }
            let source = self.jsonl_source(&expected.id);
            if source.try_bind(session, path) {
                return Ok(source);
            }
            // A reader on a slow disk may hold the source; the whole daemon must not wait for it.
            drop(mux);
            source.wait_until_free();
        }
    }

    pub(crate) fn acquire_current(
        &self,
        svc: &ServiceContext,
        expected: &Tab,
        session: &str,
        nonce: Option<&str>,
        lease: &str,
    ) -> bool {
        let Ok(binding) = binding_key(expected) else {
            return false;
        };
        let mux = svc.mux.read();
        if !mux
            .get_tab(&expected.id)
            .is_some_and(|tab| same_owner(expected, tab))
        {
            return false;
        }
        let mut entries = self.inner.lock();
        if let Some(entry) = entries.get_mut(&expected.id).filter(|entry| {
            entry.usable(session, nonce)
                && entry.reader_binding.as_deref() == Some(binding.as_str())
        }) {
            entry.subscribers.insert(lease.into());
            entry.handle.reattach();
            return true;
        }
        let retired = entries.remove(&expected.id);
        drop(entries);
        drop(mux);
        if let Some(retired) = retired {
            retired.handle.shutdown();
        }
        false
    }

    pub(crate) fn insert_current(
        &self,
        svc: &ServiceContext,
        expected: &Tab,
        session: String,
        nonce: Option<String>,
        lease: String,
        handle: TailerHandle,
    ) -> bool {
        let Ok(binding) = binding_key(expected) else {
            handle.shutdown();
            return false;
        };
        let mux = svc.mux.read();
        if !mux
            .get_tab(&expected.id)
            .is_some_and(|tab| same_owner(expected, tab))
        {
            drop(mux);
            handle.shutdown();
            return false;
        }
        let mut entries = self.inner.lock();
        let (installed, retired) = if let Some(entry) =
            entries.get_mut(&expected.id).filter(|entry| {
                entry.usable(&session, nonce.as_deref())
                    && entry.reader_binding.as_deref() == Some(binding.as_str())
            }) {
            entry.subscribers.insert(lease);
            (false, Some(handle))
        } else {
            let retired = entries
                .insert(
                    expected.id.clone(),
                    Entry {
                        handle,
                        subscribers: HashSet::from([lease]),
                        session_id: session,
                        session_binding_nonce: nonce,
                        reader_binding: Some(binding),
                    },
                )
                .map(|entry| entry.handle);
            (true, retired)
        };
        drop(entries);
        drop(mux);
        if let Some(retired) = retired {
            retired.shutdown();
        }
        installed
    }
}

#[cfg(test)]
mod tests;
