use std::path::Path;

use codeterm_types::specialization::MAX_SPECIALIZATION_FILE_BYTES;

use crate::js_runtime::PluginManifest;

fn write(path: &Path, content: &str) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, content).unwrap();
}

fn base_manifest(extra: &str) -> String {
    format!(
        r#"{{
            "id": "dwarf-fortress",
            "version": "1.0.0",
            "displayName": "Dwarf Fortress",
            "hostApi": 2,
            "hostIoJobs": true,
            "capabilities": {{}},
            "permissions": {{ "agent_commands": true }},
            "agentVerbs": ["status [--json]", "assign <dwarf> <labor>"],
            "agentReadOnlyVerbs": ["status"],
            {extra}
            "entry": "plugin.js"
        }}"#
    )
}

#[test]
fn plugin_manifest_loads_confined_specialization_and_verifies_owning_verbs_without_adding_grants() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("dwarf-fortress");
    write(
        &dir.join("plugin.json"),
        &base_manifest(
            r#""specializations": [{
                "id": "fortress-overseer",
                "harness": "rotterdom",
                "file": "specializations/overseer.json"
            }],"#,
        ),
    );
    write(
        &dir.join("specializations/overseer.json"),
        r#"{
            "id": "fortress-overseer",
            "harness": "rotterdom",
            "displayName": "Fortress Overseer",
            "summary": "Directs labor and stockpiles.",
            "basePrompt": "Manage the fortress strictly through declared verbs.",
            "promptMode": "normal",
            "context": {
                "mode": "limited",
                "windowTokens": 12000,
                "reserveOutputTokens": 1024,
                "keepRecentTurns": 4,
                "pinInitialUserTurn": true
            },
            "tools": {
                "policy": "exclusive",
                "allow": ["plugin:dwarf-fortress:status", "plugin:dwarf-fortress:assign"]
            }
        }"#,
    );
    let manifest = PluginManifest::load(&dir.join("plugin.json")).expect("valid specialization");
    assert_eq!(manifest.resolved_specializations.len(), 1);
    let desc = &manifest.resolved_specializations[0];
    assert_eq!(desc.source, "plugin:dwarf-fortress");
    assert_eq!(desc.profile.id, "fortress-overseer");
    assert_eq!(desc.plugin_verbs.len(), 2);
    assert!(desc.plugin_verbs[0].read_only);
    assert!(!desc.plugin_verbs[1].read_only);
    assert!(!desc.agent_commands_granted);
    assert!(manifest.permissions.project_files.is_empty());
    assert!(!manifest.permissions.send_text);
    assert!(!manifest.permissions.secrets);
}

#[test]
fn plugin_specialization_rejects_path_escape_unknown_fields_size_cap_and_undeclared_verbs() {
    let tmp = tempfile::tempdir().unwrap();

    // Path traversal rejected at syntactic parse.
    let escape = PluginManifest::from_json_str(&base_manifest(
        r#""specializations": [{"id": "bad", "harness": "rotterdom", "file": "../outside.json"}],"#,
    ));
    assert!(escape.is_err());

    // Unknown field on manifest entry rejected by deny_unknown_fields.
    let unknown_decl = PluginManifest::from_json_str(&base_manifest(
        r#""specializations": [{"id": "bad", "harness": "rotterdom", "file": "spec.json", "grant": "all"}],"#,
    ));
    assert!(unknown_decl.is_err());

    // Unknown privilege field inside specialization file rejected.
    let dir = tmp.path().join("bad-file");
    write(
        &dir.join("plugin.json"),
        &base_manifest(
            r#""specializations": [{"id": "overseer", "harness": "rotterdom", "file": "spec.json"}],"#,
        ),
    );
    write(
        &dir.join("spec.json"),
        r#"{"id":"overseer","harness":"rotterdom","permissions":{"network":true}}"#,
    );
    assert!(PluginManifest::load(&dir.join("plugin.json")).is_err());

    // Undeclared agentVerb rejected.
    write(
        &dir.join("spec.json"),
        r#"{"id":"overseer","harness":"rotterdom","tools":{"policy":"exclusive","allow":["plugin:dwarf-fortress:nuke"]}}"#,
    );
    let err = PluginManifest::load(&dir.join("plugin.json")).unwrap_err();
    assert!(err.contains("undeclared agentVerb"), "{err}");

    // Foreign plugin verb rejected.
    write(
        &dir.join("spec.json"),
        r#"{"id":"overseer","harness":"rotterdom","tools":{"policy":"exclusive","allow":["plugin:other-plugin:status"]}}"#,
    );
    let err = PluginManifest::load(&dir.join("plugin.json")).unwrap_err();
    assert!(err.contains("only its own plugin"), "{err}");

    // Oversize file rejected.
    write(
        &dir.join("spec.json"),
        &"a".repeat(MAX_SPECIALIZATION_FILE_BYTES + 1),
    );
    let err = PluginManifest::load(&dir.join("plugin.json")).unwrap_err();
    assert!(err.contains("exceeds"), "{err}");
}

#[test]
fn plugin_specialization_rejects_referencing_verbs_without_agent_commands_permission() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path().join("no-grant");
    write(
        &dir.join("plugin.json"),
        r#"{
            "id": "dwarf-fortress",
            "version": "1.0.0",
            "displayName": "Dwarf Fortress",
            "hostApi": 2,
            "hostIoJobs": true,
            "capabilities": {},
            "agentVerbs": ["status"],
            "specializations": [{"id": "overseer", "harness": "rotterdom", "file": "spec.yaml"}],
            "entry": "plugin.js"
        }"#,
    );
    write(
        &dir.join("spec.yaml"),
        "id: overseer\nharness: rotterdom\ntools:\n  policy: exclusive\n  allow:\n    - plugin:dwarf-fortress:status\n",
    );
    let err = PluginManifest::load(&dir.join("plugin.json")).unwrap_err();
    assert!(err.contains("permissions.agent_commands"), "{err}");
}
