use super::Tab;
use codeterm_types::agent::context::{ContextObservation, TurnContext};

impl Tab {
    fn context_observation(&self, captured_at_ms: u64) -> Option<ContextObservation> {
        Some(ContextObservation {
            captured_at_ms,
            last_known: false,
            provider: self.agent_type.clone()?,
            account: self
                .restorable_launch
                .account_id
                .clone()
                .unwrap_or_else(|| {
                    codeterm_types::config::provider_accounts::IMPLICIT_ACCOUNT.into()
                }),
            account_namespace: self.restorable_launch.account_namespace.clone(),
            session_id: self.agent_session_id.clone().filter(|id| !id.is_empty())?,
            model: self.agent_session_model.clone(),
            cwd: self
                .cwd
                .as_deref()
                .map(codeterm_paths::strip_verbatim_prefix),
        })
    }

    pub fn fresh_context_reading(&self) -> Option<&TurnContext> {
        self.visible_context_reading().filter(|reading| {
            reading
                .observation
                .as_ref()
                .is_none_or(|observation| !observation.last_known)
        })
    }

    pub fn visible_context_reading(&self) -> Option<&TurnContext> {
        let reading = self.context.as_ref()?;
        if let Some(observation) = &reading.observation {
            let mut normalized = observation.clone();
            normalized.cwd = observation
                .cwd
                .as_deref()
                .map(codeterm_paths::strip_verbatim_prefix);
            let mut expected = self.context_observation(observation.captured_at_ms)?;
            expected.last_known = observation.last_known;
            if (observation.captured_at_ms == 0 && !observation.last_known)
                || observation.captured_at_ms > 8_640_000_000_000_000
                || normalized != expected
            {
                return None;
            }
        }
        Some(reading)
    }

    pub fn record_context_reading(&mut self, mut incoming: TurnContext, at_ms: u64) -> bool {
        incoming.observation = self
            .fresh_context_reading()
            .and_then(|reading| reading.observation.clone());
        if self.context.as_ref() == Some(&incoming) {
            return false;
        }
        incoming.observation = self.context_observation(at_ms);
        self.context = Some(incoming);
        true
    }

    pub fn record_context_replay(&mut self, mut incoming: TurnContext) -> bool {
        if !incoming.valid() || self.visible_context_reading().is_some() {
            return false;
        }
        if incoming.observation.is_none() {
            incoming.observation = self.context_observation(0).map(|mut observation| {
                observation.last_known = true;
                observation
            });
        }
        let previous = self.context.clone();
        self.restore_context_reading(Some(incoming));
        self.context != previous
    }

    pub fn saved_context_reading(&self) -> Option<TurnContext> {
        let mut reading = self
            .visible_context_reading()
            .filter(|reading| reading.valid())?
            .clone();
        let observation = reading.observation.as_mut()?;
        observation.cwd = observation
            .cwd
            .as_deref()
            .map(codeterm_paths::strip_verbatim_prefix);
        Some(reading)
    }

    pub fn restore_context_reading(&mut self, reading: Option<TurnContext>) {
        self.context = reading;
        self.context = self.saved_context_reading().map(|mut reading| {
            if let Some(observation) = reading.observation.as_mut() {
                observation.last_known = true;
            }
            reading.cost_usd = None;
            reading.tokens_per_sec = None;
            reading
        });
    }
}
