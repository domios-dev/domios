use super::*;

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
    let capture = gate.enter(Some(GateAccess::Exclusive)).await;
    {
        let input = gate.enter(Some(GateAccess::Shared));
        tokio::pin!(input);
        assert!(futures_util::poll!(&mut input).is_pending());
        let second_capture = gate.enter(Some(GateAccess::Exclusive));
        tokio::pin!(second_capture);
        assert!(futures_util::poll!(&mut second_capture).is_pending());
        let unrelated = gate.enter(None);
        tokio::pin!(unrelated);
        assert!(futures_util::poll!(&mut unrelated).is_ready());
    }
    drop(capture);
    let first_input = gate.enter(Some(GateAccess::Shared)).await;
    let second_input = gate.enter(Some(GateAccess::Shared));
    tokio::pin!(second_input);
    assert!(futures_util::poll!(&mut second_input).is_ready());
    let capture = gate.enter(Some(GateAccess::Exclusive));
    tokio::pin!(capture);
    assert!(futures_util::poll!(&mut capture).is_pending());
    drop(first_input);
}
