use super::ServiceContext;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TabInputError {
    CuratorReadOnly,
    ConciergeReadOnly { friend: String },
}

impl std::fmt::Display for TabInputError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::CuratorReadOnly => f.write_str("curator_read_only: Curator round, read-only"),
            Self::ConciergeReadOnly { friend } => write!(
                f,
                "concierge_read_only: Concierge for {friend} — message {friend} in Neighbors"
            ),
        }
    }
}

fn authorize(
    curator: bool,
    source: Option<&str>,
    owner: Option<&str>,
) -> Result<(), TabInputError> {
    if curator && (source.is_none() || source != owner) {
        return Err(TabInputError::CuratorReadOnly);
    }
    Ok(())
}

impl ServiceContext {
    pub fn require_closed_chat_input_ready(&self, target: &str) -> Result<(), String> {
        use super::tab_transport_chat::{
            closed_chat_context_refusal, needs_closed_chat_context_proof,
        };
        if self.provider_switch_holds_sends(target) {
            return Ok(());
        }
        let provider = {
            let mux = self.mux.read();
            mux.resolve_tab_id(target)
                .and_then(|id| mux.get_tab(&id))
                .filter(|tab| needs_closed_chat_context_proof(tab))
                .map(|tab| tab.agent_type.clone())
        };
        if provider.is_some_and(|provider| {
            !provider.is_some_and(|id| super::agent_runtime::engine::requested(self, &id))
        }) {
            return Err(closed_chat_context_refusal());
        }
        Ok(())
    }

    pub(crate) fn require_enveloped_input_allowed(
        &self,
        target: &str,
        envelope: &super::messenger::MessageEnvelope,
    ) -> Result<(), String> {
        self.require_closed_chat_input_ready(target)?;
        if envelope.kind == super::messenger::MessageKind::System {
            return Ok(());
        }
        if envelope.neighbor_message.is_some() {
            let mux = self.mux.read();
            let id = mux.resolve_tab_id(target);
            let authority = id
                .as_deref()
                .and_then(|id| mux.get_tab(id))
                .and_then(|tab| tab.neighbor_authority.as_ref());
            if authority.is_some_and(|authority| {
                authority.root_tab_id.is_none()
                    && envelope.from_neighbor.as_deref() == Some(authority.friendship_id.as_str())
            }) {
                return Ok(());
            }
        }
        self.require_tab_input_allowed(target, Some(&envelope.from_tab))
    }

    pub(crate) fn require_admitted_input_allowed(
        &self,
        target: &str,
        send_id: Option<&str>,
    ) -> Result<(), String> {
        self.require_closed_chat_input_ready(target)?;
        let routed = send_id
            .and_then(|id| self.chat_send_ledger.status(id))
            .is_some_and(|status| status.tab_id == target && status.system_send.is_some());
        if routed {
            return Ok(());
        }
        self.require_tab_input_allowed(target, None)
    }

    pub fn require_tab_input_allowed(
        &self,
        target: &str,
        source: Option<&str>,
    ) -> Result<(), String> {
        let (id, curator, source, friendship) = {
            let mux = self.mux.read();
            let id = mux
                .resolve_tab_id(target)
                .or_else(|| mux.tab_id_for_pty(target));
            if let Some(refusal) = id.as_deref().and_then(|id| mux.tab_write_lock(id)) {
                return Err(refusal.to_string());
            }
            let curator = id
                .as_deref()
                .and_then(|id| mux.get_tab(id))
                .is_some_and(|tab| tab.role_profile.as_deref() == Some("curator"));
            let source = source.and_then(|id| mux.resolve_tab_id(id));
            let friendship = id
                .as_deref()
                .and_then(|id| mux.get_tab(id))
                .and_then(|tab| tab.neighbor_authority.as_ref())
                .filter(|authority| authority.root_tab_id.is_none())
                .map(|authority| authority.friendship_id.clone());
            (id, curator, source, friendship)
        };
        if let Some(friendship) = friendship {
            let friend = self
                .neighbors()
                .neighbor_friend_display_name(&friendship)
                .unwrap_or_else(|| "your friend".into());
            return Err(TabInputError::ConciergeReadOnly { friend }.to_string());
        }
        let owner = if curator {
            id.and_then(|id| {
                self.try_ext::<super::curator_runtime::CuratorTabs>()
                    .and_then(|index| index.0.read().get(&id).cloned())
            })
            .and_then(|plan| self.plan_store.owner_of(&plan))
            .and_then(|owner| owner.tab_id)
        } else {
            None
        };
        authorize(curator, source.as_deref(), owner.as_deref()).map_err(|error| error.to_string())
    }
}

#[cfg(test)]
mod tests;
