use codeterm_team_package::specialization::{
    SpecializationContextConfig, SpecializationContextMode, SpecializationProfile,
    SpecializationPromptMode, SpecializationToolPolicy, SpecializationToolsConfig,
};

use super::*;

fn team_profile(id: &str, summary: &str, base_prompt: &str) -> SpecializationProfile {
    SpecializationProfile {
        id: id.into(),
        harness: "rotterdom".into(),
        display_name: Some("Audio Producer".into()),
        summary: Some(summary.into()),
        base_prompt: Some(base_prompt.into()),
        prompt_mode: Some(SpecializationPromptMode::Normal),
        context: Some(SpecializationContextConfig {
            mode: SpecializationContextMode::Limited,
            window_tokens: Some(12_000),
            compact_threshold: None,
            compact_instructions: None,
            reserve_output_tokens: Some(1024),
            keep_recent_turns: Some(4),
            pinned_state: None,
            pin_initial_user_turn: Some(true),
        }),
        tools: Some(SpecializationToolsConfig {
            policy: SpecializationToolPolicy::Exclusive,
            allow: vec!["mcp:daw-control".into(), "blueprint:render-stem".into()],
            deny: vec!["shell".into()],
        }),
    }
}

#[test]
fn revise_specialization_persists_monotonic_revisions_audit_diff_and_projection() {
    let root = tempfile::tempdir().unwrap();
    let store = TeamRoleStore::new(root.path());

    let rev1 = store
        .revise_specialization(
            "team_audio",
            "orchestrator",
            SpecializationRevisionRequest {
                harness: "rotterdom".into(),
                profile_id: "audio-producer".into(),
                source: "team".into(),
                summary: None,
                profile_data: Some(team_profile(
                    "audio-producer",
                    "Mixes stems and masters tracks.",
                    "Coordinate audio production.",
                )),
                expected_revision: Some(0),
                reason: Some("Initial Team-authored audio profile".into()),
            },
            "owner",
            1_000,
        )
        .expect("rev 1 succeeds");
    assert_eq!(rev1.specialization.revision, 1);
    assert_eq!(rev1.record.revision, 1);
    assert!(rev1.record.diff.contains("audio-producer"));

    let conflict = store.revise_specialization(
        "team_audio",
        "orchestrator",
        SpecializationRevisionRequest {
            harness: "rotterdom".into(),
            profile_id: "audio-producer".into(),
            source: "team".into(),
            summary: Some("Updated summary".into()),
            profile_data: Some(team_profile(
                "audio-producer",
                "Updated summary",
                "Coordinate audio production with mastering checks.",
            )),
            expected_revision: Some(0),
            reason: None,
        },
        "tab:orch1",
        2_000,
    );
    assert!(conflict.unwrap_err().contains("revision conflict"));

    let rev2 = store
        .revise_specialization(
            "team_audio",
            "orchestrator",
            SpecializationRevisionRequest {
                harness: "rotterdom".into(),
                profile_id: "audio-producer".into(),
                source: "team".into(),
                summary: Some("Updated summary".into()),
                profile_data: Some(team_profile(
                    "audio-producer",
                    "Updated summary",
                    "Coordinate audio production with mastering checks.",
                )),
                expected_revision: Some(1),
                reason: Some("Add mastering checks".into()),
            },
            "tab:orch1",
            2_000,
        )
        .expect("rev 2 succeeds");
    assert_eq!(rev2.specialization.revision, 2);
    assert_eq!(rev2.specialization.history.len(), 2);
    assert!(rev2.record.diff.contains("mastering checks"));

    let reloaded = TeamRoleStore::new(root.path());
    let projection = reloaded.specialization_projection("team_audio");
    let lead = projection.managed_by.expect("orchestrator manages team");
    assert_eq!(lead.source, "team");
    assert_eq!(lead.profile, "audio-producer");
    assert_eq!(lead.revision, 2);
    assert_eq!(lead.summary.as_deref(), Some("Updated summary"));
    assert!(root
        .path()
        .join("team_audio")
        .join("specialization-revisions-orchestrator.json")
        .is_file());
}

#[test]
fn revise_specialization_refuses_inline_profile_for_plugin_source_and_unknown_role() {
    let root = tempfile::tempdir().unwrap();
    let store = TeamRoleStore::new(root.path());

    let forged = store.revise_specialization(
        "team_df",
        "orchestrator",
        SpecializationRevisionRequest {
            harness: "rotterdom".into(),
            profile_id: "overseer".into(),
            source: "plugin:dwarf-fortress".into(),
            summary: None,
            profile_data: Some(team_profile("overseer", "Forged", "Forged prompt")),
            expected_revision: None,
            reason: None,
        },
        "owner",
        10,
    );
    assert!(forged.unwrap_err().contains("inline profile_data"));

    let unknown_role = store.revise_specialization(
        "team_df",
        "nonexistent_role",
        SpecializationRevisionRequest {
            harness: "rotterdom".into(),
            profile_id: "overseer".into(),
            source: "plugin:dwarf-fortress".into(),
            summary: None,
            profile_data: None,
            expected_revision: None,
            reason: None,
        },
        "owner",
        10,
    );
    assert!(unknown_role.unwrap_err().contains("not registered"));
}
