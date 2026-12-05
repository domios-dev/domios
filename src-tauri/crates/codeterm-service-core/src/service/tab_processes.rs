//! The processes that own a tab's agent, so QA can address exactly one provider.

use super::ServiceContext;

impl ServiceContext {
    pub(crate) fn tab_processes(&self, tab_id: &str) -> Option<serde_json::Value> {
        if let Some(runtime) = super::agent_runtime::engine::for_tab(tab_id) {
            let pid = runtime
                .process
                .lock()
                .as_ref()
                .filter(|process| process.ended.borrow().is_none())
                .and_then(|process| process.pid)?;
            return Some(serde_json::json!({
                "provider_pid": pid,
                "app_server_pid": pid,
            }));
        }
        let (pty_id, provider) = {
            let mux = self.mux.read();
            let tab = mux.get_tab(tab_id)?;
            (tab.pty_id.clone()?, tab.agent_type.clone())
        };
        let shell_pid = {
            let pty = self.pty.lock();
            let session = pty.get_session(&pty_id)?;
            let child = session.child.lock().ok()?;
            child.process_id()?
        };
        let provider_pid = provider.and_then(|provider| {
            let binary = self
                .agent_registry
                .with_provider(&provider, |provider| provider.binary_name().to_string())?;
            super::process_tree::named_process_pid(shell_pid, &binary)
        });
        Some(serde_json::json!({
            "pty_root_pid": shell_pid,
            "provider_pid": provider_pid,
        }))
    }
}
