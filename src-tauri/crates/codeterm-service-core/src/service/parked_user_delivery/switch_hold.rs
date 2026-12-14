//! Messages sent while a tab changes provider wait here until the handoff turn is accepted.

use super::*;
use std::collections::HashMap;

const SWITCH_HOLD: &str = "provider_switch_in_progress";

#[derive(Default)]
struct SwitchHolds(parking_lot::Mutex<HashMap<String, TabSwitch>>);

struct TabSwitch {
    holders: usize,
    source: UserSendAuthority,
    /// Sends from this ledger sequence on were made during the switch.
    first_sequence: u64,
    source_retired: bool,
    /// Set once the handoff turn was accepted; outlives the hold for sends still being admitted.
    target: Option<SwitchTarget>,
}

#[derive(Clone)]
struct SwitchTarget {
    provider_id: String,
    session_id: String,
}

/// Holds a tab's sends for one provider switch; nested holders share the outermost one.
pub struct ProviderSwitchSendHold {
    service: super::super::ServiceContext,
    tab_id: String,
}

impl ProviderSwitchSendHold {
    /// The target accepted the handoff turn, so the held sends may follow it.
    pub fn handoff_accepted(&self, provider_id: &str, session_id: &str) {
        self.service.update_switch(&self.tab_id, |switch| {
            switch.target = Some(SwitchTarget {
                provider_id: provider_id.into(),
                session_id: session_id.into(),
            });
        });
    }
}

impl Drop for ProviderSwitchSendHold {
    fn drop(&mut self) {
        self.service.release_switch_hold(&self.tab_id);
    }
}

impl super::super::ServiceContext {
    pub fn hold_sends_for_provider_switch(
        &self,
        tab_id: &str,
    ) -> Result<ProviderSwitchSendHold, String> {
        self.chat_send_ledger
            .restore_before_user_admission(tab_id, || self.restore_durable_user_statuses(tab_id))?;
        let source = self.switch_source_authority(tab_id)?;
        let (_, first_sequence, _) = self.chat_send_ledger.input_revision_for_tab(tab_id);
        let mut holds = self.ext_or_init(SwitchHolds::default).0.lock();
        match holds.get_mut(tab_id).filter(|switch| switch.holders > 0) {
            Some(switch) => switch.holders += 1,
            None => {
                holds.insert(
                    tab_id.into(),
                    TabSwitch {
                        holders: 1,
                        source,
                        first_sequence,
                        source_retired: false,
                        target: None,
                    },
                );
            }
        }
        Ok(ProviderSwitchSendHold {
            service: self.clone(),
            tab_id: tab_id.into(),
        })
    }

    pub fn provider_switch_holds_sends(&self, tab_id: &str) -> bool {
        self.switch_held_source(tab_id).is_some()
    }

    /// The identity a send made during the switch is stored under until the target takes over.
    pub(in crate::service) fn switch_held_source(&self, tab_id: &str) -> Option<UserSendAuthority> {
        let holds = self.try_ext::<SwitchHolds>()?.0.lock();
        let switch = holds.get(tab_id).filter(|switch| switch.holders > 0)?;
        Some(switch.source.clone())
    }

    /// Ends sends queued before the switch. Those made during it wait for the target.
    pub fn end_sends_queued_before_provider_switch(&self, tab_id: &str) -> Result<(), String> {
        let first = self.try_ext::<SwitchHolds>().and_then(|holds| {
            let holds = holds.0.lock();
            let switch = holds.get(tab_id).filter(|switch| switch.holders > 0)?;
            Some(switch.first_sequence)
        });
        match first {
            Some(first) => self.end_held_user_sends(tab_id, HeldSendEnd::QueuedBefore(first)),
            None => self.end_held_user_sends_for_fresh_restart(tab_id),
        }
    }

    pub fn note_provider_switch_source_retired(&self, tab_id: &str) {
        self.update_switch(tab_id, |switch| switch.source_retired = true);
    }

    /// True while a switch owns the tab's sends; each queued one then reports why it waits.
    pub(in crate::service) fn hold_queued_for_switch(&self, tab_id: &str) -> Result<bool, String> {
        if !self.provider_switch_holds_sends(tab_id) {
            return Ok(false);
        }
        for record in self.pending_delivery_payloads.user_sends.queued(tab_id)? {
            self.chat_send_ledger.restore_user_record(&record);
            self.pending_user_send(&record, SWITCH_HOLD);
        }
        Ok(true)
    }

    /// Moves a send made during a finished switch to the target that accepted the handoff.
    pub(in crate::service) fn carry_switched_user_send(
        &self,
        record: &UserSendRecord,
    ) -> Result<Option<UserSendRecord>, String> {
        let tab_id = &record.authority.tab_id;
        let Some(target) = self.switch_target(record) else {
            return Ok(None);
        };
        if self
            .chat_send_ledger
            .user_payload_may_have_been_written(&record.send_id)
        {
            return Ok(None);
        }
        let Ok(authority) = self.user_send_authority(tab_id) else {
            return Ok(None);
        };
        if authority.provider_id != target.provider_id
            || authority.observed_session_id.as_deref() != Some(target.session_id.as_str())
        {
            return Ok(None);
        }
        let store = &self.pending_delivery_payloads.user_sends;
        let pty = !super::super::agent_runtime::requested_for_tab(self, tab_id);
        let follow_up = self.user_send_follow_up(&authority.provider_id, &store.prepared(record)?);
        let Some(carried) = store.carry_switched_send(record, authority, follow_up, pty)? else {
            return Ok(None);
        };
        drop(
            self.chat_send_ledger
                .take_user_submit_claim(&record.send_id),
        );
        if !self.chat_send_ledger.rebind_queued_user_authority(
            &record.send_id,
            &record.authority,
            &carried.authority,
        ) {
            return Err("switched user authority has no matching held ledger admission".into());
        }
        log::debug!(
            "[chat-send] carried send over provider switch tab={tab_id} send_id={}",
            carried.send_id
        );
        Ok(Some(carried))
    }

    fn switch_target(&self, record: &UserSendRecord) -> Option<SwitchTarget> {
        if record.state != UserSendState::Queued || record.handoff_session.is_some() {
            return None;
        }
        let holds = self.try_ext::<SwitchHolds>()?.0.lock();
        let switch = holds.get(&record.authority.tab_id)?;
        (switch.holders == 0
            && record.ledger_sequence >= switch.first_sequence
            && record.authority.provider_id == switch.source.provider_id
            && record.authority.binding_nonce == switch.source.binding_nonce)
            .then(|| switch.target.clone())
            .flatten()
    }

    fn update_switch(&self, tab_id: &str, update: impl FnOnce(&mut TabSwitch)) {
        let Some(holds) = self.try_ext::<SwitchHolds>() else {
            return;
        };
        if let Some(switch) = holds
            .0
            .lock()
            .get_mut(tab_id)
            .filter(|switch| switch.holders > 0)
        {
            update(switch);
        }
    }

    fn switch_source_authority(&self, tab_id: &str) -> Result<UserSendAuthority, String> {
        if let Ok(authority) = self.resolve_user_send_authority(tab_id, true, None) {
            return Ok(authority);
        }
        // A sleeping source may have no launch; the send then follows its recorded session.
        let mux = self.mux.read();
        let tab = mux.get_tab(tab_id).ok_or("tab not found")?;
        Ok(UserSendAuthority {
            tab_id: tab_id.into(),
            pty_id: None,
            binding_nonce: format!("provider-switch:{}", uuid::Uuid::new_v4()),
            pty_session_generation: None,
            provider_id: tab.agent_type.clone().unwrap_or_default(),
            session_id: None,
            observed_session_id: tab.agent_session_id.clone(),
            prelaunch: true,
        })
    }

    fn release_switch_hold(&self, tab_id: &str) {
        let Some(holds) = self.try_ext::<SwitchHolds>() else {
            return;
        };
        let (source_nonce, source_retired) = {
            let mut holds = holds.0.lock();
            let Some(switch) = holds.get_mut(tab_id) else {
                return;
            };
            if switch.holders > 1 {
                switch.holders -= 1;
                return;
            }
            (
                switch
                    .target
                    .is_none()
                    .then(|| switch.source.binding_nonce.clone()),
                switch.source_retired,
            )
        };
        if let Some(nonce) = source_nonce.clone().filter(|_| source_retired) {
            // The target never got the context, so no message may open its conversation.
            if let Err(error) = self.end_held_user_sends(tab_id, HeldSendEnd::Launch(Some(nonce))) {
                log::error!("[chat-send] tab={tab_id} held switch sends not settled: {error}");
            }
        }
        {
            let mut holds = holds.0.lock();
            if let Some(switch) = holds.get_mut(tab_id) {
                switch.holders = switch.holders.saturating_sub(1);
                if switch.holders > 0 {
                    return;
                }
                if switch.target.is_none() {
                    holds.remove(tab_id);
                }
            }
        }
        let refused_before_retirement = source_nonce.is_some() && !source_retired;
        if refused_before_retirement
            && self
                .pending_delivery_payloads
                .user_sends
                .has_unsettled(tab_id)
        {
            // Admission skipped the usual wake of a sleeping source.
            if let Err(error) = self.prepare_user_send_target(tab_id) {
                log::warn!("[chat-send] tab={tab_id} held sends wait for the source: {error}");
            }
        }
        self.wake_user_owner_on_state_change(tab_id);
        self.wake_agent_deliveries_on_state_change(tab_id);
    }
}

#[cfg(test)]
mod tests;
