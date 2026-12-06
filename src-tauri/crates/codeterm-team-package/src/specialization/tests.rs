use crate::*;

#[test]
fn team_package_with_team_authored_specialization_round_trips_byte_identically() {
    let yaml = r#"name: dev.example/audio-studio
version: 1.0.0
description: Audio orchestration team without any external plugin.

files:
  - path: specializations/orchestrator.json
    description: Audio producer specialization
    content: |
      {
        "id": "audio-producer",
        "harness": "rotterdom",
        "displayName": "Audio Producer",
        "summary": "Coordinates stems, mixes, and mastering passes.",
        "basePrompt": "Coordinate audio production workflows strictly through listed tools.",
        "promptMode": "normal",
        "context": {
          "mode": "limited",
          "windowTokens": 12000,
          "reserveOutputTokens": 2048,
          "keepRecentTurns": 4,
          "pinnedState": "Active bus: master",
          "pinInitialUserTurn": true
        },
        "tools": {
          "policy": "exclusive",
          "allow": ["mcp:daw-control", "blueprint:render-stem"],
          "deny": ["shell"]
        }
      }

roles:
  orchestrator:
    kind: manager
    specialization:
      harness: rotterdom
      profile: audio-producer
      source: team
      summary: Coordinates stems, mixes, and mastering passes.
      file: specializations/orchestrator.json
    instructions: |
      Coordinate the audio pipeline.
"#;
    let checked = check_yaml(yaml, &CheckOptions::default());
    assert!(checked.report.valid, "{:#?}", checked.report.diagnostics);
    let package = checked.package.expect("valid package");
    assert_eq!(package.to_yaml(), yaml);

    let profile = package
        .role_specialization_profile("orchestrator")
        .expect("profile parses")
        .expect("profile present");
    assert_eq!(profile.id, "audio-producer");
    assert_eq!(profile.harness, "rotterdom");
    assert_eq!(
        profile.context.as_ref().map(|ctx| ctx.mode),
        Some(SpecializationContextMode::Limited)
    );
    assert_eq!(
        profile.tools.as_ref().map(|tools| tools.policy),
        Some(SpecializationToolPolicy::Exclusive)
    );
    assert_eq!(
        profile.tools.as_ref().map(|tools| tools.deny.as_slice()),
        Some(["shell".to_string()].as_slice())
    );

    let archive = package.to_archive().expect("archive builds");
    let reread = check_archive(&archive, &CheckOptions::default())
        .package
        .expect("archive reloads");
    assert_eq!(reread.to_archive().expect("re-archive"), archive);
    assert_eq!(reread.to_yaml(), yaml);
}

#[test]
fn team_package_with_plugin_bound_specialization_validates_and_round_trips() {
    let yaml = r#"name: dev.example/fortress-team
version: 1.0.0
description: Dwarf Fortress team bound to a plugin-contributed specialization.

roles:
  orchestrator:
    kind: manager
    specialization:
      harness: rotterdom
      profile: fortress-overseer
      source: plugin:dwarf-fortress
      summary: Oversees fortress labor and stockpiles.
    instructions: |
      Run the fortress.
"#;
    let checked = check_yaml(yaml, &CheckOptions::default());
    assert!(checked.report.valid, "{:#?}", checked.report.diagnostics);
    let package = checked.package.expect("valid package");
    assert_eq!(package.to_yaml(), yaml);
    assert_eq!(
        package
            .role_specialization_profile("orchestrator")
            .expect("no file means Ok(None)"),
        None
    );
}

#[test]
fn specialization_rejects_file_on_plugin_source_and_unknown_fields_and_id_mismatch() {
    let plugin_with_file = r#"name: dev.example/bad-plugin-file
version: 1.0.0
description: Invalid plugin specialization carrying a team file.

files:
  - path: specializations/lead.json
    content: |
      {"id": "overseer", "harness": "rotterdom"}

roles:
  orchestrator:
    kind: manager
    specialization:
      harness: rotterdom
      profile: overseer
      source: plugin:dwarf-fortress
      file: specializations/lead.json
    instructions: |
      Lead.
"#;
    let checked = check_yaml(plugin_with_file, &CheckOptions::default());
    assert!(!checked.report.valid);
    assert!(checked
        .report
        .errors()
        .any(|d| d.code == DiagnosticCode::ConflictingFields
            && d.path == "roles.orchestrator.specialization.file"));

    let unknown_grant = r#"name: dev.example/bad-grant
version: 1.0.0
description: Specialization file trying to smuggle permissions.

files:
  - path: specializations/lead.yaml
    content: |
      id: audio-lead
      harness: rotterdom
      permissions:
        filesystem: ["/*"]

roles:
  orchestrator:
    kind: manager
    specialization:
      harness: rotterdom
      profile: audio-lead
      source: team
      file: specializations/lead.yaml
    instructions: |
      Lead.
"#;
    let checked = check_yaml(unknown_grant, &CheckOptions::default());
    assert!(!checked.report.valid);
    assert!(checked
        .report
        .errors()
        .any(|d| d.code == DiagnosticCode::InvalidValue
            && d.path == "roles.orchestrator.specialization.file"
            && d.message.contains("permissions")));

    let mismatch = r#"name: dev.example/mismatch
version: 1.0.0
description: Specialization file id does not match role binding.

files:
  - path: specializations/lead.json
    content: |
      {"id": "other-id", "harness": "rotterdom"}

roles:
  orchestrator:
    kind: manager
    specialization:
      harness: rotterdom
      profile: expected-id
      source: team
      file: specializations/lead.json
    instructions: |
      Lead.
"#;
    let checked = check_yaml(mismatch, &CheckOptions::default());
    assert!(!checked.report.valid);
    assert!(checked
        .report
        .errors()
        .any(|d| d.code == DiagnosticCode::InvalidValue
            && d.path == "roles.orchestrator.specialization.file"
            && d.message.contains("other-id")));
}

#[test]
fn parse_specialization_yaml_and_tool_validation_fail_closed() {
    let yaml = r#"id: fortress-overseer
harness: rotterdom
displayName: Fortress Overseer
summary: Manages labor and stockpiles
promptMode: normal
context:
  mode: compact
  windowTokens: 16000
  compactThreshold: 0.75
  compactInstructions: Preserve active stockpile counts and dwarf labor assignments.
  reserveOutputTokens: 2048
  keepRecentTurns: 6
tools:
  policy: exclusive
  allow:
    - plugin:dwarf-fortress:status
    - mcp:dfhack
    - blueprint:audit-stockpiles
    - read_file
  deny:
    - write_file
"#;
    let profile = parse_specialization_text("specializations/overseer.yaml", yaml)
        .expect("valid yaml specialization");
    assert_eq!(
        profile
            .context
            .as_ref()
            .and_then(|ctx| ctx.compact_instructions.as_deref()),
        Some("Preserve active stockpile counts and dwarf labor assignments.")
    );
    assert_eq!(
        profile.referenced_plugin_verbs(),
        vec![("dwarf-fortress", "status")]
    );
    let oversized_compact = format!(
        r#"{{"id":"ok","harness":"rotterdom","context":{{"mode":"compact","compactInstructions":"{}"}}}}"#,
        "c".repeat(specialization::MAX_SPECIALIZATION_COMPACT_INSTRUCTIONS_BYTES + 1)
    );
    assert!(parse_specialization_text("bad-compact.json", &oversized_compact).is_err());
    assert!(parse_specialization_text(
        "blank-compact.json",
        r#"{"id":"ok","harness":"rotterdom","context":{"mode":"compact","compactInstructions":"   "}}"#
    )
    .is_err());
    assert!(parse_specialization_text(
        "bad-ratio.json",
        r#"{"id":"ok","harness":"rotterdom","context":{"mode":"compact","compactThreshold":1.2}}"#
    )
    .is_err());
    assert!(parse_specialization_text(
        "bad.json",
        r#"{"id":"ok","harness":"rotterdom","tools":{"policy":"exclusive","allow":["exec:rm"]}}"#
    )
    .is_err());
    assert!(parse_specialization_text(
        "oversize.json",
        &"x".repeat(MAX_SPECIALIZATION_FILE_BYTES + 1)
    )
    .is_err());
}
