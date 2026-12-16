use super::{messenger::MessageEnvelope, ServiceContext};

pub const PAYLOAD_TOO_LARGE_PREFIX: &str = "payload_too_large:";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MessageLimitAdvice {
    AttachAsFile,
    CliSend,
}

pub fn format_message_limit_refusal(
    bytes: usize,
    limit: usize,
    advice: MessageLimitAdvice,
) -> String {
    match advice {
        MessageLimitAdvice::AttachAsFile => format!(
            "This message is too long for this agent ({bytes} bytes, limit {limit} bytes). Attach the text as a file instead."
        ),
        MessageLimitAdvice::CliSend => format!(
            "This message is too long for this agent ({bytes} bytes, limit {limit} bytes). Write the text to a file and share it with --attach <path>, or send a shorter message naming the file path."
        ),
    }
}

pub fn format_message_limit_error(
    bytes: usize,
    limit: usize,
    advice: MessageLimitAdvice,
) -> String {
    format!(
        "{PAYLOAD_TOO_LARGE_PREFIX} {}",
        format_message_limit_refusal(bytes, limit, advice)
    )
}

fn min_positive(a: Option<usize>, b: Option<usize>) -> Option<usize> {
    match (a.filter(|&n| n > 0), b.filter(|&n| n > 0)) {
        (Some(x), Some(y)) => Some(x.min(y)),
        (Some(x), None) => Some(x),
        (None, Some(y)) => Some(y),
        (None, None) => None,
    }
}

impl ServiceContext {
    /// Declared single-message UTF-8 byte ceiling for this tab's active provider/profile.
    /// Returns `None` when undeclared so callers keep byte-identical behaviour.
    pub fn tab_max_message_bytes(&self, tab_id: &str) -> Option<usize> {
        let (provider_id, launch_profile) = {
            let mux = self.mux.read();
            let resolved = mux.resolve_tab_id(tab_id)?;
            let tab = mux.get_tab(&resolved)?;
            (
                tab.agent_type.clone()?,
                super::agent_runtime::launch_profile::of_tab(tab),
            )
        };
        self.agent_registry
            .with_provider(&provider_id, |provider| {
                provider
                    .agent_runtime()
                    .and_then(|runtime| {
                        runtime.effective_max_message_bytes(launch_profile.as_deref())
                    })
                    .or_else(|| provider.max_message_bytes())
            })
            .flatten()
            .filter(|&limit| limit > 0)
    }

    pub fn check_message_limit(
        &self,
        tab_id: &str,
        bytes: usize,
        advice: MessageLimitAdvice,
    ) -> Result<(), String> {
        if let Some(limit) = self.tab_max_message_bytes(tab_id) {
            if bytes > limit {
                return Err(format_message_limit_error(bytes, limit, advice));
            }
        }
        Ok(())
    }

    /// Combined byte threshold at which routed envelopes and agent reports spill into
    /// the recipient tab's AgentPad inbox instead of being dropped or truncated.
    pub(crate) fn routed_body_spill_limit(&self, tab_id: &str) -> Option<usize> {
        let (provider_id, launch_profile) = {
            let mux = self.mux.read();
            let resolved = mux.resolve_tab_id(tab_id)?;
            let tab = mux.get_tab(&resolved)?;
            (
                tab.agent_type.clone()?,
                super::agent_runtime::launch_profile::of_tab(tab),
            )
        };
        self.agent_registry
            .with_provider(&provider_id, |provider| {
                let paste = provider.paste_limit_bytes();
                let message = provider
                    .agent_runtime()
                    .and_then(|runtime| {
                        runtime.effective_max_message_bytes(launch_profile.as_deref())
                    })
                    .or_else(|| provider.max_message_bytes());
                min_positive(paste, message)
            })
            .flatten()
    }

    /// Exact UTF-8 byte length that `Messenger` would deliver to `target` for `envelope` + `body`.
    pub(crate) fn delivered_routed_bytes(
        &self,
        target: &str,
        envelope: &MessageEnvelope,
        body: &str,
    ) -> usize {
        let wraps_frame = {
            let mux = self.mux.read();
            let resolved = mux
                .resolve_tab_id(target)
                .unwrap_or_else(|| target.to_string());
            mux.get_tab(&resolved).is_some_and(|tab| {
                tab.is_chat_backend() || tab.agent_type.is_some() || tab.agent_booting
            })
        };
        if wraps_frame {
            super::messenger::Messenger::from(envelope.clone())
                .framed_delivery(body)
                .to_message()
                .len()
        } else {
            body.len()
        }
    }
}

#[cfg(test)]
mod tests;
