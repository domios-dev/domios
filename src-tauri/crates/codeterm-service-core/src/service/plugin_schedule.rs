//! Keeps one cron per plugin-declared schedule: cron state is a function of the declaration, the
//! plugin's settings and its `schedules` grant. The decision is pure; the daemon applies it
//! through the ordinary cron service so locking, validation and wake-ups stay in one place.

use std::path::Path;

use crate::cron::store::{CronCreateParams, CronJob, CronUpdateParams};
use codeterm_plugin::js_runtime::{
    grants, plugin_config, PermissionsConfig, PluginManifest, ScheduleDecl,
};
use parking_lot::Mutex;
use serde_json::Value;

use super::ServiceContext;

/// Crons whose name starts here belong to this reconciler and nobody else.
const NAME_PREFIX: &str = "plugin:";
const MAX_PROMPT_BYTES: u64 = 64 * 1024;
const MAX_SCHEMA_BYTES: u64 = 256 * 1024;

static RECONCILE: Mutex<()> = Mutex::new(());

pub fn cron_name(plugin_id: &str, schedule_id: &str) -> String {
    format!("{NAME_PREFIX}{plugin_id}:{schedule_id}")
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesiredCron {
    pub name: String,
    pub schedule: String,
    pub task: String,
    pub skill: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExistingCron {
    pub id: String,
    pub name: String,
    pub schedule: String,
    pub task: String,
    pub skill: Option<String>,
    pub enabled: bool,
    pub workspace_id: String,
    pub team_id: Option<String>,
}

impl From<&CronJob> for ExistingCron {
    fn from(job: &CronJob) -> Self {
        Self {
            id: job.id.clone(),
            name: job.name.clone(),
            schedule: job.schedule.clone(),
            task: job.task.clone(),
            skill: job.skill.clone(),
            enabled: job.enabled,
            workspace_id: job.workspace_id.clone(),
            team_id: job.team_id.clone(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScheduleAction {
    Create(DesiredCron),
    Update {
        id: String,
        desired: DesiredCron,
    },
    /// A schedule turned off keeps its job and run history; only `enabled` flips.
    Disable {
        id: String,
    },
    Delete {
        id: String,
    },
}

/// What one schedule asks for, or `None` when it must not exist (off, not permitted, unknown
/// frequency, no prompt). Missing settings fall back to the schema default, then to off.
pub fn desired_cron(
    plugin_id: &str,
    decl: &ScheduleDecl,
    permitted: bool,
    settings: &Value,
    schema: Option<&Value>,
    prompt: Option<&str>,
) -> Option<DesiredCron> {
    if !permitted {
        return None;
    }
    let lookup = |key: &str| {
        settings
            .get(key)
            .cloned()
            .or_else(|| schema.and_then(|schema| plugin_config::schema_default(schema, key)))
    };
    if lookup(&decl.enabled_setting).and_then(|value| value.as_bool()) != Some(true) {
        return None;
    }
    let frequency = lookup(&decl.frequency_setting)?;
    let cron = decl.frequencies.get(frequency.as_str()?)?;
    let task = prompt.map(str::trim).filter(|text| !text.is_empty())?;
    Some(DesiredCron {
        name: cron_name(plugin_id, &decl.id),
        schedule: cron.clone(),
        task: task.to_string(),
        skill: decl.skill.clone().filter(|skill| !skill.is_empty()),
    })
}

fn matches(existing: &ExistingCron, desired: &DesiredCron) -> bool {
    existing.enabled
        && existing.schedule == desired.schedule
        && existing.task == desired.task
        && existing.skill == desired.skill
}

/// Existing `plugin:` crons duplicated or in the wrong scope are deleted; one absent from
/// `desired` is disabled, never deleted, so its id and history survive; a drifted one is patched; a matching one yields no action, so a repeat reconcile writes nothing.
pub fn plan_reconcile(
    desired: &[DesiredCron],
    workspace_id: &str,
    existing: &[ExistingCron],
) -> Vec<ScheduleAction> {
    let mut actions = Vec::new();
    let mut kept: Vec<&str> = Vec::new();
    for job in existing
        .iter()
        .filter(|job| job.name.starts_with(NAME_PREFIX))
    {
        let want = desired.iter().find(|want| want.name == job.name);
        let in_scope = job.workspace_id == workspace_id && job.team_id.is_none();
        match want {
            Some(want) if in_scope && !kept.contains(&job.name.as_str()) => {
                kept.push(&job.name);
                if !matches(job, want) {
                    actions.push(ScheduleAction::Update {
                        id: job.id.clone(),
                        desired: want.clone(),
                    });
                }
            }
            None if in_scope && !kept.contains(&job.name.as_str()) => {
                kept.push(&job.name);
                if job.enabled {
                    actions.push(ScheduleAction::Disable { id: job.id.clone() });
                }
            }
            _ => actions.push(ScheduleAction::Delete { id: job.id.clone() }),
        }
    }
    for want in desired {
        if !kept.contains(&want.name.as_str()) {
            actions.push(ScheduleAction::Create(want.clone()));
        }
    }
    actions
}

/// Every installed bundle's declared schedules, resolved against its settings and grant.
#[cfg_attr(not(test), allow(dead_code))]
fn desired_from_bundles(plugins_dir: &Path) -> Vec<DesiredCron> {
    desired_from_bundles_with_config(plugins_dir, None)
}

fn desired_from_bundles_with_config(
    plugins_dir: &Path,
    config_plugins: Option<&std::collections::HashMap<String, Value>>,
) -> Vec<DesiredCron> {
    let Ok(entries) = std::fs::read_dir(plugins_dir) else {
        return Vec::new();
    };
    let mut desired = Vec::new();
    for entry in entries.flatten() {
        let bundle = entry.path();
        let Some(state) = read_bundle_state_with_config(&bundle, config_plugins) else {
            continue;
        };
        if !state.is_enabled() {
            continue;
        }
        let BundleState {
            manifest,
            permissions,
            ..
        } = &state;
        if manifest.schedules.is_empty() {
            continue;
        }
        for decl in &manifest.schedules {
            let prompt = read_prompt(&bundle, &decl.prompt_file);
            desired.extend(desired_cron(
                &manifest.id,
                decl,
                permissions.schedules,
                &state.settings,
                state.schema.as_ref(),
                prompt.as_deref(),
            ));
        }
    }
    desired
}

/// An installed bundle with its grants applied and its settings resolved against the schema.
pub struct BundleState {
    pub manifest: PluginManifest,
    pub permissions: PermissionsConfig,
    pub settings: Value,
    pub schema: Option<Value>,
}

impl BundleState {
    /// Saved setting, else the schema default.
    pub fn setting(&self, key: &str) -> Option<Value> {
        self.settings.get(key).cloned().or_else(|| {
            self.schema
                .as_ref()
                .and_then(|schema| plugin_config::schema_default(schema, key))
        })
    }

    /// Plugins are enabled unless `enabled: false` is set in their settings.
    pub fn is_enabled(&self) -> bool {
        self.settings.get("enabled").and_then(Value::as_bool) != Some(false)
    }
}

fn apply_disabled_override(
    settings: &mut Value,
    config_plugins: Option<&std::collections::HashMap<String, Value>>,
    plugin_id: &str,
) {
    let disabled = config_plugins.is_some_and(|plugins| {
        plugins
            .get(plugin_id)
            .and_then(|entry| entry.get("enabled"))
            .and_then(Value::as_bool)
            == Some(false)
    });
    if disabled {
        if let Some(map) = settings.as_object_mut() {
            map.insert("enabled".into(), Value::Bool(false));
        } else {
            *settings = serde_json::json!({ "enabled": false });
        }
    }
}

pub fn read_bundle_state(bundle: &Path) -> Option<BundleState> {
    read_bundle_state_with_config(bundle, None)
}

pub(crate) fn read_bundle_state_with_config(
    bundle: &Path,
    config_plugins: Option<&std::collections::HashMap<String, Value>>,
) -> Option<BundleState> {
    let text = std::fs::read_to_string(bundle.join("plugin.json")).ok()?;
    let manifest = PluginManifest::from_json_str(&text).ok()?;
    let mut permissions = manifest.permissions.clone();
    grants::apply_persisted_for_plugin(
        &mut permissions,
        bundle,
        codeterm_plugin::system_plugins::is_bundled_id(&manifest.id),
    );
    let mut settings: Value =
        serde_json::from_str(&plugin_config::resolve_settings_json(bundle, &manifest.id))
            .unwrap_or(Value::Null);
    apply_disabled_override(&mut settings, config_plugins, &manifest.id);
    let schema: Option<Value> = manifest
        .settings_schema
        .as_deref()
        .and_then(|rel| read_confined_bundle_file(bundle, rel, MAX_SCHEMA_BYTES))
        .and_then(|text| serde_json::from_str(&text).ok());
    Some(BundleState {
        manifest,
        permissions,
        settings,
        schema,
    })
}

fn read_confined_bundle_file(bundle: &Path, relative: &str, max_bytes: u64) -> Option<String> {
    let rel = Path::new(relative);
    if relative.is_empty()
        || !rel.is_relative()
        || rel
            .components()
            .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return None;
    }
    let mut cur = bundle.to_path_buf();
    for component in rel.components() {
        cur.push(component);
        if std::fs::symlink_metadata(&cur)
            .ok()?
            .file_type()
            .is_symlink()
        {
            return None;
        }
    }
    if !std::fs::symlink_metadata(&cur).ok()?.file_type().is_file() {
        return None;
    }
    let canon_bundle = std::fs::canonicalize(bundle).ok()?;
    let canon_target = std::fs::canonicalize(&cur).ok()?;
    if !canon_target.starts_with(&canon_bundle) {
        return None;
    }
    let meta = std::fs::metadata(&canon_target).ok()?;
    if !meta.is_file() || meta.len() > max_bytes {
        return None;
    }
    std::fs::read_to_string(&canon_target).ok()
}

fn read_prompt(bundle: &Path, relative: &str) -> Option<String> {
    read_confined_bundle_file(bundle, relative, MAX_PROMPT_BYTES)
}

impl ServiceContext {
    /// Brings plugin-declared crons in line with installed bundles. Safe to call from any trigger:
    /// it reads current state, so repeated or concurrent calls converge on the same result.
    pub fn reconcile_plugin_schedules(&self) {
        let (Some(cron), Some(wake)) = (
            self.try_ext::<crate::CronState>(),
            self.try_ext::<crate::CronWake>(),
        ) else {
            return;
        };
        let Some(workspace_id) = super::general_agent::general_workspace_id(&self.mux.read())
        else {
            return;
        };
        let config_plugins = self
            .try_ext::<crate::config::ConfigState>()
            .map(|cfg| cfg.lock().plugins.clone());
        let _serial = RECONCILE.lock();
        let desired = desired_from_bundles_with_config(
            &codeterm_paths::data_dir().join("plugins"),
            config_plugins.as_ref(),
        );
        let existing: Vec<ExistingCron> = {
            let store = cron.lock();
            if store.unavailable_reason().is_some() {
                return;
            }
            store.list().iter().map(ExistingCron::from).collect()
        };
        for action in plan_reconcile(&desired, &workspace_id, &existing) {
            let (verb, name, result) = match action {
                ScheduleAction::Create(want) => {
                    let name = want.name.clone();
                    let result = self
                        .cron_create(
                            &cron,
                            &wake,
                            CronCreateParams {
                                name: want.name,
                                workspace_id: workspace_id.clone(),
                                detach_from_team: true,
                                schedule: want.schedule,
                                task: want.task,
                                skill: want.skill,
                                description: Some(
                                    "Plugin schedule, managed from the plugin's settings.".into(),
                                ),
                                ..Default::default()
                            },
                        )
                        .map(|_| ());
                    ("create", name, result)
                }
                ScheduleAction::Update { id, desired } => {
                    let result = self
                        .cron_update(
                            &cron,
                            &wake,
                            &id,
                            CronUpdateParams {
                                schedule: Some(desired.schedule),
                                task: Some(desired.task),
                                skill: Some(desired.skill.unwrap_or_default()),
                                enabled: Some(true),
                                ..Default::default()
                            },
                        )
                        .map(|_| ());
                    ("update", desired.name, result)
                }
                ScheduleAction::Disable { id } => {
                    let name = existing
                        .iter()
                        .find(|job| job.id == id)
                        .map(|job| job.name.clone())
                        .unwrap_or_default();
                    let result = self
                        .cron_update(
                            &cron,
                            &wake,
                            &id,
                            CronUpdateParams {
                                enabled: Some(false),
                                ..Default::default()
                            },
                        )
                        .map(|_| ());
                    ("disable", name, result)
                }
                ScheduleAction::Delete { id } => {
                    let name = existing
                        .iter()
                        .find(|job| job.id == id)
                        .map(|job| job.name.clone())
                        .unwrap_or_default();
                    ("delete", name, self.cron_delete(&cron, &wake, &id))
                }
            };
            audit(verb, &name, &result);
        }
    }
}

const RUNS_SHOWN: usize = 20;

/// The job id of the caller's own schedule. A plugin can name only its own jobs: the cron name is
/// built from the caller's id and a separator-free schedule id, never taken from the request.
fn own_job_id<'a>(
    mut jobs: impl Iterator<Item = (&'a str, &'a str)>,
    plugin_id: &str,
    schedule: &str,
) -> Result<String, String> {
    if plugin_id.is_empty() || schedule.is_empty() || schedule.contains(':') {
        return Err("unknown schedule".into());
    }
    let name = cron_name(plugin_id, schedule);
    jobs.find(|(_, job_name)| *job_name == name)
        .map(|(id, _)| id.to_string())
        .ok_or_else(|| "schedule is not enabled".to_string())
}

impl ServiceContext {
    fn own_schedule_job_id(&self, plugin_id: &str, schedule: &str) -> Result<String, String> {
        let cron = self
            .try_ext::<crate::CronState>()
            .ok_or("cron unavailable")?;
        let store = cron.lock();
        own_job_id(
            store
                .list()
                .iter()
                .map(|job| (job.id.as_str(), job.name.as_str())),
            plugin_id,
            schedule,
        )
    }

    pub(super) fn own_schedule_runs_json(&self, plugin_id: &str, schedule: &str) -> String {
        let outcome = self
            .own_schedule_job_id(plugin_id, schedule)
            .and_then(|id| {
                let cron = self
                    .try_ext::<crate::CronState>()
                    .ok_or("cron unavailable")?;
                let mut runs = self.cron_history(&cron, &id)?;
                runs.sort_by_key(|run| std::cmp::Reverse(run.started_at));
                Ok(runs
                    .into_iter()
                    .take(RUNS_SHOWN)
                    .map(|run| {
                        serde_json::json!({
                            "run_id": run.run_id,
                            "started_at": run.started_at,
                            "finished_at": run.finished_at,
                            "status": run.status,
                            "summary": run.summary,
                        })
                    })
                    .collect::<Vec<_>>())
            });
        match outcome {
            Ok(runs) => serde_json::json!({ "runs": runs }),
            Err(error) => serde_json::json!({ "error": error }),
        }
        .to_string()
    }

    pub(super) fn own_schedule_trigger_json(&self, plugin_id: &str, schedule: &str) -> String {
        let outcome = self
            .own_schedule_job_id(plugin_id, schedule)
            .and_then(|id| {
                let cron = self
                    .try_ext::<crate::CronState>()
                    .ok_or("cron unavailable")?;
                self.cron_trigger(&cron, &id)
            });
        match outcome {
            Ok(run) => serde_json::json!({ "run_id": run.run_id, "started_at": run.started_at }),
            Err(error) => serde_json::json!({ "error": error }),
        }
        .to_string()
    }
}

fn audit(verb: &str, name: &str, result: &Result<(), String>) {
    let plugin = name
        .strip_prefix(NAME_PREFIX)
        .and_then(|rest| rest.split(':').next())
        .unwrap_or_default();
    if let Err(error) = result {
        log::warn!("[plugin-schedule] {verb} {name}: {error}");
    }
    let event = serde_json::json!({
        "ts": chrono::Utc::now().to_rfc3339(),
        "kind": format!("schedule-{verb}"),
        "actor": "daemon",
        "ok": result.is_ok(),
        "plugin": plugin,
        "cron": name,
    });
    if let Err(error) = codeterm_plugin::audit::append_event(&codeterm_paths::data_dir(), &event) {
        log::warn!("[plugin-schedule] audit failed for {name}: {error}");
    }
}

#[cfg(test)]
mod tests;
