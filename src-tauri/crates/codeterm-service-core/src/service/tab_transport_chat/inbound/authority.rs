use super::*;
use crate::service::chat_send_transaction::ExpectedChatRecipient;
use crate::service::pending_delivery_payloads::user_sends::UserSendAuthority;

pub(super) fn bound_for_tab(
    svc: &ServiceContext,
    tab: &str,
) -> Option<(String, String, Arc<BoundSession>)> {
    if crate::service::agent_runtime::requested_for_tab(svc, tab) {
        return None;
    }
    let (plugin, session) = svc.tab_chat_backing(tab)?;
    let bound = svc.chatbackend_bound_session(&plugin, &session).ok()?;
    (bound.tab_id == tab && bound.provider.supports_inbound_boundary())
        .then_some((plugin, session, bound))
}

pub(super) fn current(
    svc: &ServiceContext,
    plugin: &str,
    session: &str,
    bound: &BoundSession,
) -> bool {
    if bound.current().is_err()
        || !svc
            .chatbackend_bound_session(plugin, session)
            .is_ok_and(|active| std::ptr::eq(active.as_ref(), bound))
    {
        return false;
    }
    let owner = svc.pending_delivery_payloads.user_sends.tab(&bound.tab_id);
    if owner.revoked.load(Ordering::Acquire) || owner.failed.load(Ordering::Acquire) {
        return false;
    }
    svc.mux.read().get_tab(&bound.tab_id).is_some_and(|tab| {
        tab.session_binding_nonce.as_deref() == Some(bound.binding_nonce.as_str())
            && tab.agent_type.as_deref() == Some(plugin)
            && tab.agent_session_id.as_deref() == Some(session)
            && tab.launch_session_authenticated()
            && matches!(&tab.backing, crate::multiplexer::types::TabBacking::ChatBackend {
                plugin_id, session_id
            } if plugin_id == plugin && session_id == session)
    })
}

impl ServiceContext {
    pub(crate) fn chatbackend_inbound_supported(&self, tab: &str) -> bool {
        bound_for_tab(self, tab).is_some()
    }

    pub(crate) fn chatbackend_inbound_authority(
        &self,
        tab: &str,
        expected: Option<&ExpectedChatRecipient>,
    ) -> Result<Option<UserSendAuthority>, String> {
        let Some((plugin, session, bound)) = bound_for_tab(self, tab) else {
            return Ok(None);
        };
        if !current(self, &plugin, &session, &bound) {
            return Err("chat backend input binding is not authenticated".into());
        }
        if expected.is_some_and(|expected| {
            self.mux
                .read()
                .get_tab(tab)
                .is_none_or(|tab| !expected.matches(tab))
        }) {
            return Err("The message recipient changed while preparing the message.".into());
        }
        Ok(Some(UserSendAuthority {
            tab_id: tab.into(),
            pty_id: None,
            binding_nonce: bound.binding_nonce.clone(),
            pty_session_generation: None,
            provider_id: plugin,
            session_id: Some(session.clone()),
            observed_session_id: Some(session),
            prelaunch: false,
        }))
    }

    pub(crate) fn chatbackend_inbound_authority_is_current(
        &self,
        authority: &UserSendAuthority,
    ) -> bool {
        self.chatbackend_inbound_authority(&authority.tab_id, None)
            .is_ok_and(|current| current.as_ref() == Some(authority))
    }
}
