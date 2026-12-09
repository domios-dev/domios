use std::collections::BTreeMap;

use codeterm_team_package::{
    check_entries, check_yaml, CheckOptions, ExtensionValue, OrderedMap, Package, PackageFile,
    PackageFormat,
};

use super::*;
use crate::service::team_exchange::default_package;
use crate::service::team_template_payload::{apply_with, retain_opted_in, PayloadPort};

fn sample_backend() -> AppBackendSpec {
    AppBackendSpec {
        command: "node".into(),
        args: vec!["server.mjs".into(), "--port".into(), "3000".into()],
        cwd: Some(".".into()),
        env: BTreeMap::from([
            ("NODE_ENV".into(), "production".into()),
            ("WORKERS".into(), "4".into()),
        ]),
        mount: "/api".into(),
        health_path: Some("/api/health".into()),
        startup_timeout_ms: Some(10_000),
    }
}

fn sample_app(slug: &str, auto_open: bool, with_backend: bool) -> TeamBundledAppSpec {
    TeamBundledAppSpec {
        slug: slug.into(),
        title: format!("App {slug}"),
        description: format!("Bundled app {slug}"),
        icon: "gamepad".into(),
        dir: format!("apps/{slug}"),
        entry: "index.html".into(),
        auto_open,
        open_handles: if with_backend {
            vec!["scene".into()]
        } else {
            Vec::new()
        },
        opens: Vec::new(),
        when: Vec::new(),
        cli: None,
        skill: None,
        backend: with_backend.then(sample_backend),
        setup: with_backend.then(|| AppSetupSpec {
            command: "npm".into(),
            args: vec!["ci".into(), "--omit=dev".into()],
        }),
    }
}

fn package_with_apps(apps: &[TeamBundledAppSpec], sibling_key: Option<(&str, &str)>) -> Package {
    let mut package = default_package().expect("builtin default").clone();
    let mut existing = OrderedMap::new();
    if let Some((k, v)) = sibling_key {
        existing.insert(
            k.to_string(),
            ExtensionValue::Scalar {
                text: v.to_string(),
                plain: false,
            },
        );
    }
    let existing_val = (!existing.is_empty()).then_some(ExtensionValue::Map(existing));
    let x_domios = build_x_domios_extension(existing_val.as_ref(), apps);
    set_extension(&mut package.extensions, X_DOMIOS_KEY, x_domios);

    for app in apps {
        let entry_path = format!("{}/{}", app.dir, app.entry);
        let script_path = format!("{}/server.mjs", app.dir);
        package.document.files.push(PackageFile {
            path: entry_path.clone(),
            description: Some(format!("Bundled Domios app: {}", app.title)),
            content: None,
        });
        package
            .entries
            .insert(entry_path, b"<html><body>hi</body></html>".to_vec());
        package.document.files.push(PackageFile {
            path: script_path.clone(),
            description: Some(format!("Bundled Domios app: {}", app.title)),
            content: None,
        });
        package
            .entries
            .insert(script_path, b"console.log('ready');\n".to_vec());
    }
    package
}

#[test]
fn x_domios_apps_round_trip_through_yaml_and_preserve_siblings() {
    let apps = vec![
        sample_app("agent-office-3d", false, true),
        sample_app("quick-notes", true, false),
    ];
    let package = package_with_apps(&apps, Some(("custom_flag", "keep-me")));
    let package = crate::service::team_exchange::forms::single_file(&package)
        .expect("utf-8 bundled apps inline cleanly");

    let yaml = package.to_yaml();
    assert!(yaml.contains("x-domios:\n"));
    assert!(yaml.contains("custom_flag: keep-me"));
    assert!(
        !yaml.contains("auto_open: false"),
        "default auto_open=false must be omitted:\n{yaml}"
    );
    assert!(yaml.contains("auto_open: true"));
    assert!(yaml.contains("open_handles: [scene]"));
    assert!(yaml.contains("startup_timeout_ms: 10000"));
    assert!(yaml.contains("setup:\n"));
    assert!(yaml.contains("command: npm"));
    assert!(yaml.contains("args: [ci, \"--omit=dev\"]"));

    let checked = check_yaml(&yaml, &CheckOptions::default());
    assert!(checked.report.valid, "{:?}", checked.report.diagnostics);
    let reparsed = checked.package.expect("valid yaml package");
    let decoded = parse_x_domios_apps(&reparsed.extensions).expect("x-domios parses");
    assert_eq!(decoded, apps);

    let ExtensionValue::Map(root) = reparsed.extensions.get(X_DOMIOS_KEY).unwrap() else {
        panic!("x-domios map");
    };
    assert_eq!(
        root.get("custom_flag"),
        Some(&ExtensionValue::Scalar {
            text: "keep-me".into(),
            plain: true,
        })
    );
    assert_eq!(
        reparsed.to_yaml(),
        yaml,
        "YAML serialization with x-domios must be a fixed point"
    );

    assert_eq!(
        build_x_domios_extension(None, &[]),
        None,
        "empty apps with no siblings returns None"
    );
    let only_sibling = build_x_domios_extension(reparsed.extensions.get(X_DOMIOS_KEY), &[])
        .expect("sibling survives when apps are cleared");
    let ExtensionValue::Map(only_map) = only_sibling else {
        panic!("map");
    };
    assert!(only_map.get(X_DOMIOS_APPS_KEY).is_none());
    assert!(only_map.get("custom_flag").is_some());
}

#[test]
fn parse_x_domios_apps_rejects_traversal_invalid_slug_overlap_and_bad_backend() {
    assert_eq!(parse_x_domios_apps(&OrderedMap::new()).unwrap(), Vec::new());

    let mut bad_root = OrderedMap::new();
    bad_root.insert(
        X_DOMIOS_KEY.into(),
        ExtensionValue::Scalar {
            text: "oops".into(),
            plain: true,
        },
    );
    assert!(parse_x_domios_apps(&bad_root).is_err());

    let cases = [
        {
            let mut app = sample_app("ok-app", false, false);
            app.slug = "Bad_Slug".into();
            vec![app]
        },
        {
            let mut app = sample_app("ok-app", false, false);
            app.slug = "nul".into();
            vec![app]
        },
        {
            let mut app = sample_app("ok-app", false, false);
            app.dir = "../escape".into();
            vec![app]
        },
        {
            let mut app = sample_app("ok-app", false, false);
            app.dir = "/abs/path".into();
            vec![app]
        },
        {
            let mut app = sample_app("ok-app", false, false);
            app.dir = "apps\\win".into();
            vec![app]
        },
        {
            let mut app = sample_app("ok-app", false, false);
            app.entry = "../secret.txt".into();
            vec![app]
        },
        {
            let mut app = sample_app("ok-app", false, true);
            app.backend.as_mut().unwrap().cwd = Some("/etc".into());
            vec![app]
        },
        {
            let mut app = sample_app("ok-app", false, true);
            app.backend
                .as_mut()
                .unwrap()
                .env
                .insert("LD_PRELOAD".into(), "/tmp/evil.so".into());
            vec![app]
        },
        {
            let mut app = sample_app("ok-app", false, true);
            app.setup = Some(AppSetupSpec {
                command: "   ".into(),
                args: Vec::new(),
            });
            vec![app]
        },
        {
            let mut app = sample_app("ok-app", false, true);
            app.setup = Some(AppSetupSpec {
                command: "npm".into(),
                args: vec!["bad\narg".into()],
            });
            vec![app]
        },
        vec![sample_app("dup-slug", false, false), {
            let mut second = sample_app("dup-slug", false, false);
            second.dir = "apps/other".into();
            second
        }],
        vec![sample_app("parent-app", false, false), {
            let mut child = sample_app("child-app", false, false);
            child.dir = "apps/parent-app/nested".into();
            child
        }],
    ];

    for (index, bad_apps) in cases.into_iter().enumerate() {
        let mut extensions = OrderedMap::new();
        let ext = build_x_domios_extension(None, &bad_apps).unwrap();
        extensions.insert(X_DOMIOS_KEY.into(), ext);
        assert!(
            parse_x_domios_apps(&extensions).is_err(),
            "case {index} must be rejected"
        );
    }
}

#[test]
fn retain_opted_in_drops_opted_out_app_and_its_files_cleanly() {
    let apps = vec![
        sample_app("office-3d", false, true),
        sample_app("notes-pad", false, false),
    ];
    let package = package_with_apps(&apps, Some(("sibling", "preserved")));

    // Opting out of a single app file drops the whole app cleanly.
    let trimmed = retain_opted_in(&package, &["file:apps/office-3d/server.mjs".to_string()]);
    let remaining = parse_x_domios_apps(&trimmed.extensions).unwrap();
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].slug, "notes-pad");
    assert!(trimmed
        .document
        .files
        .iter()
        .all(|f| !f.path.starts_with("apps/office-3d/")));
    assert!(trimmed
        .entries
        .keys()
        .all(|p| !p.starts_with("apps/office-3d/")));
    assert!(trimmed.entries.contains_key("apps/notes-pad/index.html"));

    let checked = check_entries(
        PackageFormat::Folder,
        trimmed.archive_entries(),
        Vec::new(),
        &CheckOptions::default(),
    );
    assert!(checked.report.valid, "{:?}", checked.report.diagnostics);

    // Opting out of the remaining app by `app:<slug>` clears `apps` but keeps sibling keys.
    let trimmed_all = retain_opted_in(&trimmed, &["app:notes-pad".to_string()]);
    assert!(parse_x_domios_apps(&trimmed_all.extensions)
        .unwrap()
        .is_empty());
    assert!(trimmed_all.extensions.get(X_DOMIOS_KEY).is_some());
    assert!(trimmed_all.entries.keys().all(|p| !p.starts_with("apps/")));
}

#[test]
fn apply_records_failure_when_bundled_app_entry_is_missing() {
    struct NoopPort;
    impl PayloadPort for NoopPort {
        fn write_file(&self, _: &str, _: &str, _: &[u8]) -> Result<(), String> {
            Ok(())
        }
        fn files(&self, _: &str) -> Result<Vec<(String, Vec<u8>)>, String> {
            Ok(Vec::new())
        }
        fn seed_memory(
            &self,
            _: &str,
            _: &codeterm_team_package::PackageMemory,
        ) -> Result<(), String> {
            Ok(())
        }
        fn memory(
            &self,
            _: &str,
        ) -> Result<crate::service::team_template_payload::TeamMemory, String> {
            Ok(Default::default())
        }
        fn register_skill(
            &self,
            _: &str,
            _: &crate::service::team_template_payload::SkillFolder,
        ) -> Result<crate::service::team_template_payload::Landed, String> {
            Ok(crate::service::team_template_payload::Landed::Now)
        }
        fn skills(
            &self,
            _: &str,
        ) -> Result<Vec<crate::service::team_template_payload::SkillFolder>, String> {
            Ok(Vec::new())
        }
        fn apply_automation(
            &self,
            _: &str,
            _: &crate::service::team_template_payload::AutomationItem,
        ) -> Result<crate::service::team_template_payload::Landed, String> {
            Ok(crate::service::team_template_payload::Landed::Now)
        }
        fn automation(
            &self,
            _: &str,
        ) -> Result<Vec<crate::service::team_template_payload::AutomationItem>, String> {
            Ok(Vec::new())
        }
        fn apps(&self, _: &str) -> Result<Vec<CollectedTeamApp>, String> {
            Ok(Vec::new())
        }
        fn install_bundled_app(
            &self,
            _: &str,
            _: &TeamBundledAppSpec,
            _: &[(String, Vec<u8>)],
        ) -> Result<(), String> {
            Ok(())
        }
    }

    let mut package = package_with_apps(&[sample_app("broken-app", false, false)], None);
    package.entries.remove("apps/broken-app/index.html");
    package
        .document
        .files
        .retain(|file| file.path != "apps/broken-app/index.html");

    let result = apply_with(&NoopPort, "team_1", &package, &[]);
    assert_eq!(result.failed.len(), 1);
    assert_eq!(result.failed[0].id, "app:broken-app");
    assert!(result.failed[0].reason.contains("missing"));
}

#[test]
fn malformed_x_domios_never_leaks_apps_files_into_team_knowledge() {
    use std::cell::RefCell;

    #[derive(Default)]
    struct RecordingPort {
        written: RefCell<Vec<String>>,
    }
    impl PayloadPort for RecordingPort {
        fn write_file(&self, _: &str, path: &str, _: &[u8]) -> Result<(), String> {
            self.written.borrow_mut().push(path.to_string());
            Ok(())
        }
        fn files(&self, _: &str) -> Result<Vec<(String, Vec<u8>)>, String> {
            Ok(Vec::new())
        }
        fn seed_memory(
            &self,
            _: &str,
            _: &codeterm_team_package::PackageMemory,
        ) -> Result<(), String> {
            Ok(())
        }
        fn memory(
            &self,
            _: &str,
        ) -> Result<crate::service::team_template_payload::TeamMemory, String> {
            Ok(Default::default())
        }
        fn register_skill(
            &self,
            _: &str,
            _: &crate::service::team_template_payload::SkillFolder,
        ) -> Result<crate::service::team_template_payload::Landed, String> {
            Ok(crate::service::team_template_payload::Landed::Now)
        }
        fn skills(
            &self,
            _: &str,
        ) -> Result<Vec<crate::service::team_template_payload::SkillFolder>, String> {
            Ok(Vec::new())
        }
        fn apply_automation(
            &self,
            _: &str,
            _: &crate::service::team_template_payload::AutomationItem,
        ) -> Result<crate::service::team_template_payload::Landed, String> {
            Ok(crate::service::team_template_payload::Landed::Now)
        }
        fn automation(
            &self,
            _: &str,
        ) -> Result<Vec<crate::service::team_template_payload::AutomationItem>, String> {
            Ok(Vec::new())
        }
        fn apps(&self, _: &str) -> Result<Vec<CollectedTeamApp>, String> {
            Ok(Vec::new())
        }
        fn install_bundled_app(
            &self,
            _: &str,
            _: &TeamBundledAppSpec,
            _: &[(String, Vec<u8>)],
        ) -> Result<(), String> {
            Ok(())
        }
    }

    let mut package = package_with_apps(&[sample_app("bad-meta", false, false)], None);
    // Corrupt x-domios so parse_x_domios_apps fails, and add one legitimate knowledge file.
    set_extension(
        &mut package.extensions,
        X_DOMIOS_KEY,
        Some(ExtensionValue::Scalar {
            text: "broken".into(),
            plain: true,
        }),
    );
    package.document.files.push(PackageFile {
        path: "notes/ok.md".into(),
        description: None,
        content: None,
    });
    package.entries.insert("notes/ok.md".into(), b"ok".to_vec());

    let port = RecordingPort::default();
    let result = apply_with(&port, "team_1", &package, &[]);
    assert!(result.failed.iter().any(|f| f.id == "x-domios:apps"));
    let written = port.written.borrow();
    assert_eq!(*written, vec!["notes/ok.md".to_string()]);
}

#[test]
fn x_domios_apps_round_trip_when_cli_and_skill_and_reject_invalid_values() {
    use crate::service::workspace_apps::types::AppCliSpec;

    let mut app = sample_app("studio", false, false);
    app.when = vec!["make a video".into(), "edit video".into()];
    app.cli = Some(AppCliSpec {
        command: "vs".into(),
        entry: Some("cli/vs.mjs".into()),
        runtime: Some("node".into()),
        help: Some("vs --help".into()),
    });
    app.skill = Some("video-studio".into());

    let pkg = package_with_apps(&[app.clone()], None);
    let parsed = parse_x_domios_apps(&pkg.extensions).expect("parse discovery fields");
    assert_eq!(parsed, vec![app]);

    let mut bad_skill = sample_app("bad-skill", false, false);
    bad_skill.skill = Some("../escape".into());
    let bad_pkg = package_with_apps(&[bad_skill], None);
    let err = parse_x_domios_apps(&bad_pkg.extensions).unwrap_err();
    assert!(err.contains("skill"), "expected skill error, got: {err}");
}
