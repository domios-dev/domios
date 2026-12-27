use super::*;
use crate::session::store::{SessionSnapshot, SplitNodeSnapshot, TabSnapshot, WorkspaceSnapshot};

mod context_reading;
mod lifecycle;
mod live_tabs;
mod merge;
mod permission_auto_confirm;
#[path = "tests/restore_verbatim_cwd.rs"]
mod restore_verbatim_cwd;
mod restored_agent_boot_stage;
mod role_restore;
mod session_metadata;
mod shell_profiles;
mod surface_restore;
mod visibility;

fn chatbackend_leaf(tab_id: &str, plugin_id: &str, session_id: &str) -> SplitNodeSnapshot {
    SplitNodeSnapshot::Leaf {
        created_at_ms: 0,
        purpose: Default::default(),
        icon: None,
        shell_profile: None,
        utility_created_at: 0,
        close_restore: None,
        tab_id: tab_id.into(),
        cwd: None,
        title: Some("LM Studio".into()),
        description: None,
        title_level: Some("User".into()),
        agent_type: None,
        agent_type_locked: false,
        agent_session_id: None,
        agent_identity: None,
        role: None,
        role_profile: None,
        team_id: None,
        parent_tab_id: None,
        spawned_by_tab_id: None,
        neighbor_authority: None,
        report_target_tab_id: None,
        report_target_mesh_peer: None,
        ownership: None,
        remote_origin_peer_id: None,
        can_spawn: false,
        depth: 0,
        chat_view: Some(true),
        auto_approve: false,
        permission_auto_confirm: false,
        audience: TabAudience::User,
        agent_session_model: None,
        agent_planned_model: None,
        agent_requested_model: None,
        agent_provider_resolved_model: None,
        model_fallback: None,
        model_identity_mismatch: None,
        chatbackend_plugin_id: Some(plugin_id.into()),
        chatbackend_session_id: Some(session_id.into()),
        surface: None,
        watcher: None,
        pending_delivery: None,
    }
}

fn leaf_pending_bytes(node: &SplitNodeSnapshot) -> Vec<u8> {
    let SplitNodeSnapshot::Leaf {
        pending_delivery, ..
    } = node
    else {
        panic!("expected a leaf");
    };
    serde_json::to_vec(pending_delivery).unwrap()
}

fn snapshot_with(leaf: SplitNodeSnapshot) -> SessionSnapshot {
    SessionSnapshot {
        version: "test".into(),
        timestamp: 0,
        active_workspace_id: Some("ws".into()),
        teams: vec![],
        workspaces: vec![WorkspaceSnapshot {
            created_at_ms: 0,
            task_keys: Default::default(),
            id: "ws".into(),
            name: "ws".into(),
            active_tab_id: Some("tab".into()),
            cwd: None,
            provisioned_cwd: None,
            protected: false,
            sort_order: 0,
            tabs: vec![TabSnapshot {
                last_active_at_ms: None,
                last_opened_at_ms: None,
                id: "tab".into(),
                title: "tab".into(),
                description: None,
                split_tree: leaf,
                sort_order: 0,
            }],
        }],
    }
}
