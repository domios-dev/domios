use super::*;
use crate::multiplexer::state::MultiplexerState;

#[test]
fn restored_shell_uses_live_pty_admission_without_prompt_markers_and_agent_still_requires_ready() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.restored_from_snapshot = true;
    let pty = Some("replacement-pty");
    for (stage, tab_pty, live_pty, expected) in [
        (None, None, None, [false, false]),
        (Some(BootStage::PtyStarting), None, None, [false, false]),
        (Some(BootStage::PtyStarting), pty, None, [false, false]),
        (Some(BootStage::ReaderReady), pty, None, [false, false]),
        (Some(BootStage::PtyReattached), pty, None, [false, false]),
        (None, pty, pty, [true, false]),
        (Some(BootStage::PtyReattached), pty, pty, [true, false]),
        (Some(BootStage::ShellReady), pty, pty, [true, false]),
        (Some(BootStage::AgentReady), pty, pty, [true, true]),
        (Some(BootStage::SpawnFailed), None, None, [false, false]),
        (
            Some(BootStage::PtyReattached),
            pty,
            Some("old-pty"),
            [false, false],
        ),
    ] {
        for (agent, expected) in expected.into_iter().enumerate() {
            tab.agent_type = (agent == 1).then(|| "opaque-provider".into());
            tab.pty_id = tab_pty.map(str::to_owned);
            tab.boot_stage = stage;
            assert_eq!(
                recipient_ready(tab, live_pty),
                expected,
                "agent={agent} stage={stage:?} tab_pty={tab_pty:?} live_pty={live_pty:?}"
            );
        }
    }
}
