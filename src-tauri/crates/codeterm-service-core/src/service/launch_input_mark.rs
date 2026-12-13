//! Records that an agent launch admitted input on its own PTY, keyed by the
//! launch's binding nonce. Recorded before the bytes are written, so a launch
//! without a record has never been offered a user turn.

use crate::multiplexer::commands::MuxState;
use crate::multiplexer::types::Tab;

pub fn mark_tab_input(mux: &MuxState, tab_id: &str) {
    let unmarked = mux.read().get_tab(tab_id).is_some_and(needs_mark);
    if unmarked {
        if let Some(tab) = mux.write().get_tab_mut(tab_id) {
            mark(tab);
        }
    }
}

pub fn mark_pty_input(mux: &MuxState, pty_id: &str) {
    let tab_id = {
        let mux = mux.read();
        mux.tab_id_for_pty(pty_id).filter(|tab_id| {
            mux.get_tab(tab_id)
                .is_some_and(|tab| tab.pty_id.as_deref() == Some(pty_id) && needs_mark(tab))
        })
    };
    if let Some(tab_id) = tab_id {
        if let Some(tab) = mux.write().get_tab_mut(&tab_id) {
            if tab.pty_id.as_deref() == Some(pty_id) {
                mark(tab);
            }
        }
    }
}

/// Records input for one launch, only while the tab still carries its nonce.
pub fn mark_launch_input(mux: &MuxState, tab_id: &str, binding_nonce: &str) {
    if let Some(tab) = mux.write().get_tab_mut(tab_id) {
        if tab.session_binding_nonce.as_deref() == Some(binding_nonce) {
            mark(tab);
        }
    }
}

/// A launch that writes its own first turn (a startup, assigned or fallback turn,
/// or a task passed in argv) or resumes a conversation admits input by construction.
pub(crate) fn launch_carries_turn(
    registry: &crate::agent::registry::AgentRegistry,
    provider: &str,
    startup_turn: bool,
    task: Option<&str>,
    resumes_session: bool,
) -> bool {
    startup_turn
        || resumes_session
        || registry.with_provider(provider, |provider| {
            let task = crate::service::launch_delivery::command_task(provider, task);
            task.task_is_first_turn && task.text.is_some()
        }) == Some(true)
}

// Keystrokes arrive per byte; the write lock is taken once per launch.
fn needs_mark(tab: &Tab) -> bool {
    tab.agent_type.is_some()
        && tab.session_binding_nonce.is_some()
        && tab.input_launch_nonce != tab.session_binding_nonce
}

fn mark(tab: &mut Tab) {
    if needs_mark(tab) {
        tab.input_launch_nonce = tab.session_binding_nonce.clone();
    }
}

/// The launch bound to the tab's current nonce has admitted input.
pub fn current_launch_admitted_input(tab: &Tab) -> bool {
    tab.input_launch_nonce.is_some() && tab.input_launch_nonce == tab.session_binding_nonce
}

/// Terminal-originated bytes carry keyboard input beyond focus and mouse reports.
pub fn carries_keyboard_input(bytes: &[u8]) -> bool {
    let mut rest = bytes;
    while !rest.is_empty() {
        let Some(len) = report_len(rest) else {
            return true;
        };
        rest = &rest[len..];
    }
    false
}

fn report_len(bytes: &[u8]) -> Option<usize> {
    let csi = bytes.strip_prefix(b"\x1b[")?;
    match csi.first()? {
        b'I' | b'O' => Some(3),
        b'M' if csi.len() >= 4 => Some(6),
        b'<' => {
            let end = csi[1..]
                .iter()
                .position(|byte| !(byte.is_ascii_digit() || *byte == b';'))?;
            matches!(csi[1 + end], b'M' | b'm').then_some(2 + 1 + end + 1)
        }
        _ => None,
    }
}

#[cfg(test)]
#[path = "launch_input_mark/tests.rs"]
mod tests;
