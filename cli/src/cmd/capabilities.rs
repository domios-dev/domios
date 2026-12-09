use clap::CommandFactory;
use serde_json::Value;

use crate::Cli;

#[derive(Debug, PartialEq, Eq)]
enum Projection {
    Cli(String),
    RpcOnly(Option<&'static str>),
}

fn command_exists(path: &str) -> bool {
    let mut command = Cli::command();
    for segment in path.split_whitespace() {
        let Some(next) = command
            .get_subcommands()
            .find(|subcommand| subcommand.get_name() == segment)
            .cloned()
        else {
            return false;
        };
        command = next;
    }
    true
}

fn direct_cli_override(method: &str) -> Option<&'static str> {
    match method {
        "system.identify" => Some("identify"),
        "system.capabilities" => Some("capabilities"),
        "notification.create" => Some("notify send"),
        "notification.list" => Some("notify list"),
        "notification.clear" => Some("notify clear"),
        "services.list" => Some("service list"),
        "services.create" => Some("service create"),
        "services.get" => Some("service get"),
        "services.update" => Some("service update"),
        "services.delete" => Some("service delete"),
        "services.regenerate_token" => Some("service regenerate-token"),
        _ => None,
    }
}

fn rpc_only_replacement(method: &str) -> Option<&'static str> {
    match method {
        "agent.children" | "agent.hierarchy" => Some("agent ledger"),
        "tab.send_text" => Some("send"),
        "tab.get_output" => Some("tab get-text"),
        _ => None,
    }
}

fn conventional_path(method: &str) -> String {
    method.replace('.', " ").replace('_', "-")
}

fn project(method: &str) -> Projection {
    if let Some(path) = direct_cli_override(method) {
        return if command_exists(path) {
            Projection::Cli(path.into())
        } else {
            Projection::RpcOnly(None)
        };
    }
    let candidate = conventional_path(method);
    if command_exists(&candidate) {
        Projection::Cli(candidate)
    } else {
        Projection::RpcOnly(rpc_only_replacement(method))
    }
}

/// One line per installed plugin that accepts agent verbs.
fn render_plugins(value: &Value) -> String {
    let Some(plugins) = value.get("plugins").and_then(Value::as_array) else {
        return String::new();
    };
    let mut out = String::new();
    for plugin in plugins {
        let Some(id) = plugin.get("id").and_then(Value::as_str) else {
            continue;
        };
        let name = plugin
            .get("displayName")
            .and_then(Value::as_str)
            .unwrap_or(id);
        let verbs: Vec<&str> = plugin
            .get("verbs")
            .and_then(Value::as_array)
            .map(|verbs| verbs.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let verbs = if verbs.is_empty() {
            "none declared".to_string()
        } else {
            verbs.join(" | ")
        };
        out.push_str(&format!(
            "plugin {id} ({name})  [CLI: `domios plugin {id} <verb>`]  verbs: {verbs}\n"
        ));
    }
    out
}

/// One line per saved Workspace App visible to the caller's scope.
fn render_apps(value: &Value) -> String {
    let Some(apps) = value.get("apps").and_then(Value::as_array) else {
        return String::new();
    };
    let mut out = String::new();
    for app in apps {
        let Some(slug) = app.get("slug").and_then(Value::as_str) else {
            continue;
        };
        let title = app.get("title").and_then(Value::as_str).unwrap_or(slug);
        let description = app
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let when: Vec<&str> = app
            .get("when")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let opens: Vec<&str> = app
            .get("opens")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let embeds: Vec<&str> = app
            .get("embeds")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let scopes: Vec<&str> = app
            .get("installed_scopes")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let running: Vec<&str> = app
            .get("running")
            .and_then(Value::as_array)
            .map(|items| items.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let cli_cmd = app
            .get("cli")
            .and_then(|c| c.get("command"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let cli_entry = app
            .get("cli")
            .and_then(|c| c.get("entry"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let cli_help = app
            .get("cli")
            .and_then(|c| c.get("help"))
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let cli_run = app
            .get("run")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let skill = app
            .get("skill")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let installed = app
            .get("installed")
            .and_then(Value::as_bool)
            .unwrap_or(true);
        if !installed {
            let has_backend = app
                .get("has_backend")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let has_sensitive_permissions = app
                .get("sensitive_permissions")
                .and_then(Value::as_array)
                .is_some_and(|items| !items.is_empty());
            let default_install = format!("domios app install {slug}");
            let install = app
                .get("install")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(|s| s.strip_suffix(" --yes").unwrap_or(s))
                .unwrap_or(&default_install);
            let note = if has_backend {
                "official channel, runs backend"
            } else if has_sensitive_permissions {
                "official channel, host permissions"
            } else {
                "official channel"
            };
            let mut line = format!("app {slug} ({title})");
            if let Some(desc) = description {
                line.push_str(&format!(" — {desc}"));
            }
            line.push_str(&format!("  not installed ({note})"));
            if !when.is_empty() {
                line.push_str(&format!("  when: {}", when.join(" | ")));
            }
            if !opens.is_empty() {
                line.push_str(&format!("  opens: {}", opens.join(", ")));
            }
            line.push_str(&format!("  [install: `{install}`]\n"));
            out.push_str(&line);
            continue;
        }

        let editable = app.get("editable").and_then(Value::as_bool).unwrap_or(true);
        let is_core = app.get("core").and_then(Value::as_bool).unwrap_or(false);
        let fork_hint = app
            .get("fork_hint")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty());
        let forked_from = app
            .get("forked_from")
            .filter(|v| v.is_object())
            .and_then(|v| {
                let orig = v.get("slug").and_then(Value::as_str)?;
                let rev = v.get("revision").and_then(Value::as_u64).unwrap_or(1);
                let moved = v.get("upstream_updated").and_then(Value::as_bool) == Some(true);
                let note = if moved { " (upstream updated)" } else { "" };
                Some(format!("{orig}@r{rev}{note}"))
            });
        let default_launch = format!("domios app launch {slug} --scope team|general|tab");
        let launch = app
            .get("launch")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .unwrap_or(&default_launch);

        let mut line = format!("app {slug} ({title})");
        if let Some(desc) = description {
            line.push_str(&format!(" — {desc}"));
        }
        if editable {
            line.push_str("  editable");
        } else if is_core {
            match fork_hint {
                Some(hint) => line.push_str(&format!("  core (fork to modify: `{hint}`)")),
                None => line.push_str("  core"),
            }
        } else if let Some(hint) = fork_hint {
            line.push_str(&format!("  bundled (fork to modify: `{hint}`)"));
        } else {
            line.push_str("  bundled");
        }
        if let Some(origin) = forked_from {
            line.push_str(&format!("  forked_from: {origin}"));
        }
        if !when.is_empty() {
            line.push_str(&format!("  when: {}", when.join(" | ")));
        }
        if !opens.is_empty() {
            line.push_str(&format!("  opens: {}", opens.join(", ")));
        }
        if !embeds.is_empty() {
            line.push_str(&format!("  embeds: {}", embeds.join(", ")));
        }
        if !scopes.is_empty() {
            line.push_str(&format!("  scopes: {}", scopes.join(", ")));
        }
        let running_text = if running.is_empty() {
            "none".to_string()
        } else {
            running.join(", ")
        };
        line.push_str(&format!("  running: {running_text}"));
        if cli_entry.is_some() || cli_run.is_some() {
            let run_help = cli_run
                .map(str::to_owned)
                .unwrap_or_else(|| format!("domios app run {slug} --help"));
            line.push_str(&format!(
                "  cli: `domios app run {slug}` (help: `{run_help}`)"
            ));
        } else if let Some(cmd) = cli_cmd {
            match cli_help {
                Some(help) => line.push_str(&format!("  cli: `{cmd}` (help: `{help}`)")),
                None => line.push_str(&format!("  cli: `{cmd}`")),
            }
        }
        if let Some(skill_slug) = skill {
            line.push_str(&format!("  skill: {skill_slug}"));
        }
        line.push_str(&format!("  [launch: `{launch}`]\n"));
        out.push_str(&line);
    }
    if let Some(status) = value.get("app_channel_status").filter(|v| v.is_object()) {
        let state = status
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("offline");
        if state != "ready" {
            if let Some(msg) = status
                .get("message")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            {
                out.push_str(&format!("apps channel ({state}): {msg}\n"));
            }
        }
    }
    out
}

pub fn render(value: &Value) -> String {
    // Apps lead so `capabilities | head` keeps them as the plugin list grows.
    let mut header = render_apps(value);
    header.push_str(&render_plugins(value));
    let Some(methods) = value
        .get("methods")
        .and_then(Value::as_array)
        .or_else(|| value.as_array())
    else {
        return if header.is_empty() {
            "No capabilities reported.\n".into()
        } else {
            header
        };
    };
    let mut out = header;
    for method in methods.iter().filter_map(Value::as_str) {
        match project(method) {
            Projection::Cli(path) => {
                out.push_str(&format!("{method}  [CLI: `domios {path}`]\n"));
            }
            Projection::RpcOnly(Some(replacement)) => out.push_str(&format!(
                "{method}  [RPC only; use `domios {replacement}`]\n"
            )),
            Projection::RpcOnly(None) => {
                out.push_str(&format!("{method}  [RPC only/internal]\n"));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn capabilities_mark_rpc_only_and_name_cli_replacements() {
        let out = render(&json!({"methods": [
            "system.identify",
            "notification.create",
            "services.list",
            "mem.search",
            "agent.children",
            "tab.resize"
        ], "protocol": "json-rpc-2.0"}));
        assert!(out.contains("system.identify  [CLI: `domios identify`]"));
        assert!(out.contains("notification.create  [CLI: `domios notify send`]"));
        assert!(out.contains("services.list  [CLI: `domios service list`]"));
        assert!(out.contains("mem.search  [CLI: `domios mem search`]"));
        assert!(out.contains("agent.children  [RPC only; use `domios agent ledger`]"));
        assert!(out.contains("tab.resize  [RPC only/internal]"));
    }

    #[test]
    fn capabilities_list_each_plugin_with_its_verbs_on_one_line() {
        let out = render(&json!({
            "methods": ["system.identify"],
            "plugins": [
                {"id": "opaque-a", "displayName": "Opaque A", "verbs": ["zz-one", "zz-two <x>"]},
                {"id": "opaque-b", "displayName": "Opaque B", "verbs": []}
            ]
        }));
        let line_a = out
            .lines()
            .find(|line| line.contains("opaque-a"))
            .expect("plugin a listed");
        assert!(line_a.contains("domios plugin opaque-a <verb>"));
        assert!(line_a.contains("zz-one") && line_a.contains("zz-two <x>"));
        assert_eq!(out.lines().filter(|l| l.contains("opaque-b")).count(), 1);
        assert!(out.contains("system.identify  [CLI: `domios identify`]"));
    }

    #[test]
    fn capabilities_list_each_saved_app_with_triggers_scopes_running_cli_skill_and_launch_on_one_line(
    ) {
        let out = render(&json!({
            "methods": ["system.identify"],
            "plugins": [],
            "apps": [
                {
                    "slug": "media-bench",
                    "title": "Media Bench",
                    "description": "Timeline editor and exporter",
                    "when": ["edit video", "make a short video"],
                    "opens": ["video-project", "clip"],
                    "installed_scopes": ["general", "team:team_1"],
                    "running": ["app_11111111"],
                    "cli": {"command": "mb", "help": "mb --help"},
                    "skill": "media-bench",
                    "editable": true,
                    "forked_from": {"slug": "base-media", "revision": 3},
                    "launch": "domios app launch media-bench --scope team|general|tab"
                },
                {
                    "slug": "minimal-tool",
                    "title": "Minimal Tool",
                    "description": "Compact helper",
                    "when": [],
                    "installed_scopes": ["general"],
                    "running": [],
                    "editable": false,
                    "fork_hint": "domios app fork minimal-tool",
                    "launch": "domios app launch minimal-tool --scope team|general|tab"
                },
                {
                    "slug": "canvas",
                    "title": "Canvas",
                    "description": "Core visual board",
                    "core": true,
                    "when": ["draw diagram"],
                    "installed_scopes": ["general"],
                    "running": [],
                    "editable": false,
                    "fork_hint": "domios app fork canvas",
                    "launch": "domios app launch canvas --scope team|general|tab"
                }
            ]
        }));
        let full_line = out
            .lines()
            .find(|line| line.starts_with("app media-bench (Media Bench)"))
            .expect("full app line");
        assert!(full_line.contains("Timeline editor and exporter"));
        assert!(full_line.contains("editable"));
        assert!(full_line.contains("forked_from: base-media@r3"));
        assert!(full_line.contains("when: edit video | make a short video"));
        assert!(full_line.contains("opens: video-project, clip"));
        assert!(full_line.contains("scopes: general, team:team_1"));
        assert!(full_line.contains("running: app_11111111"));
        assert!(full_line.contains("cli: `mb` (help: `mb --help`)"));
        assert!(full_line.contains("skill: media-bench"));
        assert!(full_line.contains("domios app launch media-bench --scope team|general|tab"));
        assert_eq!(out.lines().filter(|l| l.contains("media-bench")).count(), 1);

        let minimal_line = out
            .lines()
            .find(|line| line.starts_with("app minimal-tool (Minimal Tool)"))
            .expect("minimal app line");
        assert!(minimal_line.contains("bundled (fork to modify: `domios app fork minimal-tool`)"));
        assert!(minimal_line.contains("running: none"));
        assert!(!minimal_line.contains("when:"));
        assert!(!minimal_line.contains("cli:"));
        assert!(!minimal_line.contains("skill:"));
        assert!(minimal_line.contains("domios app launch minimal-tool --scope team|general|tab"));

        let core_line = out
            .lines()
            .find(|line| line.starts_with("app canvas (Canvas)"))
            .expect("core app line");
        assert!(core_line.contains("core (fork to modify: `domios app fork canvas`)"));
    }

    #[test]
    fn capabilities_render_uninstalled_official_apps_on_one_line_and_calm_channel_status() {
        let out = render(&json!({
            "methods": ["system.identify"],
            "plugins": [],
            "apps": [
                {
                    "slug": "studio-fixture",
                    "title": "Studio Fixture",
                    "description": "Edit media projects",
                    "installed": false,
                    "channel": "codeterm-plugins",
                    "plugin_id": "studio-fixture",
                    "has_backend": true,
                    "when": ["edit media"],
                    "opens": ["media-project"],
                    "installed_scopes": [],
                    "running": [],
                    "editable": false,
                    "install": "domios app install studio-fixture",
                    "launch": ""
                }
            ],
            "app_channel_status": {
                "channel": "codeterm-plugins",
                "state": "offline",
                "message": "Offline — showing cached official apps."
            }
        }));
        let line = out
            .lines()
            .find(|l| l.starts_with("app studio-fixture (Studio Fixture)"))
            .expect("uninstalled official app line");
        assert!(line.contains("not installed (official channel, runs backend)"));
        assert!(line.contains("when: edit media"));
        assert!(line.contains("opens: media-project"));
        assert!(line.contains("[install: `domios app install studio-fixture`]"));
        assert!(!line.contains("--yes"));
        assert!(!line.contains("owner consent"));
        assert_eq!(
            out.lines().filter(|l| l.contains("studio-fixture")).count(),
            1
        );
        assert!(out.contains("apps channel (offline): Offline — showing cached official apps."));
    }

    #[test]
    fn capabilities_render_runnable_domios_app_run_form_for_cli_entry_apps() {
        let out = render(&json!({
            "methods": ["system.identify"],
            "plugins": [],
            "apps": [
                {
                    "slug": "stroika",
                    "title": "Stroika",
                    "description": "Town builder",
                    "when": ["play stroika"],
                    "installed_scopes": ["team:team_1"],
                    "running": ["app_3e323abf"],
                    "cli": {"command": "stroika", "entry": "cli/stroika.mjs", "help": "stroika --help"},
                    "run": "domios app run stroika --help",
                    "editable": true,
                    "launch": "domios app launch stroika --scope team|general|tab"
                }
            ]
        }));
        let line = out
            .lines()
            .find(|l| l.starts_with("app stroika (Stroika)"))
            .expect("stroika line");
        assert!(
            line.contains("cli: `domios app run stroika` (help: `domios app run stroika --help`)")
        );
    }
}
