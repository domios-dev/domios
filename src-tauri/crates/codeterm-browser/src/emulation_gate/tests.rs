use super::*;

#[test]
fn browser_emulation_gate_withdrawn_message_is_never_written() {
    let wire = Wire::default();
    assert!(!wire.on_wire());
    assert!(wire.withdraw());
    assert!(!wire.claim_for_write());
    assert!(!wire.on_wire());
}

#[test]
fn browser_emulation_gate_written_message_cannot_be_withdrawn() {
    let wire = Wire::default();
    assert!(wire.claim_for_write());
    assert!(wire.on_wire());
    assert!(!wire.withdraw());
    assert!(!wire.claim_for_write());
}

#[test]
fn browser_emulation_gate_watchdog_waits_out_dialogs_and_never_detaches_unwritten_work() {
    assert_eq!(watchdog_verdict(false, false), Watchdog::Withdraw);
    assert_eq!(watchdog_verdict(false, true), Watchdog::Withdraw);
    assert_eq!(watchdog_verdict(true, true), Watchdog::AwaitDialog);
    assert_eq!(watchdog_verdict(true, false), Watchdog::Detach);
}

#[test]
fn browser_emulation_gate_captures_and_metrics_are_exclusive_input_is_shared() {
    for method in [
        "Page.captureScreenshot",
        "Emulation.setDeviceMetricsOverride",
        "Emulation.clearDeviceMetricsOverride",
    ] {
        assert_eq!(gate_access(method), Some(GateAccess::Exclusive), "{method}");
    }
    for method in [
        "Input.dispatchMouseEvent",
        "Input.dispatchTouchEvent",
        "Input.dispatchKeyEvent",
        "Input.insertText",
    ] {
        assert_eq!(gate_access(method), Some(GateAccess::Shared), "{method}");
    }
    for method in [
        "Runtime.evaluate",
        "DOM.getContentQuads",
        "Page.getLayoutMetrics",
    ] {
        assert_eq!(gate_access(method), None, "{method}");
    }
}

#[test]
fn browser_emulation_gate_batch_takes_its_strongest_access() {
    assert_eq!(batch_access(["Runtime.evaluate", "DOM.resolveNode"]), None);
    assert_eq!(
        batch_access(["Input.dispatchMouseEvent", "Input.dispatchMouseEvent"]),
        Some(GateAccess::Shared)
    );
    assert_eq!(
        batch_access(["Input.dispatchMouseEvent", "Page.captureScreenshot"]),
        Some(GateAccess::Exclusive)
    );
}

#[tokio::test]
async fn browser_emulation_gate_input_waits_for_an_in_flight_capture() {
    let gate = EmulationGate::default();
    let capture = gate.exclusive().await;
    {
        let input = gate.shared();
        tokio::pin!(input);
        assert!(futures_util::poll!(&mut input).is_pending());
        let second_capture = gate.exclusive();
        tokio::pin!(second_capture);
        assert!(futures_util::poll!(&mut second_capture).is_pending());
    }
    drop(capture);
    assert!(gate.is_free());
    let first_input = gate.shared().await;
    let second_input = gate.shared();
    tokio::pin!(second_input);
    assert!(futures_util::poll!(&mut second_input).is_ready());
    let capture = gate.exclusive();
    tokio::pin!(capture);
    assert!(futures_util::poll!(&mut capture).is_pending());
    drop(first_input);
}
