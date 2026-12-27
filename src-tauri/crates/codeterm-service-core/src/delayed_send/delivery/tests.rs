use super::*;
use crate::multiplexer::state::MultiplexerState;

#[test]
fn restored_shell_and_agent_delayed_sends_require_their_own_ready_stage() {
    let (mut mux, id) = MultiplexerState::new();
    let tab = mux.get_tab_mut(&id).unwrap();
    tab.restored_from_snapshot = true;
    tab.pty_id = Some("replacement-pty".into());
    for (stage, expected) in [
        (None, [false, false]),
        (Some(BootStage::PtyStarting), [false, false]),
        (Some(BootStage::PtySpawned), [false, false]),
        (Some(BootStage::ReaderReady), [false, false]),
        (Some(BootStage::PtyReattached), [false, false]),
        (Some(BootStage::ShellReady), [true, false]),
        (Some(BootStage::AgentReady), [false, true]),
        (Some(BootStage::SpawnFailed), [false, false]),
    ] {
        for (agent, expected) in expected.into_iter().enumerate() {
            tab.agent_type = (agent == 1).then(|| "opaque-provider".into());
            tab.boot_stage = stage;
            assert_eq!(
                recipient_ready(tab),
                expected,
                "agent={agent} stage={stage:?}"
            );
        }
    }
}
