use super::*;

impl super::super::ServiceContext {
    pub fn user_send_authority(&self, tab_id: &str) -> Result<UserSendAuthority, String> {
        self.resolve_user_send_authority(tab_id, false, None)
    }

    pub(in crate::service) fn resolve_user_send_authority(
        &self,
        tab_id: &str,
        allow_exited: bool,
        expected: Option<&crate::service::chat_send_transaction::ExpectedChatRecipient>,
    ) -> Result<UserSendAuthority, String> {
        let runtime = crate::service::agent_runtime::requested_for_tab(self, tab_id);
        if !runtime {
            if let Some(authority) = self.chatbackend_inbound_authority(tab_id, expected)? {
                return Ok(authority);
            }
        }
        let (pty_id, binding_nonce, provider_id, session_id, observed_session_id, prelaunch) = {
            let mux = self.mux.read();
            let tab = mux.get_tab(tab_id).ok_or("user send tab is absent")?;
            if expected.is_some_and(|recipient| !recipient.matches(tab)) {
                return Err("The message recipient changed while preparing the message.".into());
            }
            if allow_exited {
                if let Some(authority) = exited_chat_authority(tab) {
                    return Ok(authority);
                }
            }
            if !runtime && !matches!(&tab.backing, crate::multiplexer::types::TabBacking::Pty) {
                return Err("user send owner requires PTY backing".into());
            }
            let session_id = tab.agent_session_id.clone();
            (
                tab.pty_id.clone(),
                tab.session_binding_nonce
                    .clone()
                    .ok_or("user send has no launch nonce")?,
                tab.agent_type
                    .clone()
                    .ok_or("user send has no agent identity")?,
                tab.launch_session_authenticated()
                    .then(|| session_id.clone())
                    .flatten(),
                session_id,
                (tab.pty_id.is_none() || tab.agent_booting) && is_prelaunch_stage(tab.boot_stage),
            )
        };
        let pty_session_generation = pty_id.as_deref().and_then(|pty_id| {
            self.pty
                .lock()
                .get_session(pty_id)
                .map(|session| session.generation)
        });
        Ok(UserSendAuthority {
            tab_id: tab_id.to_string(),
            pty_id,
            binding_nonce,
            pty_session_generation,
            provider_id,
            session_id,
            observed_session_id,
            prelaunch,
        })
    }
}
