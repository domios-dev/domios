use super::*;

pub trait GeneralProviderSwitchExt {
    fn claim_general_provider_switch(
        &self,
        tab: &Tab,
    ) -> Result<Option<crate::service::general_agent::launch_lock::LaunchGuard>, String>;
    fn general_provider_switch_prompt(&self, tab: &Tab, target: &str) -> Option<String>;
    fn persist_general_provider_switch(
        &self,
        tab: &Tab,
        provider: &str,
        launch_profile: Option<&str>,
        launch: &RestorableLaunchParameters,
        session: &str,
    ) -> Result<(), String>;
    fn persist_general_provider_switch_with(
        &self,
        tab: &Tab,
        provider: &str,
        launch_profile: Option<&str>,
        launch: &RestorableLaunchParameters,
        save: impl FnOnce(
            &parking_lot::Mutex<crate::config::schema::AppConfig>,
            crate::config::schema::AppConfig,
        ) -> Result<crate::config::schema::AppConfig, String>,
    ) -> Result<(), String>;
}

impl GeneralProviderSwitchExt for ServiceContext {
    fn claim_general_provider_switch(
        &self,
        tab: &Tab,
    ) -> Result<Option<crate::service::general_agent::launch_lock::LaunchGuard>, String> {
        if !crate::service::general_agent::session_contract::owns_main(&self.mux.read(), tab) {
            return Ok(None);
        }
        crate::service::general_agent::launch_lock::LaunchGuard::acquire()
            .map(Some)
            .ok_or("provider_switch_general_busy: General launch is already active".into())
    }

    fn general_provider_switch_prompt(&self, tab: &Tab, target: &str) -> Option<String> {
        crate::service::general_agent::is_general_agent(tab).then(|| {
            crate::service::general_agent::instructions::render_system_prompt(
                self.configuration().general_agent.capability_hints,
                target,
                Some(&self.mem),
            )
        })
    }

    fn persist_general_provider_switch(
        &self,
        tab: &Tab,
        provider: &str,
        launch_profile: Option<&str>,
        launch: &RestorableLaunchParameters,
        session: &str,
    ) -> Result<(), String> {
        self.persist_general_provider_switch_with(
            tab,
            provider,
            launch_profile,
            launch,
            crate::config::save_config_and_apply,
        )?;
        if crate::service::general_agent::session_contract::owns_main(&self.mux.read(), tab) {
            crate::service::general_agent::persist_switched_session(
                provider,
                launch_profile,
                session,
            );
        }
        Ok(())
    }

    fn persist_general_provider_switch_with(
        &self,
        tab: &Tab,
        provider: &str,
        launch_profile: Option<&str>,
        launch: &RestorableLaunchParameters,
        save: impl FnOnce(
            &parking_lot::Mutex<crate::config::schema::AppConfig>,
            crate::config::schema::AppConfig,
        ) -> Result<crate::config::schema::AppConfig, String>,
    ) -> Result<(), String> {
        if !crate::service::general_agent::session_contract::owns_main(&self.mux.read(), tab) {
            return Ok(());
        }
        let config = self.ext::<crate::config::ConfigState>();
        let current = config.lock();
        let mut next = current.clone();
        next.general_agent.agent_provider = provider.into();
        next.general_agent.launch_profile = launch_profile
            .map(str::trim)
            .filter(|profile| !profile.is_empty())
            .map(str::to_owned);
        next.general_agent.model = launch.model.clone();
        next.general_agent.reasoning_effort = launch.resolved_reasoning_effort.clone();
        drop(current);
        save(config, next).map_err(|error| {
            format!("provider_switch_default_persist_failed: target is running; {error}")
        })?;
        Ok(())
    }
}

#[cfg(test)]
mod choice_tests;
#[cfg(test)]
mod tests;
