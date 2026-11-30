use std::path::{Path, PathBuf};

use codeterm_team_package::{MemoryKind, PackageMemory};

use super::domios_apps::{
    is_safe_portable_env_key, is_sensitive_env_key, is_valid_atp_secret_name,
};
use super::{
    automation_port, deferred, mem_kind, AppSetupSpec, AutomationItem, CollectedTeamApp, Landed,
    PayloadPort, SkillFolder, TeamBundledAppSpec, TeamMemory,
};
use crate::mem::backend::WriteContext;
use crate::mem::{MemScope, NewMemItem};
use crate::service::plan::plan_skills::{create_plan_skill, list_plan_skills, NewPlanSkill};
use crate::service::plan::PlanError;
use crate::service::team_exchange::scrub::detect_app_secret;
use crate::service::workspace_apps::{self, AppBackendSpec, AppScope, WorkspaceAppSource};
use crate::service::ServiceContext;

const ACTOR: &str = "system:team-templates";
const TEAM_MEMORY_TAG: &str = "team-memory";
const MAX_TREE_FILES: usize = 256;
const MAX_TREE_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MEMORY_KINDS: [(MemoryKind, &str); 3] = [
    (MemoryKind::Fact, "fact"),
    (MemoryKind::Rule, "rule"),
    (MemoryKind::Learning, "learning"),
];
/// Chats and session history belong to the people who had them; bake leaves them behind.
const HISTORY_KINDS: [&str; 3] = ["conversation", "daily", "summary"];

const STRIPPED_APP_DIRS: &[&str] = &[
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    "target",
    ".git",
    ".next",
    ".nuxt",
    ".turbo",
    ".parcel-cache",
    ".cache",
    "dist-cache",
];

const STRIPPED_APP_FILES: &[&str] = &[".ds_store", "thumbs.db", ".env"];

const STRIPPED_APP_EXTENSIONS: &[&str] = &[
    ".pyc",
    ".pyo",
    ".db",
    ".db-wal",
    ".db-shm",
    ".db-journal",
    ".sqlite",
    ".sqlite3",
    ".sqlite-wal",
    ".sqlite-shm",
    ".sqlite3-wal",
    ".sqlite3-shm",
    ".sqlite-journal",
    ".log",
    ".pem",
    ".key",
    ".p12",
    ".pfx",
];

fn is_stripped_app_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    STRIPPED_APP_FILES.contains(&lower.as_str())
        || lower.starts_with(".env.")
        || STRIPPED_APP_EXTENSIONS
            .iter()
            .any(|ext| lower.ends_with(ext))
}

pub(super) struct AppTreeScan {
    pub files: Vec<(String, Vec<u8>)>,
    pub stripped_node_modules: bool,
    pub stripped_venv: bool,
}

/// Reads an app directory for portable packaging, stripping dependency/build/VCS artifacts,
/// runtime state/secret files, and host-local `domios-app.json`.
pub(super) fn read_app_tree(root: &Path) -> Result<AppTreeScan, String> {
    let mut out = Vec::new();
    let mut stripped_node_modules = false;
    let mut stripped_venv = false;
    if !root.is_dir() {
        return Ok(AppTreeScan {
            files: out,
            stripped_node_modules: false,
            stripped_venv: false,
        });
    }
    codeterm_util::safe_tree::refuse_linked_ancestors(root)?;
    let mut pending = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = pending.pop() {
        for entry in std::fs::read_dir(&dir).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            let metadata = std::fs::symlink_metadata(entry.path()).map_err(|e| e.to_string())?;
            if codeterm_util::safe_tree::is_link(&metadata) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            if metadata.is_dir() {
                if name == "node_modules" {
                    stripped_node_modules = true;
                    continue;
                }
                if name == ".venv" || name == "venv" {
                    stripped_venv = true;
                    continue;
                }
                if STRIPPED_APP_DIRS.contains(&name.as_str()) {
                    continue;
                }
                let relative = if prefix.is_empty() {
                    name
                } else {
                    format!("{prefix}/{name}")
                };
                pending.push((entry.path(), relative));
            } else if metadata.is_file() {
                if (prefix.is_empty() && name == workspace_apps::store::MANIFEST_FILE)
                    || is_stripped_app_file(&name)
                {
                    continue;
                }
                let relative = if prefix.is_empty() {
                    name
                } else {
                    format!("{prefix}/{name}")
                };
                if metadata.len() > MAX_TREE_FILE_BYTES {
                    return Err(format!("`{relative}` exceeds {MAX_TREE_FILE_BYTES} bytes"));
                }
                if out.len() >= MAX_TREE_FILES {
                    return Err(format!("more than {MAX_TREE_FILES} files under one folder"));
                }
                out.push((
                    relative,
                    std::fs::read(entry.path()).map_err(|error| error.to_string())?,
                ));
            }
        }
    }
    out.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(AppTreeScan {
        files: out,
        stripped_node_modules,
        stripped_venv,
    })
}

fn inferred_node_setup(scan: &AppTreeScan) -> Option<AppSetupSpec> {
    if !scan.stripped_node_modules {
        return None;
    }
    let pkg_json = scan
        .files
        .iter()
        .find(|(path, _)| path == "package.json")
        .map(|(_, bytes)| bytes.as_slice())?;
    let parsed: serde_json::Value = serde_json::from_slice(pkg_json).ok()?;
    let has_deps = parsed
        .get("dependencies")
        .and_then(|deps| deps.as_object())
        .is_some_and(|map| !map.is_empty());
    if !has_deps {
        return None;
    }
    let has_lockfile = scan
        .files
        .iter()
        .any(|(path, _)| path == "package-lock.json");
    let subcmd = if has_lockfile { "ci" } else { "install" };
    Some(AppSetupSpec {
        command: "npm".to_string(),
        args: vec![
            subcmd.to_string(),
            "--omit=dev".to_string(),
            "--ignore-scripts".to_string(),
        ],
    })
}

fn inferred_python_setup(scan: &AppTreeScan) -> Option<AppSetupSpec> {
    if !scan.stripped_venv {
        return None;
    }
    let has_requirements = scan
        .files
        .iter()
        .any(|(path, _)| path == "requirements.txt");
    if !has_requirements {
        return None;
    }
    Some(AppSetupSpec {
        command: "python3".to_string(),
        args: vec![
            "-c".to_string(),
            "import os, subprocess, sys; subprocess.check_call([sys.executable, '-m', 'venv', '.venv']); py = os.path.join('.venv', 'Scripts' if os.name == 'nt' else 'bin', 'python.exe' if os.name == 'nt' else 'python'); subprocess.check_call([py, '-m', 'pip', 'install', '-r', 'requirements.txt'])".to_string(),
        ],
    })
}

fn is_python_backend(backend: &AppBackendSpec) -> bool {
    let lower = backend.command.to_ascii_lowercase();
    let base = lower.rsplit(['/', '\\']).next().unwrap_or(lower.as_str());
    matches!(
        base,
        "python" | "python3" | "python.exe" | "python3.exe" | "uvicorn" | "gunicorn" | "flask"
    ) || lower.contains(".venv")
        || lower.contains("/venv/")
        || lower.contains("\\venv\\")
}

fn inferred_app_setup(
    backend: Option<&AppBackendSpec>,
    scan: &AppTreeScan,
) -> Option<AppSetupSpec> {
    let backend = backend?;
    if is_python_backend(backend) {
        inferred_python_setup(scan).or_else(|| inferred_node_setup(scan))
    } else {
        inferred_node_setup(scan).or_else(|| inferred_python_setup(scan))
    }
}

fn sanitize_backend_env(
    env: &std::collections::BTreeMap<String, String>,
) -> (std::collections::BTreeMap<String, String>, Vec<String>) {
    let mut kept = std::collections::BTreeMap::new();
    let mut secret_asks = Vec::new();
    for (key, value) in env {
        let value_is_secret = detect_app_secret(value).is_some();
        if is_safe_portable_env_key(key) && !value_is_secret {
            kept.insert(key.clone(), value.clone());
        } else if (is_sensitive_env_key(key) || value_is_secret) && is_valid_atp_secret_name(key) {
            secret_asks.push(key.clone());
        }
    }
    (kept, secret_asks)
}

pub(super) struct ServicePort<'a> {
    pub svc: &'a ServiceContext,
}

fn source(team_id: &str) -> String {
    format!("team:{team_id}")
}

/// Mem titles are unique per kind, so a Team's copy carries its id.
fn title(team_id: &str, title: &str) -> String {
    format!("{title} ({team_id})")
}

/// Joins a package-relative path under `root`, refusing anything that could escape it.
pub(super) fn under(root: &Path, relative: &str) -> Result<PathBuf, String> {
    let parts: Vec<&str> = relative.split('/').collect();
    if relative.is_empty()
        || relative.starts_with('/')
        || relative.contains('\\')
        || relative.contains(':')
        || parts
            .iter()
            .any(|part| part.is_empty() || *part == "." || *part == "..")
    {
        return Err(format!("`{relative}` is not a safe relative path"));
    }
    Ok(parts
        .iter()
        .fold(root.to_path_buf(), |path, part| path.join(part)))
}

pub(super) fn write_under(root: &Path, relative: &str, bytes: &[u8]) -> Result<(), String> {
    let target = under(root, relative)?;
    if let Some(parent) = target.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        codeterm_util::safe_tree::refuse_linked_ancestors(parent)?;
    }
    codeterm_util::atomic_write::write_atomic(&target, bytes).map_err(|error| error.to_string())
}

#[cfg(test)]
pub(super) fn write_under_for_test(root: &Path, relative: &str) -> Result<(), String> {
    write_under(root, relative, b"x")
}

/// Every regular file under `root` by `/`-relative path, sorted; links are skipped, never followed.
pub(super) fn read_tree(root: &Path) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut out = Vec::new();
    if !root.is_dir() {
        return Ok(out);
    }
    codeterm_util::safe_tree::refuse_linked_ancestors(root)?;
    let mut pending = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, prefix)) = pending.pop() {
        for entry in std::fs::read_dir(&dir).map_err(|error| error.to_string())? {
            let entry = entry.map_err(|error| error.to_string())?;
            let metadata = std::fs::symlink_metadata(entry.path()).map_err(|e| e.to_string())?;
            if codeterm_util::safe_tree::is_link(&metadata) {
                continue;
            }
            let name = entry.file_name().to_string_lossy().into_owned();
            let relative = if prefix.is_empty() {
                name
            } else {
                format!("{prefix}/{name}")
            };
            if metadata.is_dir() {
                pending.push((entry.path(), relative));
            } else if metadata.is_file() {
                if metadata.len() > MAX_TREE_FILE_BYTES {
                    return Err(format!("`{relative}` exceeds {MAX_TREE_FILE_BYTES} bytes"));
                }
                if out.len() >= MAX_TREE_FILES {
                    return Err(format!("more than {MAX_TREE_FILES} files under one folder"));
                }
                out.push((
                    relative,
                    std::fs::read(entry.path()).map_err(|error| error.to_string())?,
                ));
            }
        }
    }
    out.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(out)
}

impl ServicePort<'_> {
    fn plan_id(&self, team_id: &str) -> Option<String> {
        self.svc.plan_store.plan_id_for_team(team_id)
    }
}

/// Registers a skill folder as a plan skill; one already registered under the name stays.
pub(super) fn install_plan_skill(
    svc: &ServiceContext,
    plan_id: &str,
    skill: &SkillFolder,
) -> Result<(), String> {
    let created = match create_plan_skill(
        &svc.plan_store,
        plan_id,
        NewPlanSkill {
            slug: skill.name.clone(),
            title: None,
            area: None,
            check: None,
            rationale: Some("registered from a Team template".to_string()),
        },
    ) {
        Ok(created) => created,
        Err(PlanError::PlanSkillAlreadyExists { .. }) => return Ok(()),
        Err(error) => return Err(error.to_string()),
    };
    let dir = Path::new(&created.skill_md)
        .parent()
        .ok_or("the plan skill has no folder")?
        .to_path_buf();
    for (path, bytes) in &skill.files {
        write_under(&dir, path, bytes)?;
    }
    Ok(())
}

fn knowledge_dir_in(data_dir: &Path, team_id: &str) -> PathBuf {
    data_dir.join("teams").join(team_id).join("knowledge")
}

impl PayloadPort for ServicePort<'_> {
    fn write_file(&self, team_id: &str, path: &str, bytes: &[u8]) -> Result<(), String> {
        write_under(
            &knowledge_dir_in(&self.svc.agent_pad_data_dir, team_id),
            path,
            bytes,
        )
    }

    fn files(&self, team_id: &str) -> Result<Vec<(String, Vec<u8>)>, String> {
        read_tree(&knowledge_dir_in(&self.svc.agent_pad_data_dir, team_id))
    }

    fn seed_memory(&self, team_id: &str, memory: &PackageMemory) -> Result<(), String> {
        let scope = self
            .svc
            .mux
            .read()
            .team_workspace(team_id)
            .map(MemScope::Workspace)
            .unwrap_or(MemScope::Global);
        let mut tags = memory.tags.clone();
        tags.push(TEAM_MEMORY_TAG.to_string());
        let item = NewMemItem {
            kind: mem_kind(memory.kind),
            scope,
            title: title(team_id, &memory.title),
            summary: None,
            area: None,
            tags,
            body: memory.body.clone(),
            source: Some(source(team_id)),
            importance: 0.5,
            source_path: None,
            pinned: false,
        };
        self.svc
            .mem
            .save_with_context(item, false, WriteContext::system(ACTOR))
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    fn memory(&self, team_id: &str) -> Result<TeamMemory, String> {
        let source = source(team_id);
        let suffix = format!(" ({team_id})");
        let mut memory = TeamMemory::default();
        for (kind, name) in MEMORY_KINDS {
            for item in self.svc.mem.list_by_source_prefix(name, &source)? {
                if item.source.as_deref() != Some(source.as_str()) {
                    continue;
                }
                memory.items.push(PackageMemory {
                    title: item
                        .title
                        .strip_suffix(suffix.as_str())
                        .unwrap_or(&item.title)
                        .to_string(),
                    kind,
                    body: item.body,
                    tags: item
                        .tags
                        .into_iter()
                        .filter(|tag| tag != TEAM_MEMORY_TAG)
                        .collect(),
                });
            }
        }
        for name in HISTORY_KINDS {
            memory.history_excluded += self
                .svc
                .mem
                .list_by_source_prefix(name, &source)?
                .iter()
                .filter(|item| item.source.as_deref() == Some(source.as_str()))
                .count() as u32;
        }
        Ok(memory)
    }

    /// A Team without a plan yet holds the skill until its plan binds.
    fn register_skill(&self, team_id: &str, skill: &SkillFolder) -> Result<Landed, String> {
        match self.plan_id(team_id) {
            Some(plan_id) => install_plan_skill(self.svc, &plan_id, skill).map(|()| Landed::Now),
            None => deferred::hold_skill(team_id, skill).map(|()| Landed::Deferred),
        }
    }

    fn skills(&self, team_id: &str) -> Result<Vec<SkillFolder>, String> {
        let mut skills = deferred::held_skills(team_id)?;
        let Some(plan_id) = self.plan_id(team_id) else {
            return Ok(skills);
        };
        for summary in
            list_plan_skills(&self.svc.plan_store, &plan_id).map_err(|error| error.to_string())?
        {
            if summary.verdict != "keep" {
                continue;
            }
            skills.push(SkillFolder {
                files: read_tree(Path::new(&summary.skill_dir))?,
                name: summary.slug,
                description: summary.purpose,
            });
        }
        Ok(skills)
    }

    /// A Blueprint imports under a live Orchestrator; before that it waits for its readiness.
    fn apply_automation(&self, team_id: &str, item: &AutomationItem) -> Result<Landed, String> {
        let port = automation_port().ok_or("Blueprint automation is not available in this host")?;
        port.check(item)?;
        if deferred::live_orchestrator(self.svc, team_id).is_some() {
            return port.apply(team_id, item).map(|()| Landed::Now);
        }
        deferred::wait_for_orchestrator(self.svc, team_id, item.clone());
        Ok(Landed::Deferred)
    }

    fn automation(&self, team_id: &str) -> Result<Vec<AutomationItem>, String> {
        match automation_port() {
            Some(port) => port.list(team_id),
            None => Ok(Vec::new()),
        }
    }

    fn apps(&self, team_id: &str) -> Result<Vec<CollectedTeamApp>, String> {
        let mut collected = Vec::new();
        for app in workspace_apps::store::list_all_saved_apps(&self.svc.agent_pad_data_dir) {
            if app.bundled_by_plugin.is_some() {
                continue;
            }
            let belongs_to_team = matches!(&app.scope, AppScope::Team { team_id: id } if id == team_id)
                || app.bundled_by_team.as_deref() == Some(team_id)
                || app
                    .installed_scopes
                    .iter()
                    .any(|scope| matches!(scope, AppScope::Team { team_id: id } if id == team_id));
            if !belongs_to_team {
                continue;
            }
            let WorkspaceAppSource::Dir { path, entry } = &app.source else {
                continue;
            };
            let canonical_root = Path::new(path)
                .canonicalize()
                .map_err(|error| format!("app `{}` directory unreadable: {error}", app.slug))?;
            let scan = read_app_tree(&canonical_root)?;
            if scan.files.is_empty() {
                continue;
            }
            let setup = inferred_app_setup(app.backend.as_ref(), &scan);
            let mut secret_env_asks = Vec::new();
            let backend = app.backend.clone().map(|mut spec| {
                if let Some(raw_cwd) = spec.cwd.as_deref() {
                    let cwd_path = Path::new(raw_cwd);
                    if cwd_path.is_absolute() {
                        if let Ok(canon_cwd) = cwd_path.canonicalize() {
                            if canon_cwd == canonical_root {
                                spec.cwd = Some(".".to_string());
                            } else if let Ok(rel) = canon_cwd.strip_prefix(&canonical_root) {
                                spec.cwd = Some(rel.to_string_lossy().replace('\\', "/"));
                            }
                        }
                    }
                }
                let (safe_env, stripped_asks) = sanitize_backend_env(&spec.env);
                spec.env = safe_env;
                secret_env_asks = stripped_asks;
                spec
            });
            collected.push(CollectedTeamApp {
                spec: TeamBundledAppSpec {
                    slug: app.slug.clone(),
                    title: app.title,
                    description: app.description,
                    icon: app.icon,
                    dir: format!("apps/{}", app.slug),
                    entry: entry.clone(),
                    auto_open: false,
                    open_handles: app.open_handles,
                    backend,
                    setup,
                },
                files: scan.files,
                secret_env_asks,
            });
        }
        collected.sort_by(|left, right| left.spec.slug.cmp(&right.spec.slug));
        Ok(collected)
    }

    fn install_bundled_app(
        &self,
        team_id: &str,
        spec: &TeamBundledAppSpec,
        files: &[(String, Vec<u8>)],
    ) -> Result<(), String> {
        self.svc
            .workspace_apps()
            .register_team_bundled_app(self.svc, team_id, spec, files)
            .map(|_| ())
            .map_err(|error| error.to_string())
    }
}
