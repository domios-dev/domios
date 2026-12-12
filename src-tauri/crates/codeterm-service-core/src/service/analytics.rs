use super::ServiceContext;
use codeterm_analytics::{Config, Event, Platform, ProviderId, Role, Version, Worker};
use std::sync::Arc;

mod actions;
mod context;
pub(crate) use context::system_locale;
#[cfg(test)]
pub(crate) use context::validated_locale;
mod hardware;
mod lifecycle;
pub(crate) mod update_confirm;

pub(crate) struct AnalyticsCell(pub(crate) Arc<tokio::sync::OnceCell<Worker>>);

pub(crate) fn count(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

pub(crate) fn app_started(
    version: &str,
    platform: &str,
    mesh_machines: usize,
    workspaces: usize,
) -> Option<Event> {
    Some(Event::AppStarted {
        version: Version::from_release(version)?,
        platform: Platform::from_catalog(platform)?,
        mesh_machines: count(mesh_machines),
        workspaces: count(workspaces),
    })
}
fn catalog_role(role: Option<&str>) -> Role {
    let Some(value) = role else {
        return Role::None;
    };
    let lower = value.to_ascii_lowercase();
    match lower.as_str() {
        "general" | "general_agent" => Role::General,
        other => Role::from_catalog(other).unwrap_or(Role::Other),
    }
}

pub(crate) fn agent_spawned(provider: Option<&str>, role: Option<&str>) -> Option<Event> {
    Some(Event::AgentSpawned {
        provider_id: ProviderId::from_catalog(provider?).unwrap_or(ProviderId::Other),
        role: catalog_role(role),
    })
}
impl ServiceContext {
    pub async fn set_product_analytics_consent(
        &self,
        consent: codeterm_analytics::Consent,
    ) -> Result<codeterm_analytics::Status, String> {
        self.analytics_worker().await?.set_consent(consent).await
    }

    pub fn record_product_event(&self, event: Event) {
        if let Some(worker) = self
            .ext::<crate::service::analytics::AnalyticsCell>()
            .0
            .get()
        {
            if worker.record_nowait(event).is_err() {
                log::debug!("[analytics] event unavailable");
            }
        }
    }
    pub(crate) fn record_product_activity(&self) {
        if let Some(worker) = self
            .ext::<crate::service::analytics::AnalyticsCell>()
            .0
            .get()
        {
            if worker
                .record_activity_nowait(|| self.mux.read().workspace_count())
                .is_err()
            {
                log::debug!("[analytics] activity unavailable");
            }
        }
    }
    pub fn record_product_feature(&self, feature: codeterm_analytics::Feature) {
        self.record_product_event(Event::FeatureUsed { feature });
    }
    pub fn record_product_agent_spawned_with(&self, provider: Option<&str>, role: Option<&str>) {
        if let Some(event) = agent_spawned(provider, role) {
            self.record_product_event(event);
            self.record_product_activity();
        }
    }
    /// Waits for analytics startup so the install's first General Agent start follows its first-run event.
    pub(crate) fn record_product_first_general_agent(self: &Arc<Self>, provider: &str) {
        let Some(event) = agent_spawned(
            Some(provider),
            Some(super::general_agent::GENERAL_AGENT_KIND),
        ) else {
            return;
        };
        fn record(service: &ServiceContext, worker: &Worker, event: Event) {
            if worker.record_first_agent_nowait(event).is_ok() {
                service.record_product_activity();
            } else {
                log::debug!("[analytics] first General Agent start unavailable");
            }
        }
        if let Some(worker) = self.ext::<AnalyticsCell>().0.get() {
            record(self, worker, event);
            return;
        }
        let service = self.clone();
        crate::async_runtime::spawn(async move {
            match service.analytics_worker().await {
                Ok(worker) => record(&service, worker, event),
                Err(_) => log::debug!("[analytics] first General Agent start unavailable"),
            }
        });
    }
    pub(crate) fn record_product_agent_spawned(&self, tab_id: &str) {
        let resolved = {
            let mux = self.mux.read();
            mux.get_tab(tab_id).map(|tab| {
                let provider =
                    tab.agent_type.clone().or_else(|| match &tab.backing {
                        crate::multiplexer::types::TabBacking::ChatBackend {
                            plugin_id, ..
                        } if !plugin_id.is_empty() => Some(plugin_id.clone()),
                        _ => None,
                    });
                let role = tab
                    .role_profile
                    .clone()
                    .or_else(|| tab.role.map(|role| role.label().to_string()));
                (provider, role)
            })
        };
        if let Some((provider, role)) = resolved {
            self.record_product_agent_spawned_with(provider.as_deref(), role.as_deref());
        }
    }
    pub async fn analytics_worker(&self) -> Result<&Worker, String> {
        self.ext::<crate::service::analytics::AnalyticsCell>()
            .0
            .get_or_try_init(|| async {
                let secrets = self.secrets.clone();
                let mesh_machines = self
                    .try_ext::<crate::mesh::MeshState>()
                    .map_or(1, |mesh| mesh.lock().machine_count());
                let workspaces = self.mux.read().workspace_count();
                let startup_uid = self
                    .try_ext::<super::neighbor_account::StartupAccount>()
                    .filter(|account| account.is_valid() && account.mismatch.is_none())
                    .map(|account| account.identity.uid.clone());
                let startup = app_started(
                    codeterm_build_info::version(),
                    std::env::consts::OS,
                    mesh_machines,
                    workspaces,
                );
                let worker = tokio::task::spawn_blocking(move || {
                    let reader = Arc::new(move |name: &str| {
                        crate::async_runtime::block_on(async {
                            let store = secrets.read().await;
                            store
                                .get(name)
                                .await
                                .map(|secret| secret.value.into_inner())
                                .map_err(|_| "analytics credential unavailable".to_string())
                        })
                    });
                    let worker = Worker::start(
                        crate::paths::data_dir().join("analytics-settings.json"),
                        Config::from_env()?,
                        reader,
                        context::current(),
                    )?;
                    worker.set_mesh_machines(mesh_machines);
                    Ok::<_, String>(worker)
                })
                .await
                .map_err(|_| "analytics initialization failed".to_string())??;
                if let Some(uid) = startup_uid {
                    if worker.set_user_id(Some(uid)).await.is_err() {
                        log::debug!("[analytics] startup identity unavailable");
                    }
                }
                if let Some(event) = startup {
                    let _ = worker.record_nowait(event);
                }
                let _ = worker.record_activity_nowait(|| workspaces);
                let confirm_worker = worker.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    if crate::service::analytics::update_confirm::confirm(
                        &codeterm_update::receipt::path(),
                        codeterm_build_info::version(),
                        &confirm_worker,
                    )
                    .is_err()
                    {
                        log::debug!("[analytics] update confirmation unavailable");
                    }
                })
                .await;
                let observer = worker.clone();
                self.plan_store.bind_product_observer(Arc::new(move || {
                    let _ = observer.record_nowait(Event::PlanCreated {});
                }));
                self.plan_store
                    .bind_element_observer(actions::element_observer(worker.clone()));
                crate::config::product_observer::bind_plugin_enabled_observer(
                    self.ext::<crate::config::ConfigState>(),
                    actions::plugin_observer(worker.clone()),
                );
                if let Some(mesh) = self.try_ext::<crate::mesh::MeshState>() {
                    let counts = worker.clone();
                    mesh.lock().bind_connection_observers(
                        mesh_observer(worker.clone()),
                        Arc::new(move |machines| counts.set_mesh_machines(machines)),
                    );
                }
                Ok::<_, String>(worker)
            })
            .await
    }
}
pub(crate) fn mesh_observer(worker: Worker) -> Arc<dyn Fn(usize) + Send + Sync> {
    Arc::new(move |machines| {
        let _ = worker.record_nowait(Event::MeshPeerPaired {
            mesh_machines: count(machines),
        });
    })
}
pub(crate) fn billing_observer(worker: Worker) -> codeterm_billing::ProductObserver {
    Arc::new(move |event| {
        let event = match event {
            codeterm_billing::ProductEvent::CheckoutReturned => Event::CheckoutReturned {
                outcome: codeterm_analytics::CheckoutOutcome::Returned,
            },
            codeterm_billing::ProductEvent::SubscriptionChanged { plan, status } => {
                subscription_event(plan, status)
            }
            codeterm_billing::ProductEvent::CheckoutStarted { plan } => Event::CheckoutStarted {
                plan: billing_plan(plan),
            },
        };
        if matches!(event, Event::CheckoutStarted { .. }) {
            let _ = worker.record_nowait(Event::CheckoutOpened {
                outcome: codeterm_analytics::CheckoutOutcome::Opened,
            });
        }
        let _ = worker.record_nowait(event);
    })
}
pub(crate) fn billing_plan(plan: codeterm_billing::Plan) -> codeterm_analytics::PlanKey {
    match plan {
        codeterm_billing::Plan::Free => codeterm_analytics::PlanKey::Free,
        // The analytics catalog has no sponsor key yet; sponsor is reported as the paid tier.
        _ => codeterm_analytics::PlanKey::Pro,
    }
}
pub(crate) fn subscription_event(
    plan: codeterm_billing::Plan,
    status: codeterm_billing::Status,
) -> Event {
    use codeterm_analytics::SubscriptionStatus as Target;
    use codeterm_billing::Status;
    let status = match status {
        Status::Active => Target::Active,
        Status::Trialing => Target::Trialing,
        Status::PastDue => Target::PastDue,
        Status::Canceled => Target::Canceled,
        Status::Revoked => Target::Revoked,
        Status::Incomplete => Target::Incomplete,
        Status::Unpaid => Target::Unpaid,
        Status::Paused => Target::Paused,
    };
    Event::SubscriptionChanged {
        plan: billing_plan(plan),
        status,
    }
}
#[cfg(test)]
mod tests;
