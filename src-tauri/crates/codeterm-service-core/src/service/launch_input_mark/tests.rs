use super::*;

#[test]
fn focus_and_mouse_reports_are_not_keyboard_input() {
    for report in [
        b"\x1b[I".as_slice(),
        b"\x1b[O",
        b"\x1b[I\x1b[O",
        b"\x1b[M #!",
        b"\x1b[<0;10;20M",
        b"\x1b[<64;3;4m\x1b[O",
    ] {
        assert!(!carries_keyboard_input(report), "{report:?}");
    }
    for input in [
        b"a".as_slice(),
        b"\r",
        b"\x1b",
        b"\x1b[A",
        b"\x1b[Ix",
        b"\x1b[<0;10",
    ] {
        assert!(carries_keyboard_input(input), "{input:?}");
    }
}

#[test]
fn input_is_recorded_against_the_launch_that_admitted_it() {
    let (mut mux, id) = crate::multiplexer::state::MultiplexerState::new();
    mux.link_pty(&id, "owned-pty".into());
    mux.get_tab_mut(&id).unwrap().session_binding_nonce = Some("launch-a".into());
    let mux: MuxState =
        std::sync::Arc::new(codeterm_util::lock_hold::TimedRwLock::new("mux-test", mux));

    mark_pty_input(&mux, "owned-pty");
    assert!(
        !current_launch_admitted_input(mux.read().get_tab(&id).unwrap()),
        "a shell without an agent records nothing"
    );

    mux.write().get_tab_mut(&id).unwrap().agent_type = Some("fixture".into());
    mark_pty_input(&mux, "foreign-pty");
    assert!(!current_launch_admitted_input(
        mux.read().get_tab(&id).unwrap()
    ));
    mark_pty_input(&mux, "owned-pty");
    assert!(current_launch_admitted_input(
        mux.read().get_tab(&id).unwrap()
    ));

    mux.write().get_tab_mut(&id).unwrap().session_binding_nonce = Some("launch-b".into());
    assert!(
        !current_launch_admitted_input(mux.read().get_tab(&id).unwrap()),
        "a new launch starts without input"
    );
    mark_tab_input(&mux, &id);
    assert!(current_launch_admitted_input(
        mux.read().get_tab(&id).unwrap()
    ));
}
