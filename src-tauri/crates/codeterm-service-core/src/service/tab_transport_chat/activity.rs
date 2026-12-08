use super::liveness::BoundSession;
use super::*;
use crate::multiplexer::types::TabBacking;
use codeterm_types::pty::{TabVerdict, TimelineState};

impl ServiceContext {
    pub(super) fn observe_chatbackend_activity(
        &self,
        plugin: &str,
        session: &str,
        bound: &BoundSession,
        delta: &StructuredChat,
    ) {
        let inbound = self.observe_chatbackend_inbound(plugin, session, bound, delta);
        let changed = (|| {
            let Some(done) = delta.done else {
                return false;
            };
            let mut mux = self.mux.write();
            let Some(tab) = mux.get_tab_mut(&bound.tab_id).filter(|tab| {
                tab.session_binding_nonce.as_deref() == Some(bound.binding_nonce.as_str())
                    && matches!(&tab.backing, TabBacking::ChatBackend { plugin_id, session_id }
                        if plugin_id == plugin && session_id == session)
            }) else {
                return false;
            };
            if bound.current().is_err() {
                return false;
            }
            let state = if done {
                TimelineState::Idle
            } else {
                TimelineState::Working
            };
            if tab
                .agent_state
                .as_ref()
                .is_some_and(|live| live.state == state)
            {
                return false;
            }
            tab.agent_state = Some(
                TabVerdict {
                    state,
                    subtype: None,
                }
                .into(),
            );
            true
        })();
        if changed {
            self.emit_state_changed(super::super::MuxEmitCause::RuntimeSignal);
        }
        if inbound {
            self.wake_user_owner(
                &bound.tab_id,
                super::super::parked_user_delivery::UserWake::Readiness,
            );
        } else if changed {
            self.wake_user_owner_on_state_change(&bound.tab_id);
        }
    }
}
