//! Embedded CodeTerm documentation.

use std::fmt::Write;

macro_rules! doc {
    ($name:literal, $purpose:literal, $path:literal) => {
        EmbeddedDoc {
            name: $name,
            purpose: $purpose,
            body: include_str!($path),
        }
    };
}

pub(crate) struct EmbeddedDoc {
    pub name: &'static str,
    pub purpose: &'static str,
    pub body: &'static str,
}

pub(crate) const DOCS: &[EmbeddedDoc] = &[
    doc!("APPEARANCE", "Tune a machine's palette and wallpaper, validate contrast, and propose, apply or undo a look", "../../../prod-docs/APPEARANCE.md"),
    doc!("ACP", "Connect ACP agents: profiles, registry discovery, authentication and controls", "../../../prod-docs/ACP.md"),
    doc!("API-LIFECYCLE", "Exact local application Quit and cold update shutdown", "../../../prod-docs/API-LIFECYCLE.md"),
    doc!(
        "SPINAL-CORD",
        "Spinal Cord (Supporter Agent): everyday help, connection and verification",
        "../../../prod-docs/SPINAL-CORD.md"
    ),
    doc!(
        "BLUEPRINTS",
        "Bounded status probes, changed-output classification and safe transition routes",
        "../../../prod-docs/BLUEPRINTS.md"
    ),
    doc!(
        "BLUEPRINT-AUTHORING",
        "Recall-first typed Blueprint authoring cookbook",
        "../../../prod-docs/BLUEPRINT-AUTHORING.md"
    ),
    doc!(
        "BLUEPRINT-RECIPES",
        "Blueprint graph use-case patterns and built-in recipe skeletons",
        "../../../prod-docs/BLUEPRINT-RECIPES.md"
    ),
    doc!(
        "CONFIG",
        "Application configuration reference",
        "../../../prod-docs/CONFIG.md"
    ),
    doc!(
        "ACCOUNT",
        "Domios account sign-in and product analytics settings",
        "../../../prod-docs/ACCOUNT.md"
    ),
    doc!(
        "NEIGHBORS",
        "Encrypted Neighbor channels, installation keys, gateway permissions and delivery status",
        "../../../prod-docs/NEIGHBORS.md"
    ),
    doc!(
        "NOTIFICATIONS",
        "Notification levels, per-level surfaces, sound, and push channels",
        "../../../prod-docs/NOTIFICATIONS.md"
    ),
    doc!(
        "INTEGRATIONS",
        "Messaging, hooks, transcription, and secret-backed integration settings",
        "../../../prod-docs/INTEGRATIONS.md"
    ),
    doc!(
        "RUNTIME-CONFIG",
        "Runtime, UI, session, cron, and memory settings",
        "../../../prod-docs/RUNTIME-CONFIG.md"
    ),
    doc!(
        "API",
        "REST, socket, and CLI integration reference",
        "../../../prod-docs/API.md"
    ),
    doc!(
        "API-TABS",
        "Tab and workspace REST contracts",
        "../../../prod-docs/API-TABS.md"
    ),
    doc!(
        "API-CHAT",
        "Chat send, admission, transcript, and snapshot REST contracts",
        "../../../prod-docs/API-CHAT.md"
    ),
    doc!(
        "API-REPAIR",
        "Tab identity repair REST contract",
        "../../../prod-docs/API-REPAIR.md"
    ),
    doc!(
        "API-ADOPT",
        "Tab live-PTY adopt REST contract",
        "../../../prod-docs/API-ADOPT.md"
    ),
    doc!(
        "API-EVENTS",
        "Event stream and full-state snapshot load contracts",
        "../../../prod-docs/API-EVENTS.md"
    ),
    doc!(
        "API-PLAN",
        "Plan surface contracts: task structure, goals, lanes, executors",
        "../../../prod-docs/API-PLAN.md"
    ),
    doc!(
        "MESH-BRIDGE",
        "Moving a bridge between mesh peers",
        "../../../prod-docs/MESH-BRIDGE.md"
    ),
    doc!(
        "API-INTEGRATIONS",
        "Bridge, hook, notification, and cron REST contracts",
        "../../../prod-docs/API-INTEGRATIONS.md"
    ),
    doc!(
        "API-MEMORY",
        "Memory and graph REST contracts",
        "../../../prod-docs/API-MEMORY.md"
    ),
    doc!(
        "API-SERVICES",
        "Service, activity, cron, and maintenance REST contracts",
        "../../../prod-docs/API-SERVICES.md"
    ),
    doc!(
        "API-STATE",
        "Secrets, sessions, configuration, and update REST contracts",
        "../../../prod-docs/API-STATE.md"
    ),
    doc!(
        "API-AGENTS",
        "Agent restart, model switch, report and batch REST contracts (spawn: API-SPAWN; provider switch: PROVIDER-SWITCH)",
        "../../../prod-docs/API-AGENTS.md"
    ),
    doc!(
        "API-SPAWN",
        "Agent spawn REST contract: model routing, placement, launch validation and responses",
        "../../../prod-docs/API-SPAWN.md"
    ),
    doc!(
        "PROVIDER-SWITCH",
        "Switch a tab's provider in place: handoff, self-switch, General defaults, status and archive",
        "../../../prod-docs/PROVIDER-SWITCH.md"
    ),
    doc!(
        "API-TEAMS",
        "Team, Team-bound plan, and task attempt REST contracts",
        "../../../prod-docs/API-TEAMS.md"
    ),
    doc!(
        "API-TRANSPORT",
        "Output streaming and socket JSON-RPC protocols",
        "../../../prod-docs/API-TRANSPORT.md"
    ),
    doc!(
        "API-CLI",
        "CLI, environment, and agent integration contracts",
        "../../../prod-docs/API-CLI.md"
    ),
    doc!(
        "TAB-LIFECYCLE",
        "Tab lifecycle journal (telemetry) and unconditional restore",
        "../../../prod-docs/TAB-LIFECYCLE.md"
    ),
    doc!(
        "SURFACES",
        "Plugin surface tabs: declaring, opening and closing app tabs",
        "../../../prod-docs/SURFACES.md"
    ),
    doc!(
        "WORKSPACE-APPS",
        "Workspace Apps: domios app CLI, exclusive controller protocol, and window.domios JS bridge",
        "../../../prod-docs/WORKSPACE-APPS.md"
    ),
    doc!(
        "APP-AUTHORING",
        "Agent-first Workspace App guide: ops API, CLI, discovery, adapters, UI rules, lifecycle, and tests",
        "../../../prod-docs/APP-AUTHORING.md"
    ),
    doc!(
        "CANVAS",
        "Collaborative Canvas boards (domios.canvas/2): domios canvas CLI, multi-agent regions, revisioned ops and all 9 item kinds",
        "../../../prod-docs/CANVAS.md"
    ),
    doc!(
        "MESH",
        "Peer discovery, trust, and remote routing",
        "../../../prod-docs/MESH.md"
    ),
    doc!(
        "MESH-SERVICES",
        "Mesh service registry, health, and peer management",
        "../../../prod-docs/MESH-SERVICES.md"
    ),
    doc!(
        "MEMORY",
        "Persistent memory, search, and graph behavior",
        "../../../prod-docs/MEMORY.md"
    ),
    doc!(
        "MEMORY-SERVICES",
        "Memory skills, workers, synchronization, and dreaming",
        "../../../prod-docs/MEMORY-SERVICES.md"
    ),
    doc!(
        "MEMORY-USAGE",
        "Memory agent behavior, CLI, REST, and UI",
        "../../../prod-docs/MEMORY-USAGE.md"
    ),
    doc!(
        "HTML",
        "Sandboxed chat HTML behavior",
        "../../../prod-docs/HTML.md"
    ),
    doc!(
        "CHAT-BLOCKS",
        "Canonical typed ds-tag chat block catalog",
        "../../../prod-docs/CHAT-BLOCKS.md"
    ),
    doc!(
        "SKILLS",
        "Domios skills and agent integration",
        "../../../prod-docs/SKILLS.md"
    ),
    doc!(
        "AGENT-CONTROL",
        "Agent hierarchy, command palette, and session integration",
        "../../../prod-docs/AGENT-CONTROL.md"
    ),
    doc!(
        "TELEGRAM-SETUP",
        "Telegram bridge setup and troubleshooting",
        "../../../prod-docs/TELEGRAM-SETUP.md"
    ),
    doc!(
        "SECRETS",
        "Secret storage and synchronization",
        "../../../prod-docs/SECRETS.md"
    ),
    doc!(
        "ROUTING",
        "Message routing and reply channels",
        "../../../prod-docs/ROUTING.md"
    ),
    doc!(
        "TEXT-HOOKS",
        "Inbound text hook contracts",
        "../../../prod-docs/TEXT-HOOKS.md"
    ),
    doc!(
        "TRANSCRIBE",
        "Voice transcription integration",
        "../../../prod-docs/TRANSCRIBE.md"
    ),
    doc!(
        "ORCHESTRATION",
        "Team orchestration lifecycle",
        "../../../src-tauri/team-templates/default/managers/orchestrator.md"
    ),
    doc!(
        "ORCHESTRATION-TASKS",
        "Orchestration task lifecycle, milestones, and dispatch",
        "../../../prod-docs/ORCHESTRATION-TASKS.md"
    ),
    doc!(
        "ORCHESTRATION-OPERATIONS",
        "Orchestration verification, integration, heartbeat, and closeout",
        "../../../prod-docs/ORCHESTRATION-OPERATIONS.md"
    ),
    doc!(
        "PLAN-EDITING",
        "Bounded plan editing operations",
        "../../../prod-docs/PLAN-EDITING.md"
    ),
    doc!(
        "LANES",
        "Worker lanes, integration, and cleanup",
        "../../../prod-docs/LANES.md"
    ),
    doc!(
        "PLANNER",
        "Planner responsibilities and workflow",
        "../../../src-tauri/team-templates/default/managers/planner.md"
    ),
    doc!(
        "BOUNCE",
        "Review bounce evidence and escalation",
        "../../../prod-docs/BOUNCE.md"
    ),
    doc!(
        "TEST-AUTHORING",
        "Focused test authoring rules",
        "../../../prod-docs/TEST-AUTHORING.md"
    ),
    doc!(
        "ESSENCE-MAP",
        "Source-backed essence map generation and validation",
        "../../../prod-docs/ESSENCE-MAP.md"
    ),
    doc!(
        "TEAM-FORMAT",
        "Agentic Team Protocol package format: forms, fields, roles and validation",
        "../../../prod-docs/TEAM-FORMAT.md"
    ),
    doc!(
        "TEAMS",
        "Starting, previewing, baking and sharing Team templates",
        "../../../prod-docs/TEAMS.md"
    ),
    doc!(
        "CLI-GUIDE",
        "Domios CLI capability map, environment contract, and hard invariants",
        "../../../src-tauri/prompts/codeterm_cli.md"
    ),
    doc!(
        "CHILD-PTY",
        "Interactive child PTY recovery procedure for prompt-bound or missing-ACK launches",
        "../../../src-tauri/prompts/interactive_child_pty.md"
    ),
];

// Historical names are append-only; targets always name a registered whole document.
pub(crate) const DOC_ALIASES: &[(&str, &str)] = &[
    ("SENTINELS", "BLUEPRINTS"),
    ("SENTINEL-RECIPES", "BLUEPRINT-RECIPES"),
];

pub(crate) fn canonical_name(name: &str) -> Option<&'static str> {
    DOCS.iter()
        .find(|document| document.name.eq_ignore_ascii_case(name))
        .map(|document| document.name)
        .or_else(|| {
            DOC_ALIASES
                .iter()
                .find(|(alias, _)| alias.eq_ignore_ascii_case(name))
                .map(|(_, target)| *target)
        })
}

pub fn handle(json: bool, name: Option<String>) {
    match name {
        None if json => {
            let plugins = installed_plugin_guides();
            let docs = DOCS
                .iter()
                .map(|document| (document.name, document.purpose))
                .chain(
                    plugins
                        .iter()
                        .map(|guide| (guide.name.as_str(), guide.purpose.as_str())),
                )
                .map(|(name, purpose)| serde_json::json!({ "name": name, "purpose": purpose }))
                .collect::<Vec<_>>();
            crate::cmd::print::print_json(&serde_json::json!({ "ok": true, "docs": docs }))
        }
        None => print!("{}", render_list_with(&installed_plugin_guides())),
        Some(name) => match render_doc(&name).map(str::to_string).or_else(|error| {
            installed_plugin_guides()
                .into_iter()
                .find(|guide| guide.name.eq_ignore_ascii_case(&name))
                .map(|guide| guide.body)
                .ok_or(error)
        }) {
            Ok(body) if json => crate::cmd::print::print_json(
                &serde_json::json!({ "ok": true, "name": name, "content": body }),
            ),
            Ok(body) => print!("{body}"),
            Err(error) if json => {
                crate::cmd::print::fail(1, format!("No doc named '{}'", error.requested))
            }
            Err(error) => {
                eprintln!("{error}");
                std::process::exit(1);
            }
        },
    }
}

/// An enabled core plugin's agent guide, served under the plugin id.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct PluginGuide {
    pub name: String,
    pub purpose: String,
    pub body: String,
}

// Only the daemon knows which bundles loaded as verified core plugins; without it there are none.
fn installed_plugin_guides() -> Vec<PluginGuide> {
    let Ok((mut client, _)) = crate::client::SocketClient::connect_local() else {
        return Vec::new();
    };
    client
        .call("plugin.core_guides", None)
        .map(|value| plugin_guides_from(&value))
        .unwrap_or_default()
}

pub(crate) fn plugin_guides_from(value: &serde_json::Value) -> Vec<PluginGuide> {
    let entries = value.get("guides").and_then(serde_json::Value::as_array);
    entries
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let id = entry.get("id")?.as_str()?.trim();
            let body = entry.get("guide")?.as_str()?;
            if id.is_empty() || body.trim().is_empty() || canonical_name(id).is_some() {
                return None;
            }
            let display = entry
                .get("display_name")
                .and_then(serde_json::Value::as_str)
                .unwrap_or(id);
            Some(PluginGuide {
                name: id.to_ascii_uppercase(),
                purpose: format!("{display} plugin: how agents use it"),
                body: format!("{}\n", body.trim_end()),
            })
        })
        .collect()
}

pub(crate) fn render_list() -> String {
    render_list_with(&[])
}

fn render_list_with(plugins: &[PluginGuide]) -> String {
    let mut output = String::from("Available docs:\n");
    for document in DOCS {
        writeln!(output, "  {:<16} {}", document.name, document.purpose).unwrap();
    }
    for guide in plugins {
        writeln!(output, "  {:<16} {}", guide.name, guide.purpose).unwrap();
    }
    output.push_str("\nRead one complete document: domios docs <NAME>\n");
    output
}

pub(crate) fn render_help() -> String {
    format!(
        "Read embedded Domios documentation.\n\nUsage: domios docs [NAME]\n\n{}",
        render_list()
    )
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct UnknownDocument {
    requested: String,
}

impl std::fmt::Display for UnknownDocument {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        writeln!(
            formatter,
            "No doc named '{}'. Available docs:",
            self.requested
        )?;
        for document in DOCS {
            writeln!(formatter, "  {:<16} {}", document.name, document.purpose)?;
        }
        Ok(())
    }
}

pub(crate) fn render_doc(name: &str) -> Result<&'static str, UnknownDocument> {
    canonical_name(name)
        .and_then(|name| DOCS.iter().find(|document| document.name == name))
        .map(|document| document.body)
        .ok_or_else(|| UnknownDocument {
            requested: name.to_string(),
        })
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::{plugin_guides_from, render_doc, render_list, render_list_with, DOCS};

    #[test]
    fn docs_without_name_lists_available_documents_with_purposes() {
        let list = render_list();
        for document in DOCS {
            assert!(list.contains(document.name));
            assert!(list.contains(document.purpose));
            assert!(!document.purpose.trim().is_empty());
            assert!(!document.purpose.contains('\n'));
        }
    }

    #[test]
    fn core_plugin_guides_are_listed_by_uppercased_id_without_shadowing_built_in_docs() {
        let guides = plugin_guides_from(&serde_json::json!({ "guides": [
            { "id": "opaque-q7", "display_name": "Opaque", "guide": "# OPAQUE GUIDE\nbody" },
            { "id": "orchestration", "display_name": "Shadow", "guide": "# SHADOW" },
            { "id": "blank-q7", "guide": "  " },
        ]}));
        assert_eq!(guides.len(), 1);
        assert_eq!(guides[0].name, "OPAQUE-Q7");
        assert_eq!(guides[0].body, "# OPAQUE GUIDE\nbody\n");
        let list = render_list_with(&guides);
        assert!(list.contains("OPAQUE-Q7"));
        assert!(list.contains(&guides[0].purpose));
        assert!(plugin_guides_from(&serde_json::json!({})).is_empty());
    }

    #[test]
    fn named_doc_is_byte_exact_complete_document() {
        for document in DOCS {
            assert_eq!(render_doc(document.name), Ok(document.body));
        }
    }

    #[test]
    fn document_names_are_case_insensitive() {
        assert_eq!(render_doc("orchestration"), render_doc("ORCHESTRATION"));
    }

    #[test]
    fn historical_aliases_resolve_case_insensitively_without_shadowing() {
        let mut names = DOCS
            .iter()
            .map(|doc| doc.name.to_ascii_lowercase())
            .collect::<HashSet<_>>();
        for (alias, target) in super::DOC_ALIASES {
            assert!(
                names.insert(alias.to_ascii_lowercase()),
                "duplicate alias {alias}"
            );
            assert!(
                DOCS.iter().any(|doc| doc.name == *target),
                "missing alias target {target}"
            );
            assert_eq!(render_doc(alias), render_doc(target));
            assert_eq!(render_doc(&alias.to_ascii_lowercase()), render_doc(target));
        }
        for (old, current) in [
            ("SENTINELS", "BLUEPRINTS"),
            ("SENTINEL-RECIPES", "BLUEPRINT-RECIPES"),
        ] {
            assert_eq!(super::canonical_name(old), Some(current));
        }
    }

    #[test]
    fn unknown_document_lists_valid_names() {
        let error = render_doc("missing").unwrap_err().to_string();
        assert!(error.contains("No doc named 'missing'"));
        for document in DOCS {
            assert!(error.contains(document.name));
        }
    }

    #[test]
    fn repository_build_docs_are_not_user_facing() {
        assert!(render_doc("BUILD").is_err());
        assert!(render_doc("BUILD-REFERENCE").is_err());
    }
}
