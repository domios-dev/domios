use crate::service::ServiceContext;
use codeterm_pty::pty::input_mode::{encode_action_key, encode_key_frame, KeyReader};

impl ServiceContext {
    pub fn encode_pty_action_key(&self, tab_id: &str, key: &str) -> Option<Vec<u8>> {
        let pty_id = self.resolve_pty_id(tab_id).ok();
        let (win32, reader) = pty_id
            .as_deref()
            .map_or((false, KeyReader::LineEditor), |pty_id| {
                (
                    self.screen_state.win32_input_mode(pty_id),
                    self.pty_key_reader(pty_id),
                )
            });
        encode_action_key(key, cfg!(windows), win32, reader)
    }

    /// Stop keys, human Esc and Ctrl-C share the encoding of `send --actions`.
    pub fn encode_provider_control_key(&self, pty_id: &str, frame: &[u8]) -> Option<Vec<u8>> {
        if !cfg!(windows) || !matches!(frame, b"\x03" | b"\x1b") {
            return None;
        }
        encode_key_frame(
            frame,
            true,
            self.screen_state.win32_input_mode(pty_id),
            self.pty_key_reader(pty_id),
        )
    }

    fn pty_key_reader(&self, pty_id: &str) -> KeyReader {
        let mux = self.mux.read();
        let hosts_agent = mux
            .tab_id_for_pty(pty_id)
            .and_then(|tab_id| mux.get_tab(&tab_id))
            .is_some_and(|tab| tab.agent_type.is_some());
        if hosts_agent {
            KeyReader::Program
        } else {
            KeyReader::LineEditor
        }
    }
}

#[cfg(test)]
mod tests;
