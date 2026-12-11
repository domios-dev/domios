use codeterm_plugin::titlebar_tray::{
    TitlebarTrayPluginState, TitlebarTrayRegistryHandle, TrayError,
};

use super::ServiceContext;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TitlebarTrayServiceError {
    NotFound,
    InvalidRequest(String),
    ActionUnsupported,
    TimedOut,
    Malformed(String),
    Execution(String),
}

impl TitlebarTrayServiceError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotFound => "plugin_not_found",
            Self::InvalidRequest(_) => "invalid_request",
            Self::ActionUnsupported => "action_unsupported",
            Self::TimedOut => "timeout",
            Self::Malformed(_) => "malformed_snapshot",
            Self::Execution(_) => "action_failed",
        }
    }

    pub fn message(&self) -> String {
        match self {
            Self::NotFound => "Plugin does not provide a titlebar tray".into(),
            Self::InvalidRequest(msg) => msg.clone(),
            Self::ActionUnsupported => "Plugin does not implement trayAction".into(),
            Self::TimedOut => "Plugin tray request timed out".into(),
            Self::Malformed(msg) => msg.clone(),
            Self::Execution(msg) => msg.clone(),
        }
    }
}

impl From<TrayError> for TitlebarTrayServiceError {
    fn from(error: TrayError) -> Self {
        match error {
            TrayError::InvalidInput(msg) => Self::InvalidRequest(msg),
            TrayError::ActionUnsupported => Self::ActionUnsupported,
            TrayError::TimedOut => Self::TimedOut,
            TrayError::Malformed(msg) => Self::Malformed(msg),
            TrayError::Execution(msg) => Self::Execution(msg),
        }
    }
}

impl ServiceContext {
    pub async fn list_titlebar_tray(&self) -> Vec<TitlebarTrayPluginState> {
        let providers = self.ext::<TitlebarTrayRegistryHandle>().active();
        let mut set = tokio::task::JoinSet::new();
        for provider in providers {
            set.spawn(async move {
                let meta = provider.meta();
                let id = meta.plugin_id.clone();
                match provider.status().await {
                    Ok(snapshot) => Some(TitlebarTrayPluginState::from_parts(meta, snapshot)),
                    Err(error) => {
                        log::debug!("[plugin-tray] {id} status failed closed: {error}");
                        None
                    }
                }
            });
        }
        let mut states = Vec::new();
        while let Some(joined) = set.join_next().await {
            if let Ok(Some(state)) = joined {
                states.push(state);
            }
        }
        states.sort_by(|a, b| a.plugin_id.cmp(&b.plugin_id));
        states
    }

    pub async fn run_titlebar_tray_action(
        &self,
        plugin_id: &str,
        action_id: &str,
        item_id: Option<&str>,
    ) -> Result<TitlebarTrayPluginState, TitlebarTrayServiceError> {
        codeterm_plugin::plugin_id::validate(plugin_id)
            .map_err(TitlebarTrayServiceError::InvalidRequest)?;
        let provider = self
            .ext::<TitlebarTrayRegistryHandle>()
            .get(plugin_id)
            .ok_or(TitlebarTrayServiceError::NotFound)?;
        let meta = provider.meta();
        let snapshot = provider.action(action_id, item_id).await?;
        Ok(TitlebarTrayPluginState::from_parts(meta, snapshot))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use async_trait::async_trait;
    use codeterm_plugin::titlebar_tray::{
        TitlebarTrayMeta, TitlebarTrayProvider, TitlebarTrayRegistryHandle, TrayError,
        TrayStatusSnapshot, TrayTone,
    };

    use super::*;
    use crate::service::test_fixture::ServiceFixture;

    struct StubTray {
        meta: TitlebarTrayMeta,
        fail_status: bool,
        badge: String,
    }

    #[async_trait]
    impl TitlebarTrayProvider for StubTray {
        fn id(&self) -> &str {
            &self.meta.plugin_id
        }

        fn meta(&self) -> TitlebarTrayMeta {
            self.meta.clone()
        }

        async fn status(&self) -> Result<TrayStatusSnapshot, TrayError> {
            if self.fail_status {
                return Err(TrayError::Malformed("bad".into()));
            }
            Ok(TrayStatusSnapshot {
                visible: true,
                badge: Some(self.badge.clone()),
                tone: TrayTone::Active,
                tooltip: None,
                title: Some(self.meta.display_name.clone()),
                subtitle: None,
                metrics: Vec::new(),
                items: Vec::new(),
                actions: Vec::new(),
            })
        }

        async fn action(
            &self,
            action_id: &str,
            _item_id: Option<&str>,
        ) -> Result<TrayStatusSnapshot, TrayError> {
            if action_id == "fail" {
                return Err(TrayError::Execution("failed".into()));
            }
            let mut snap = self.status().await?;
            snap.badge = Some(format!("ran:{action_id}"));
            Ok(snap)
        }
    }

    fn meta(id: &str) -> TitlebarTrayMeta {
        TitlebarTrayMeta {
            plugin_id: id.into(),
            display_name: id.into(),
            icon: None,
            icon_svg: None,
            icon_color: None,
            label: None,
            refresh_ms: 10_000,
        }
    }

    fn test_fixture() -> ServiceFixture {
        let (mux, _) = crate::multiplexer::state::MultiplexerState::new();
        ServiceFixture::new(mux)
    }

    #[tokio::test]
    async fn list_sorts_entries_and_isolates_failing_plugins() {
        let fixture = test_fixture();
        let registry = fixture.service.ext::<TitlebarTrayRegistryHandle>();
        registry.register(
            "zeta",
            Arc::new(StubTray {
                meta: meta("zeta"),
                fail_status: false,
                badge: "2G".into(),
            }),
        );
        registry.register(
            "broken",
            Arc::new(StubTray {
                meta: meta("broken"),
                fail_status: true,
                badge: String::new(),
            }),
        );
        registry.register(
            "alpha",
            Arc::new(StubTray {
                meta: meta("alpha"),
                fail_status: false,
                badge: "1G".into(),
            }),
        );

        let list = fixture.service.list_titlebar_tray().await;
        let ids: Vec<&str> = list.iter().map(|entry| entry.plugin_id.as_str()).collect();
        assert_eq!(ids, vec!["alpha", "zeta"]);
    }

    #[tokio::test]
    async fn action_returns_refreshed_state_and_refuses_unknown_plugins() {
        let fixture = test_fixture();
        let registry = fixture.service.ext::<TitlebarTrayRegistryHandle>();
        registry.register(
            "alpha",
            Arc::new(StubTray {
                meta: meta("alpha"),
                fail_status: false,
                badge: "idle".into(),
            }),
        );

        let refreshed = fixture
            .service
            .run_titlebar_tray_action("alpha", "start", None)
            .await
            .expect("action succeeds");
        assert_eq!(refreshed.snapshot.badge.as_deref(), Some("ran:start"));

        let missing = fixture
            .service
            .run_titlebar_tray_action("missing", "start", None)
            .await
            .expect_err("missing plugin fails");
        assert_eq!(missing, TitlebarTrayServiceError::NotFound);
    }
}
