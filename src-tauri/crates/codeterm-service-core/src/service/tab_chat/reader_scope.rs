use crate::{multiplexer::types::Tab, service::ServiceContext};
use codeterm_plugin::provider_account::{self, InvocationContext};
use std::{collections::BTreeMap, sync::Arc};

#[derive(Clone)]
pub(crate) struct ReaderScope {
    invocation: Option<Arc<InvocationContext>>,
    environment: Option<Arc<BTreeMap<String, Option<String>>>>,
}

impl ReaderScope {
    pub(crate) fn current() -> Self {
        Self {
            invocation: provider_account::current(),
            environment: provider_account::current_store_environment(),
        }
    }

    pub(crate) fn for_tab(svc: &ServiceContext, tab: &Tab, provider: &str) -> Result<Self, String> {
        let invocation = crate::service::provider_accounts::recorded_invocation(
            svc,
            provider,
            tab.restorable_launch.account_id.as_deref(),
            tab.restorable_launch.account_namespace.as_deref(),
        )?;
        let store = tab.restorable_launch.session_store.as_ref();
        if store.is_some_and(|store| store.provider != provider) {
            return Err("Transcript session store belongs to another provider".into());
        }
        let environment = crate::service::agent_runtime::session_store::overlay_for_binding(store)
            .or_else(|| {
                if tab
                    .restorable_launch
                    .account_id
                    .as_deref()
                    .is_none_or(|account| account == "default")
                {
                    crate::service::agent_runtime::session_store::default_overlay_for_provider(
                        svc, provider,
                    )
                } else {
                    None
                }
            });
        Ok(Self {
            invocation,
            environment,
        })
    }

    pub(crate) fn run<R>(&self, work: impl FnOnce() -> R) -> R {
        provider_account::with_context(self.invocation.clone(), || {
            provider_account::with_store_environment(self.environment.clone(), work)
        })
    }
}

#[cfg(test)]
mod tests;
