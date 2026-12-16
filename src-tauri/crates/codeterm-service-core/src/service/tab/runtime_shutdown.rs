use crate::multiplexer::types::TabBacking;
use crate::service::tab_chat::chatbackend_history::ChatBackendHistory;
use crate::service::ServiceContext;

#[cfg(any(test, feature = "test-support"))]
pub struct RuntimeStopOverride(pub fn(&ServiceContext, &str) -> Result<(), String>);

fn tab_runtime_history_key(svc: &ServiceContext, tab_id: &str) -> Option<(String, String)> {
    let mux = svc.mux.read();
    let tab = mux.get_tab(tab_id)?;
    match &tab.backing {
        TabBacking::ChatBackend {
            plugin_id,
            session_id,
        } => {
            let session = if session_id.is_empty() {
                tab.agent_session_id.as_deref()?
            } else {
                session_id.as_str()
            };
            Some((plugin_id.clone(), session.to_owned()))
        }
        TabBacking::Pty => Some((tab.agent_type.clone()?, tab.agent_session_id.clone()?)),
        TabBacking::Surface(_) => None,
    }
}

impl ServiceContext {
    pub fn shutdown_tab_agent_runtime(&self, tab_id: &str) -> Result<(), String> {
        let history_key = tab_runtime_history_key(self, tab_id);
        self.chat_registry.shutdown_tab(tab_id);
        #[cfg(any(test, feature = "test-support"))]
        if let Some(stop) = self.host_extension::<RuntimeStopOverride>() {
            let result = (stop.0)(self, tab_id);
            if let Some((provider, session_id)) = history_key {
                ChatBackendHistory::release_runtime(&provider, &session_id);
            }
            return result;
        }
        let result = crate::service::agent_runtime::engine::stop_blocking(self, tab_id);
        if let Some((provider, session_id)) = history_key {
            ChatBackendHistory::release_runtime(&provider, &session_id);
        }
        result
    }

    pub async fn shutdown_tab_agent_runtime_async(&self, tab_id: &str) -> Result<(), String> {
        let history_key = tab_runtime_history_key(self, tab_id);
        let service = self.clone();
        let tab = tab_id.to_string();
        let overridden = tokio::task::spawn_blocking(move || {
            service.chat_registry.shutdown_tab(&tab);
            #[cfg(any(test, feature = "test-support"))]
            if let Some(stop) = service.host_extension::<RuntimeStopOverride>() {
                (stop.0)(&service, &tab)?;
                return Ok::<_, String>(true);
            }
            crate::service::agent_runtime::login::close_cli(&tab);
            Ok::<_, String>(false)
        })
        .await
        .map_err(|error| error.to_string())??;
        let result =
            if overridden || crate::service::agent_runtime::engine::for_tab(tab_id).is_none() {
                Ok(())
            } else {
                crate::service::agent_runtime::engine::stop(self, tab_id).await
            };
        if let Some((provider, session_id)) = history_key {
            ChatBackendHistory::release_runtime(&provider, &session_id);
        }
        result
    }
}
