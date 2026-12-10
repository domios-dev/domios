use crate::{
    state::{Pending, Queued, State, BATCH_CAP, QUEUE_CAP, RETRY_DELAYS_MS},
    AnalyticsSink, Config, Consent, Counters, DeliveryEvent, DeliveryResult, Event, InstallKind,
    Mode,
};
use serde::Serialize;
use std::{path::PathBuf, sync::Arc};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize)]
pub struct Status {
    pub vendor_available: bool,
    pub amplitude_test_key_fingerprint: &'static str,
    pub amplitude_prod_key_fingerprint: &'static str,
    pub consent: Consent,
    pub config: Config,
    pub queued: usize,
    pub has_device_id: bool,
    pub has_user_id: bool,
    pub counters: Counters,
}

pub(crate) struct Engine {
    pub state: State,
    path: PathBuf,
    pub sink: Box<dyn AnalyticsSink>,
}

impl Engine {
    pub fn open(path: PathBuf, config: Config) -> Result<Self, String> {
        let mut state = State::read(&path)?;
        state.user_id = None;
        if state.consent == Consent::Off {
            state.clear();
            // A new install that stays opted out across a restart opts in late, not during onboarding.
            if !state.first_run_recorded && state.first_run_install == Some(InstallKind::New) {
                state.first_run_install = Some(InstallKind::LateOptIn);
            }
        }
        if state.config.project != config.project
            || state.config.zone != config.zone
            || config.mode == Mode::Off
        {
            state.counters.dropped_config += state.queue.len() as u64;
            state.queue.clear();
        }
        while state.queue.len() > QUEUE_CAP {
            state.queue.pop_front();
            state.counters.dropped_oldest += 1;
        }
        state.config = config;
        state.save(&path)?;
        let sink = crate::sinks::from_config(
            config,
            Arc::new(|_| Err("analytics credential unavailable".into())),
        )?;
        Ok(Self { state, path, sink })
    }

    pub fn status(&self) -> Status {
        Status {
            vendor_available: self.state.config.mode == Mode::Amplitude && self.sink.available(),
            amplitude_test_key_fingerprint: crate::AMPLITUDE_TEST_KEY_FINGERPRINT,
            amplitude_prod_key_fingerprint: crate::AMPLITUDE_PROD_KEY_FINGERPRINT,
            consent: self.state.consent,
            config: self.state.config,
            queued: self.state.queue.len(),
            has_device_id: self.state.device_id.is_some(),
            has_user_id: self.state.user_id.is_some(),
            counters: self.state.counters.clone(),
        }
    }

    fn commit(&mut self, next: State) -> Result<(), String> {
        if let Err(error) = next.save(&self.path) {
            self.state.clear();
            return Err(error);
        }
        self.state = next;
        Ok(())
    }

    pub fn consent(&mut self, consent: Consent) -> Result<Status, String> {
        let mut next = self.state.clone();
        match consent {
            Consent::On => {
                next.consent = Consent::On;
                if next.device_id.is_none() {
                    next.device_id = Some(Uuid::new_v4());
                }
            }
            Consent::Off => next.clear(),
        }
        self.commit(next)?;
        Ok(self.status())
    }

    pub fn identity(&mut self, uid: Option<String>) -> Result<(), String> {
        if self.state.consent == Consent::Off {
            return Ok(());
        }
        if uid
            .as_deref()
            .is_some_and(|uid| !crate::state::valid_uid(uid))
        {
            return Err("invalid account uid".into());
        }
        let mut next = self.state.clone();
        next.user_id = uid;
        self.commit(next)
    }

    pub fn remember_first_run_time(&mut self, time: u64) {
        if self.state.first_run_recorded {
            return;
        }
        let mut changed = false;
        if self.state.first_run_time.is_none() {
            self.state.first_run_time = Some(time);
            changed = true;
        }
        if self.state.first_run_install.is_none() {
            // Settings that predate this install's first startup belong to an upgrade or a late opt-in.
            self.state.first_run_install = Some(if self.state.consent == Consent::On {
                InstallKind::Upgrade
            } else {
                InstallKind::LateOptIn
            });
            changed = true;
        }
        if changed {
            let _ = self.state.save(&self.path);
        }
    }

    /// Queues the install's first General Agent start, or keeps it as a local marker until consent is On.
    pub fn first_agent(&mut self, event: Event, now: u64) -> Result<bool, String> {
        if self.state.consent == Consent::On && self.sink.enabled() {
            return self.enqueue(event, now);
        }
        if self.state.first_agent.is_none() {
            let mut next = self.state.clone();
            next.first_agent = Some(Pending { time: now, event });
            self.commit(next)?;
        }
        Ok(false)
    }

    pub fn replay_first_agent(&mut self, now: u64) -> Result<(), String> {
        if self.state.consent != Consent::On
            || !self.sink.enabled()
            || self.state.first_agent.is_none()
        {
            return Ok(());
        }
        let mut next = self.state.clone();
        if let Some(pending) = next.first_agent.take() {
            push(&mut next, pending.event, pending.time, now);
        }
        self.commit(next)
    }

    pub fn enqueue(&mut self, event: Event, now: u64) -> Result<bool, String> {
        self.enqueue_on_day(event, now, chrono::Local::now().date_naive())
    }
    pub fn enqueue_on_day(
        &mut self,
        event: Event,
        now: u64,
        day: chrono::NaiveDate,
    ) -> Result<bool, String> {
        if matches!(event, Event::AppStarted { .. }) {
            self.remember_first_run_time(now);
        }
        if self.state.consent != Consent::On || !self.sink.enabled() {
            return Ok(false);
        }
        if matches!(event, Event::ActiveDay { .. }) && self.state.last_active_day == Some(day) {
            return Ok(false);
        }
        let mut next = self.state.clone();
        if matches!(event, Event::ActiveDay { .. }) {
            next.last_active_day = Some(day);
        }
        let mut events: Vec<(Event, u64)> = Vec::with_capacity(3);
        if let Event::AppStarted {
            version, platform, ..
        } = &event
        {
            if !next.first_run_recorded
                && !next
                    .queue
                    .iter()
                    .any(|queued| matches!(queued.event, Event::AppFirstRun { .. }))
            {
                let first_run_time = next.first_run_time.unwrap_or(now);
                next.first_run_time = Some(first_run_time);
                events.push((
                    Event::AppFirstRun {
                        version: *version,
                        platform: *platform,
                        install: Some(next.first_run_install.unwrap_or(InstallKind::Upgrade)),
                    },
                    first_run_time,
                ));
            }
            events.push((Event::AppOpened {}, now));
        }
        let startup = matches!(event, Event::AppStarted { .. });
        events.push((event, now));
        if startup {
            if let Some(pending) = next.first_agent.take() {
                events.push((pending.event, pending.time));
            }
        }
        for (event, event_time) in events {
            push(&mut next, event, event_time, now);
        }
        self.commit(next)?;
        Ok(true)
    }

    pub fn deadline(&self) -> Option<u64> {
        if self.state.consent != Consent::On || !self.sink.enabled() {
            return None;
        }
        self.state.queue.front().map(|event| event.retry_at)
    }

    pub fn deliver(&mut self, now: u64) -> Result<(), String> {
        if self.deadline().is_none_or(|deadline| deadline > now) {
            return Ok(());
        }
        let batch: Vec<_> = self
            .state
            .queue
            .iter()
            .take(BATCH_CAP)
            .take_while(|event| event.retry_at <= now)
            .cloned()
            .collect();
        let device_id = self
            .state
            .device_id
            .ok_or("analytics device identity missing")?;
        let events: Vec<_> = batch
            .iter()
            .map(|event| DeliveryEvent {
                insert_id: event.insert_id,
                device_id,
                user_id: event.user_id.clone(),
                time: event.time,
                event: event.event.clone(),
            })
            .collect();
        let result = self.sink.deliver(&events);
        if result == DeliveryResult::Unavailable {
            return Err("analytics sink unavailable".into());
        }
        let mut next = self.state.clone();
        if matches!(
            result,
            DeliveryResult::Delivered | DeliveryResult::InvalidPayload
        ) {
            for _ in &batch {
                next.queue.pop_front();
            }
            if result == DeliveryResult::Delivered {
                next.counters.delivered += batch.len() as u64;
                if batch
                    .iter()
                    .any(|queued| matches!(queued.event, Event::AppFirstRun { .. }))
                {
                    next.first_run_recorded = true;
                    next.first_run_time = None;
                    next.first_run_install = None;
                }
            } else {
                next.counters.dropped_payload += batch.len() as u64;
            }
        } else {
            let mut exhausted = 0;
            for event in next.queue.iter_mut().take(batch.len()) {
                if let Some(delay) = RETRY_DELAYS_MS.get(event.failures) {
                    event.retry_at = now.saturating_add(*delay);
                    event.failures += 1;
                } else {
                    exhausted += 1;
                }
            }
            for _ in 0..exhausted {
                next.queue.pop_front();
            }
            next.counters.retry_exhausted += exhausted;
        }
        self.commit(next)
    }
}

fn push(next: &mut State, event: Event, time: u64, now: u64) {
    next.queue.push_back(Queued {
        insert_id: Uuid::new_v4(),
        time,
        event,
        user_id: next.user_id.clone(),
        failures: 0,
        retry_at: now,
    });
    if next.queue.len() > QUEUE_CAP {
        next.queue.pop_front();
        next.counters.dropped_oldest += 1;
    }
}
