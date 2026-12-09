use clap::Parser;

use crate::{Cli, Commands};

use super::TeamAction;

#[test]
fn team_channel_verbs_parse() {
    for tail in [
        vec!["list"],
        vec![
            "add",
            "https://example.org/teams.git",
            "--name",
            "community",
        ],
        vec!["refresh"],
        vec!["refresh", "community"],
        vec!["remove", "community"],
    ] {
        let mut args = vec!["domios", "team", "channel"];
        args.extend(tail);
        let parsed = Cli::try_parse_from(args).unwrap();
        assert!(matches!(
            parsed.command,
            Commands::Team {
                action: TeamAction::Channel { .. }
            }
        ));
    }
}

#[test]
fn team_verbs_parse() {
    let parsed =
        Cli::try_parse_from(["codeterm", "team", "adopt-plan", "team_alpha", "pl_one"]).unwrap();
    assert!(matches!(
        parsed.command,
        Commands::Team {
            action: TeamAction::AdoptPlan { team_id, plan_id }
        } if team_id == "team_alpha" && plan_id == "pl_one"
    ));

    let moved =
        Cli::try_parse_from(["domios", "team", "move", "team_alpha", "ws_rekap"]).unwrap();
    assert!(matches!(
        moved.command,
        Commands::Team {
            action: TeamAction::Move {
                team_id,
                workspace_id,
            }
        } if team_id == "team_alpha" && workspace_id == "ws_rekap"
    ));
}

#[test]
fn adopt_agent_parses_team_and_tab_positionals() {
    let parsed =
        Cli::try_parse_from(["codeterm", "team", "adopt-agent", "team_alpha", "tab_seven"])
            .expect("team adopt-agent parses");
    assert!(matches!(
        parsed.command,
        Commands::Team {
            action: TeamAction::AdoptAgent { team_id, tab_id, peer: None }
        } if team_id == "team_alpha" && tab_id == "tab_seven"
    ));
}

#[test]
fn adopt_agent_requires_both_positionals() {
    assert!(Cli::try_parse_from(["codeterm", "team", "adopt-agent", "team_alpha"]).is_err());
}

#[test]
fn attach_cartographer_parses_provider_and_model() {
    let parsed = Cli::try_parse_from([
        "codeterm",
        "team",
        "attach-cartographer",
        "team_alpha",
        "--provider",
        "provider-neutral",
        "--model",
        "model-1",
        "--brief-file",
        "brief.json",
    ])
    .expect("team cartographer attachment parses");
    assert!(matches!(
        parsed.command,
        Commands::Team {
            action: TeamAction::AttachCartographer {
                team_id,
                provider,
                model,
                brief_file,
            }
        } if team_id == "team_alpha" && provider == "provider-neutral" && model.as_deref() == Some("model-1") && brief_file.as_deref() == Some("brief.json")
    ));
}

#[test]
fn pair_parses_provider_model_specs_and_optional_fields() {
    let parsed = Cli::try_parse_from([
        "codeterm",
        "team",
        "pair",
        "--orchestrator",
        "claude:fable",
        "--planner",
        "codex",
        "--workspace",
        "ws1",
        "--title",
        "My Plan",
    ])
    .expect("team pair parses");
    match parsed.command {
        Commands::Team {
            action:
                TeamAction::Pair {
                    orchestrator,
                    planner,
                    workspace,
                    title,
                    acknowledge_leaf,
                    template,
                },
        } => {
            assert_eq!(orchestrator, "claude:fable");
            assert_eq!(planner, "codex");
            assert_eq!(workspace.as_deref(), Some("ws1"));
            assert_eq!(title.as_deref(), Some("My Plan"));
            assert!(!acknowledge_leaf, "the flag defaults to false when absent");
            assert!(template.is_none(), "no template keeps the standard pair");
        }
        _ => panic!("expected team pair"),
    }
}

/// codeterm#400: a leaf caller declares intent with `--acknowledge-leaf`,
/// carried through to the daemon so a leaf-attributed pair is never
/// created silently.
#[test]
fn pair_parses_the_acknowledge_leaf_declaration() {
    let parsed = Cli::try_parse_from([
        "codeterm",
        "team",
        "pair",
        "--orchestrator",
        "claude",
        "--planner",
        "codex",
        "--acknowledge-leaf",
    ])
    .expect("team pair --acknowledge-leaf parses");
    match parsed.command {
        Commands::Team {
            action: TeamAction::Pair {
                acknowledge_leaf, ..
            },
        } => assert!(acknowledge_leaf),
        _ => panic!("expected team pair"),
    }
}

#[test]
fn team_specialization_verbs_parse() {
    let show = Cli::try_parse_from([
        "domios",
        "team",
        "specialization",
        "show",
        "team_alpha",
        "--role",
        "orchestrator",
    ])
    .expect("team specialization show parses");
    assert!(matches!(
        show.command,
        Commands::Team {
            action: TeamAction::Specialization {
                action: super::specialization::TeamSpecializationAction::Show { team_id, role }
            }
        } if team_id == "team_alpha" && role.as_deref() == Some("orchestrator")
    ));

    let revise = Cli::try_parse_from([
        "domios",
        "team",
        "specialization",
        "revise",
        "team_alpha",
        "--role",
        "orchestrator",
        "--harness",
        "rotterdom",
        "--profile",
        "audio-producer",
        "--source",
        "team",
        "--profile-file",
        "profile.json",
        "--expected-revision",
        "2",
        "--reason",
        "Tighten tool allowlist",
    ])
    .expect("team specialization revise parses");
    assert!(matches!(
        revise.command,
        Commands::Team {
            action: TeamAction::Specialization {
                action: super::specialization::TeamSpecializationAction::Revise {
                    team_id,
                    role,
                    harness,
                    profile,
                    source,
                    profile_file,
                    expected_revision,
                    reason,
                    ..
                }
            }
        } if team_id == "team_alpha"
            && role == "orchestrator"
            && harness == "rotterdom"
            && profile == "audio-producer"
            && source == "team"
            && profile_file.as_deref() == Some("profile.json")
            && expected_revision == Some(2)
            && reason.as_deref() == Some("Tighten tool allowlist")
    ));
}
