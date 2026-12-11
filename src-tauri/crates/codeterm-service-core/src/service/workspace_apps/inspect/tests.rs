use std::time::Duration;

use serde_json::json;

use super::{
    format_inspect_outline, select_target_frame, InspectClientKind, InspectFrameRegistration,
    InspectRelayHub, SubmitInspectResultRequest,
};

#[test]
fn select_target_frame_prefers_focused_desktop_then_most_recent() {
    let frames = vec![
        InspectFrameRegistration {
            frame_id: "web-newer".into(),
            client_kind: InspectClientKind::Web,
            focused: true,
            last_active_at: 5_000,
        },
        InspectFrameRegistration {
            frame_id: "desktop-focused".into(),
            client_kind: InspectClientKind::Desktop,
            focused: true,
            last_active_at: 2_000,
        },
        InspectFrameRegistration {
            frame_id: "desktop-bg".into(),
            client_kind: InspectClientKind::Desktop,
            focused: false,
            last_active_at: 9_000,
        },
    ];
    assert_eq!(
        select_target_frame(&frames).map(|f| f.frame_id.as_str()),
        Some("desktop-focused")
    );

    let unfocused = vec![
        InspectFrameRegistration {
            frame_id: "desktop-older".into(),
            client_kind: InspectClientKind::Desktop,
            focused: false,
            last_active_at: 1_000,
        },
        InspectFrameRegistration {
            frame_id: "web-recent".into(),
            client_kind: InspectClientKind::Web,
            focused: true,
            last_active_at: 4_000,
        },
    ];
    assert_eq!(
        select_target_frame(&unfocused).map(|f| f.frame_id.as_str()),
        Some("web-recent")
    );
}

#[tokio::test]
async fn relay_hub_delivers_matching_reply_and_rejects_mismatched_frame() {
    let hub = InspectRelayHub::default();
    hub.upsert_frame(
        "app_1",
        InspectFrameRegistration {
            frame_id: "frame_a".into(),
            client_kind: InspectClientKind::Desktop,
            focused: true,
            last_active_at: 100,
        },
    )
    .expect("upsert frame");

    let (req_id, rx) = hub.begin_request("app_1", "frame_a");
    let rejected = hub.complete_request(
        "app_1",
        SubmitInspectResultRequest {
            request_id: req_id.clone(),
            frame_id: "frame_wrong".into(),
            ok: true,
            snapshot: Some(json!({"tree": []})),
            error: None,
        },
    );
    assert!(!rejected);

    let accepted = hub.complete_request(
        "app_1",
        SubmitInspectResultRequest {
            request_id: req_id,
            frame_id: "frame_a".into(),
            ok: true,
            snapshot: Some(json!({"tree": [{"role": "button", "name": "Export"}]})),
            error: None,
        },
    );
    assert!(accepted);

    let reply = tokio::time::timeout(Duration::from_millis(50), rx)
        .await
        .expect("no timeout")
        .expect("channel ok");
    assert!(reply.ok);
    assert_eq!(reply.frame_id, "frame_a");
}

#[test]
fn format_inspect_outline_renders_states_agent_id_folds_and_warnings() {
    let payload = json!({
        "live": true,
        "app_id": "app_demo",
        "title": "Video Studio",
        "viewport": { "width": 1280, "height": 800 },
        "within": null,
        "matched": true,
        "client": { "frame_id": "f1", "kind": "desktop", "focused": true, "last_active_at": 10 },
        "tree": [
            {
                "role": "button",
                "name": "Export",
                "states": ["disabled"],
                "bounds": { "x": 90, "y": 2, "w": 8, "h": 4 }
            },
            {
                "role": "listitem",
                "name": "S03 · planned · 3.0s",
                "agent_id": "slot-S03",
                "states": ["selected"],
                "bounds": { "x": 10, "y": 60, "w": 20, "h": 12 },
                "folded": {
                    "count": 3,
                    "expand": "domios app inspect app_demo --within slot-S03"
                }
            }
        ],
        "warnings": [
            { "kind": "unnamed_control", "role": "button", "message": "unnamed button at [84%,2% 3%x4%]" }
        ]
    });
    let lines = format_inspect_outline(&payload);
    assert_eq!(
        lines[0],
        "# Video Studio (app_demo) — desktop, focused, 1280x800"
    );
    assert_eq!(lines[1], "button \"Export\" [disabled] [90%,2% 8%x4%]");
    assert_eq!(
        lines[2],
        "listitem \"S03 · planned · 3.0s\" #slot-S03 [selected] [10%,60% 20%x12%]"
    );
    assert_eq!(
        lines[3],
        "  ... (+3 nodes; run: domios app inspect app_demo --within slot-S03)"
    );
    assert_eq!(lines[5], "Warnings (1):");
    assert_eq!(lines[6], "- unnamed button at [84%,2% 3%x4%]");
}

fn desktop_frame(frame_id: &str, focused: bool, last_active_at: u64) -> InspectFrameRegistration {
    InspectFrameRegistration {
        frame_id: frame_id.into(),
        client_kind: InspectClientKind::Desktop,
        focused,
        last_active_at,
    }
}

#[test]
fn a_frame_that_missed_a_deadline_stays_askable_behind_fresh_frames() {
    let hub = InspectRelayHub::default();
    hub.upsert_frame("app_1", desktop_frame("slow", true, 200))
        .expect("upsert frame");
    hub.mark_stale("app_1", "slow");
    assert_eq!(
        hub.select_frame("app_1").map(|frame| frame.frame_id),
        Some("slow".to_string())
    );

    hub.upsert_frame("app_1", desktop_frame("other", false, 100))
        .expect("upsert frame");
    assert_eq!(
        hub.select_frame("app_1").map(|frame| frame.frame_id),
        Some("other".to_string())
    );

    hub.upsert_frame("app_1", desktop_frame("slow", true, 300))
        .expect("upsert frame");
    assert_eq!(
        hub.select_frame("app_1").map(|frame| frame.frame_id),
        Some("slow".to_string())
    );
}
