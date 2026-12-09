use std::cell::RefCell;
use std::path::Path;

use clap::Parser;
use serde_json::json;

use super::run::{
    build_resolve_request, classify_spawn_error, execute_plan, prefix_infra_error, ProcessRunner,
    SpawnError, SpawnSpec, APP_RUN_INFRA_EXIT_CODE, APP_RUN_NOT_FOUND_EXIT_CODE,
};
use super::*;
use crate::local_admission::operation_for;
use crate::transport::{transport_for, ApiVerdict, Local};
use crate::{normalize_agent_spawn_label_args, normalize_app_run_args, Cli, Commands};

struct MockRunner {
    exit_code: i32,
    recorded: RefCell<Option<SpawnSpec>>,
}

impl MockRunner {
    fn returning(exit_code: i32) -> Self {
        Self {
            exit_code,
            recorded: RefCell::new(None),
        }
    }
}

impl ProcessRunner for MockRunner {
    fn run(&self, spec: &SpawnSpec) -> Result<i32, SpawnError> {
        *self.recorded.borrow_mut() = Some(spec.clone());
        Ok(self.exit_code)
    }
}

fn parse_normalized(argv: &[&str]) -> Cli {
    let normalized = normalize_agent_spawn_label_args(normalize_app_run_args(
        argv.iter().map(|s| (*s).to_string()).collect(),
    ));
    Cli::try_parse_from(normalized).expect("parse domios app run command")
}

#[test]
fn app_run_parses_forwarded_flags_help_json_and_instance_and_uses_local_socket() {
    let cli = parse_normalized(&["domios", "app", "run", "stroika", "march", "loc_1_5"]);
    assert!(!cli.json);
    let transport = transport_for(&cli.command);
    assert_eq!(transport.local, Local::Socket);
    assert!(matches!(transport.api_verdict, ApiVerdict::Unsupported(_)));
    assert_eq!(operation_for(&cli.command, true), None);
    let Commands::App {
        action: AppAction::Run {
            slug,
            instance,
            args,
        },
    } = cli.command
    else {
        panic!("expected AppAction::Run");
    };
    assert_eq!(slug, "stroika");
    assert_eq!(instance, None);
    assert_eq!(args, vec!["march", "loc_1_5"]);

    // `--help` and `--json` after slug go straight to the app's CLI, not Domios clap.
    let help_cli = parse_normalized(&["domios", "app", "run", "stroika", "--help"]);
    let Commands::App {
        action: AppAction::Run { slug, args, .. },
    } = help_cli.command
    else {
        panic!("expected AppAction::Run");
    };
    assert_eq!(slug, "stroika");
    assert_eq!(args, vec!["--help"]);

    let json_cli = parse_normalized(&["domios", "app", "run", "stroika", "status", "--json"]);
    assert!(!json_cli.json);
    let Commands::App {
        action: AppAction::Run { args, .. },
    } = json_cli.command
    else {
        panic!("expected AppAction::Run");
    };
    assert_eq!(args, vec!["status", "--json"]);

    // Explicit `--instance` is consumed by Domios, while remaining args forward cleanly.
    let inst_cli = parse_normalized(&[
        "domios",
        "app",
        "run",
        "stroika",
        "--instance",
        "app_12345678",
        "march",
        "loc_1_5",
    ]);
    let Commands::App {
        action: AppAction::Run {
            slug,
            instance,
            args,
        },
    } = inst_cli.command
    else {
        panic!("expected AppAction::Run");
    };
    assert_eq!(slug, "stroika");
    assert_eq!(instance.as_deref(), Some("app_12345678"));
    assert_eq!(args, vec!["march", "loc_1_5"]);

    let req = build_resolve_request(&slug, instance.as_deref()).unwrap();
    assert_eq!(req.method, "POST");
    assert_eq!(req.path, "/api/apps/resolve-cli");
    assert_eq!(
        req.body,
        Some(json!({ "slug": "stroika", "instance": "app_12345678" }))
    );
}

#[test]
fn execute_plan_injects_env_runs_in_caller_cwd_and_preserves_exit_code() {
    let plan = json!({
        "app_id": "app_3e323abf",
        "slug": "stroika",
        "program": "node",
        "prefix_args": [],
        "entry_path": "/apps/stroika/cli/stroika.mjs",
        "payload_dir": "/apps/stroika",
        "env": {
            "DOMIOS_APP_URL": "http://127.0.0.1:55611",
            "DOMIOS_APP_PORT": "55611",
            "DOMIOS_APP_ID": "app_3e323abf",
            "DOMIOS_APP_SLUG": "stroika",
            "DOMIOS_APP_DIR": "/apps/stroika",
            "DOMIOS_APP_DATA_DIR": "/apps-data/stroika",
            "DOMIOS_CALLER_TAB_ID": "tab_42",
            "DOMIOS_CALLER_AGENT": "Eight"
        },
        "unset_env": ["DOMIOS_STALE_MARKER"]
    });
    let runner = MockRunner::returning(42);
    let cwd = Path::new("/caller/work");
    let user_args = vec!["march".to_string(), "loc_1_5".to_string()];

    let code = execute_plan(&plan, &user_args, cwd, &runner).unwrap();
    assert_eq!(code, 42);

    let spec = runner.recorded.borrow().clone().expect("runner called");
    assert_eq!(spec.program, "node");
    assert_eq!(
        spec.args,
        vec!["/apps/stroika/cli/stroika.mjs", "march", "loc_1_5"]
    );
    assert_eq!(spec.cwd, cwd);
    assert_eq!(
        spec.env.get("DOMIOS_APP_URL").map(String::as_str),
        Some("http://127.0.0.1:55611")
    );
    assert_eq!(
        spec.env.get("DOMIOS_APP_DATA_DIR").map(String::as_str),
        Some("/apps-data/stroika")
    );
    assert_eq!(
        spec.env.get("DOMIOS_CALLER_TAB_ID").map(String::as_str),
        Some("tab_42")
    );
    assert_eq!(
        spec.env.get("DOMIOS_CALLER_AGENT").map(String::as_str),
        Some("Eight")
    );
    assert_eq!(spec.unset_env, vec!["DOMIOS_STALE_MARKER"]);
}

#[test]
fn app_run_formats_structured_daemon_refusals_cleanly() {
    let action = AppAction::Run {
        slug: "stroika".into(),
        instance: None,
        args: vec!["status".into()],
    };
    let not_running = format_http_error(
        &action,
        404,
        r#"{"ok":false,"error":"app_not_running","slug":"stroika","message":"No running instance of app 'stroika' found. Launch it with `domios app launch stroika`."}"#,
    );
    assert!(not_running.message.contains("domios app launch stroika"));

    let ambiguous = format_http_error(
        &action,
        409,
        r#"{"ok":false,"error":"ambiguous_instance","slug":"stroika","candidates":[{"app_id":"app_1","scope":"team:t1"},{"app_id":"app_2","scope":"team:t1"}],"message":"Multiple running instances of 'stroika' match: app_1 (team:t1), app_2 (team:t1). Pass --instance <app_id>."}"#,
    );
    assert!(ambiguous.message.contains("app_1"));
    assert!(ambiguous.message.contains("app_2"));

    let no_entry = format_http_error(
        &action,
        400,
        r#"{"ok":false,"error":"cli_entry_missing","slug":"canvas","message":"App 'canvas' does not declare cli.entry in its manifest."}"#,
    );
    assert!(no_entry.message.contains("cli.entry"));

    let bad_manifest = prefix_infra_error(format_http_error(
        &action,
        422,
        r#"{"ok":false,"error":"invalid_manifest","path":"/apps/stroika/domios-app.json","field":"id","message":"Invalid app manifest '/apps/stroika/domios-app.json': missing required field 'id'"}"#,
    ));
    assert!(bad_manifest.message.contains("domios-app.json"));
    assert!(bad_manifest.message.contains("'id'"));
    assert_eq!(
        bad_manifest
            .data
            .as_ref()
            .and_then(|d| d.get("field"))
            .and_then(Value::as_str),
        Some("id")
    );

    let backend_down = prefix_infra_error(format_http_error(
        &action,
        503,
        r#"{"ok":false,"error":"backend_not_running","slug":"stroika","app_id":"app_1","message":"Managed backend for app 'stroika' (app_1) is not running. Reload it with `domios app reload app_1`."}"#,
    ));
    assert_eq!(APP_RUN_INFRA_EXIT_CODE, 125);
    assert_eq!(APP_RUN_NOT_FOUND_EXIT_CODE, 127);
    assert!(backend_down.message.starts_with("domios app run: "));
    assert!(backend_down.message.contains("domios app reload app_1"));

    let not_found = classify_spawn_error(
        "node",
        "cli/stroika.mjs",
        &std::io::Error::new(std::io::ErrorKind::NotFound, "missing binary"),
    );
    assert_eq!(not_found.exit_code, 127);
    let perm_denied = classify_spawn_error(
        "node",
        "cli/stroika.mjs",
        &std::io::Error::new(std::io::ErrorKind::PermissionDenied, "denied"),
    );
    assert_eq!(perm_denied.exit_code, 125);
}

#[test]
fn app_run_help_prints_domios_help_and_forwarded_agent_spawn_is_not_rewritten() {
    let help_argv = normalize_agent_spawn_label_args(normalize_app_run_args(
        ["domios", "app", "run", "--help"]
            .into_iter()
            .map(str::to_owned)
            .collect(),
    ));
    let Err(err) = Cli::try_parse_from(help_argv) else {
        panic!("domios app run --help should print help");
    };
    assert_eq!(err.kind(), clap::error::ErrorKind::DisplayHelp);
    let rendered = err.to_string();
    assert!(rendered.contains("--instance"));
    assert!(rendered.contains("Run a Workspace App's declared CLI entry script"));

    // App arguments containing `agent spawn --title ...` must pass through untouched.
    let cli = parse_normalized(&[
        "domios", "app", "run", "stroika", "agent", "spawn", "--title", "foo", "bar",
    ]);
    let Commands::App {
        action: AppAction::Run { slug, args, .. },
    } = cli.command
    else {
        panic!("expected AppAction::Run");
    };
    assert_eq!(slug, "stroika");
    assert_eq!(args, vec!["agent", "spawn", "--title", "foo", "bar"]);
}

#[test]
fn open_save_cli_entry_flags_and_docs_runnable_header() {
    let cli = Cli::try_parse_from([
        "domios",
        "app",
        "save",
        "app_3e323abf",
        "--slug",
        "stroika",
        "--cli",
        "stroika",
        "--cli-entry",
        "cli/stroika.mjs",
        "--cli-runtime",
        "node",
        "--cli-help",
        "stroika --help",
    ])
    .expect("parse save with --cli-entry");
    let Commands::App { action } = cli.command else {
        panic!("expected App");
    };
    let req = build_request(&action, Path::new(".")).unwrap();
    let body = req.body.unwrap();
    assert_eq!(body["cli"]["command"], "stroika");
    assert_eq!(body["cli"]["entry"], "cli/stroika.mjs");
    assert_eq!(body["cli"]["runtime"], "node");
    assert_eq!(body["cli"]["help"], "stroika --help");

    let docs_action = AppAction::Docs {
        slug: "stroika".into(),
    };
    let lines = human_lines(
        &docs_action,
        &json!({
            "slug": "stroika",
            "title": "Stroika",
            "run": "domios app run stroika --help",
            "content": "# Stroika\nTown builder.\n"
        }),
    );
    assert_eq!(lines[0], "CLI: `domios app run stroika --help`");
    assert_eq!(lines[2], "# Stroika\nTown builder.");
}
