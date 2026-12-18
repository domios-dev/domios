use std::collections::BTreeMap;

use serde_json::{json, Value};

use super::*;

fn decl() -> ScheduleDecl {
    ScheduleDecl {
        id: "review".into(),
        enabled_setting: "review_on".into(),
        frequency_setting: "review_freq".into(),
        frequencies: BTreeMap::from([
            ("daily".to_string(), "0 6 * * *".to_string()),
            ("weekly".to_string(), "0 6 * * 1".to_string()),
        ]),
        prompt_file: "prompt.md".into(),
        skill: Some("review-skill".into()),
    }
}

fn schema() -> Value {
    json!([{ "kind": "section", "fields": [
        { "kind": "toggle", "key": "review_on", "default": false },
        { "kind": "select", "key": "review_freq", "default": "weekly" }
    ]}])
}

fn want(settings: Value, permitted: bool) -> Option<DesiredCron> {
    desired_cron(
        "demo",
        &decl(),
        permitted,
        &settings,
        Some(&schema()),
        Some("do it\n"),
    )
}

fn existing(want: &DesiredCron) -> ExistingCron {
    ExistingCron {
        id: "job-1".into(),
        name: want.name.clone(),
        schedule: want.schedule.clone(),
        task: want.task.clone(),
        skill: want.skill.clone(),
        enabled: true,
        workspace_id: "general".into(),
        team_id: None,
    }
}

#[test]
fn default_off_and_missing_grant_ask_for_no_cron() {
    assert_eq!(want(json!({}), true), None);
    assert_eq!(want(json!({ "review_on": true }), false), None);
}

#[test]
fn toggle_on_uses_schema_default_frequency_and_declared_skill() {
    let desired = want(json!({ "review_on": true }), true).unwrap();
    assert_eq!(desired.name, "plugin:demo:review");
    assert_eq!(desired.schedule, "0 6 * * 1");
    assert_eq!(desired.task, "do it");
    assert_eq!(desired.skill.as_deref(), Some("review-skill"));
    let daily = want(json!({ "review_on": true, "review_freq": "daily" }), true).unwrap();
    assert_eq!(daily.schedule, "0 6 * * *");
}

#[test]
fn unknown_frequency_or_missing_prompt_asks_for_no_cron() {
    assert_eq!(
        want(json!({ "review_on": true, "review_freq": "hourly" }), true),
        None
    );
    let settings = json!({ "review_on": true });
    assert_eq!(
        desired_cron("demo", &decl(), true, &settings, Some(&schema()), None),
        None
    );
}

#[test]
fn reconcile_creates_once_then_is_idempotent() {
    let desired = vec![want(json!({ "review_on": true }), true).unwrap()];
    assert_eq!(
        plan_reconcile(&desired, "general", &[]),
        vec![ScheduleAction::Create(desired[0].clone())]
    );
    assert!(plan_reconcile(&desired, "general", &[existing(&desired[0])]).is_empty());
}

#[test]
fn frequency_change_updates_in_place_and_reenables() {
    let old = want(json!({ "review_on": true }), true).unwrap();
    let new = want(json!({ "review_on": true, "review_freq": "daily" }), true).unwrap();
    let mut job = existing(&old);
    job.enabled = false;
    assert_eq!(
        plan_reconcile(std::slice::from_ref(&new), "general", &[job]),
        vec![ScheduleAction::Update {
            id: "job-1".into(),
            desired: new
        }]
    );
}

#[test]
fn off_or_revoked_disables_keeping_the_job_and_foreign_crons_are_untouched() {
    let old = want(json!({ "review_on": true }), true).unwrap();
    let mut foreign = existing(&old);
    foreign.id = "job-2".into();
    foreign.name = "nightly-build".into();
    assert_eq!(
        plan_reconcile(&[], "general", &[existing(&old), foreign]),
        vec![ScheduleAction::Disable { id: "job-1".into() }]
    );
    let mut off = existing(&old);
    off.enabled = false;
    assert!(plan_reconcile(&[], "general", &[off.clone()]).is_empty());
    assert_eq!(
        plan_reconcile(std::slice::from_ref(&old), "general", &[off]),
        vec![ScheduleAction::Update {
            id: "job-1".into(),
            desired: old
        }]
    );
}

#[test]
fn duplicates_and_wrong_scope_are_replaced_by_exactly_one() {
    let desired = want(json!({ "review_on": true }), true).unwrap();
    let mut twin = existing(&desired);
    twin.id = "job-2".into();
    assert_eq!(
        plan_reconcile(
            std::slice::from_ref(&desired),
            "general",
            &[existing(&desired), twin]
        ),
        vec![ScheduleAction::Delete { id: "job-2".into() }]
    );
    let mut stray = existing(&desired);
    stray.team_id = Some("team-1".into());
    assert_eq!(
        plan_reconcile(std::slice::from_ref(&desired), "general", &[stray]),
        vec![
            ScheduleAction::Delete { id: "job-1".into() },
            ScheduleAction::Create(desired)
        ]
    );
}

fn jobs() -> Vec<(&'static str, &'static str)> {
    vec![
        ("job-other", "plugin:other:model-choice-review"),
        ("job-own", "plugin:analytics:model-choice-review"),
    ]
}

#[test]
fn a_plugin_finds_only_its_own_schedule_job() {
    assert_eq!(
        own_job_id(jobs().into_iter(), "analytics", "model-choice-review").unwrap(),
        "job-own"
    );
    assert_eq!(
        own_job_id(jobs().into_iter(), "other", "model-choice-review").unwrap(),
        "job-other"
    );
}

#[test]
fn another_plugins_job_is_unreachable_when_the_caller_has_none() {
    let only_other = vec![("job-other", "plugin:other:model-choice-review")];
    assert_eq!(
        own_job_id(only_other.into_iter(), "analytics", "model-choice-review").unwrap_err(),
        "schedule is not enabled"
    );
}

#[test]
fn separators_and_empty_ids_are_refused() {
    for (plugin, schedule) in [
        ("analytics", "x:model-choice-review"),
        ("analytics", ""),
        ("", "model-choice-review"),
    ] {
        assert_eq!(
            own_job_id(jobs().into_iter(), plugin, schedule).unwrap_err(),
            "unknown schedule"
        );
    }
}

#[test]
fn prompt_and_schema_reads_reject_traversal_directories_and_symlinks() {
    let root = tempfile::tempdir().unwrap();
    let bundle = root.path().join("demo");
    let outside = root.path().join("secret.md");
    std::fs::create_dir_all(bundle.join("subdir")).unwrap();
    std::fs::write(&outside, "secret").unwrap();
    std::fs::write(bundle.join("prompt.md"), "ok prompt").unwrap();

    assert_eq!(
        read_prompt(&bundle, "prompt.md").as_deref(),
        Some("ok prompt")
    );
    assert_eq!(read_prompt(&bundle, "../secret.md"), None);
    assert_eq!(read_prompt(&bundle, &outside.to_string_lossy()), None);
    assert_eq!(read_prompt(&bundle, "subdir"), None);

    #[cfg(unix)]
    {
        let link = bundle.join("escape.md");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert_eq!(read_prompt(&bundle, "escape.md"), None);
        let internal_link = bundle.join("alias.md");
        std::os::unix::fs::symlink(bundle.join("prompt.md"), &internal_link).unwrap();
        assert_eq!(read_prompt(&bundle, "alias.md"), None);
    }

    #[cfg(windows)]
    {
        let link = bundle.join("escape.md");
        if std::os::windows::fs::symlink_file(&outside, &link).is_ok() {
            assert_eq!(read_prompt(&bundle, "escape.md"), None);
        }
    }

    std::fs::write(
        bundle.join("plugin.json"),
        serde_json::json!({
            "id": "demo",
            "version": "1.0.0",
            "displayName": "Demo",
            "settingsSchema": "../secret.md"
        })
        .to_string(),
    )
    .unwrap();
    let state = read_bundle_state(&bundle).unwrap();
    assert!(
        state.schema.is_none(),
        "traversal settingsSchema must be ignored"
    );
}

#[test]
fn disabled_plugin_disables_crons_and_reenabling_restores_them() {
    let root = tempfile::tempdir().unwrap();
    let plugin_id = "demo-schedule-toggle-test";
    let bundle = root.path().join(plugin_id);
    std::fs::create_dir_all(&bundle).unwrap();
    std::fs::write(bundle.join("prompt.md"), "run review\n").unwrap();
    std::fs::write(
        bundle.join("grants.yaml"),
        "permissions:\n  schedules: true\n",
    )
    .unwrap();
    std::fs::write(
        bundle.join("config.yaml"),
        "review_on: true\nreview_freq: weekly\n",
    )
    .unwrap();
    std::fs::write(
        bundle.join("plugin.json"),
        json!({
            "id": plugin_id,
            "version": "1.0.0",
            "displayName": "Demo",
            "permissions": { "schedules": true },
            "schedules": [{
                "id": "review",
                "enabledSetting": "review_on",
                "frequencySetting": "review_freq",
                "frequencies": { "weekly": "0 6 * * 1" },
                "promptFile": "prompt.md"
            }]
        })
        .to_string(),
    )
    .unwrap();

    let enabled_desired = desired_from_bundles_with_config(root.path(), None);
    assert_eq!(enabled_desired.len(), 1);
    let want = enabled_desired[0].clone();
    assert_eq!(want.name, cron_name(plugin_id, "review"));

    // Disabling in AppConfig.plugins drops desired crons -> plan_reconcile disables the job.
    let disabled_cfg =
        std::collections::HashMap::from([(plugin_id.to_string(), json!({ "enabled": false }))]);
    assert!(desired_from_bundles_with_config(root.path(), Some(&disabled_cfg)).is_empty());
    assert_eq!(
        plan_reconcile(&[], "general", &[existing(&want)]),
        vec![ScheduleAction::Disable { id: "job-1".into() }]
    );

    // Re-enabling in AppConfig.plugins restores the cron -> plan_reconcile re-enables it.
    let reenabled_cfg =
        std::collections::HashMap::from([(plugin_id.to_string(), json!({ "enabled": true }))]);
    let restored = desired_from_bundles_with_config(root.path(), Some(&reenabled_cfg));
    assert_eq!(restored, vec![want.clone()]);
    let mut disabled_job = existing(&want);
    disabled_job.enabled = false;
    assert_eq!(
        plan_reconcile(&restored, "general", &[disabled_job.clone()]),
        vec![ScheduleAction::Update {
            id: "job-1".into(),
            desired: want.clone(),
        }]
    );

    // Disabling in config.yaml also drops desired crons, and re-enabling restores them.
    std::fs::write(
        bundle.join("config.yaml"),
        "enabled: false\nreview_on: true\nreview_freq: weekly\n",
    )
    .unwrap();
    assert!(desired_from_bundles(root.path()).is_empty());
    assert_eq!(
        plan_reconcile(&[], "general", &[existing(&want)]),
        vec![ScheduleAction::Disable { id: "job-1".into() }]
    );
    std::fs::write(
        bundle.join("config.yaml"),
        "enabled: true\nreview_on: true\nreview_freq: weekly\n",
    )
    .unwrap();
    let restored_yaml = desired_from_bundles(root.path());
    assert_eq!(restored_yaml, vec![want.clone()]);
    assert_eq!(
        plan_reconcile(&restored_yaml, "general", &[disabled_job]),
        vec![ScheduleAction::Update {
            id: "job-1".into(),
            desired: want,
        }]
    );
}
