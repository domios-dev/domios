use std::collections::BTreeSet;
use std::path::{Component, Path};

use serde_json::{json, Value};

use codeterm_plugin::provider::WorkerLaneSetting;

const SETTINGS_FILES: [&str; 2] = [".vscode/settings.json", "rust-analyzer.toml"];
const LEGACY_GITIGNORE_HEADER: &str =
    "# Worker lane language-server settings stay out of integration.";
const EXCLUDE_START_MARKER: &str = "# domios-worker-lane-settings-start";
const EXCLUDE_END_MARKER: &str = "# domios-worker-lane-settings-end";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LegacyGitignoreRepair {
    Clean,
    Repaired { migrated_excludes: Vec<String> },
    SkippedModified { reason: String },
}

pub(super) fn configure(cwd: &str, provider_settings: &[WorkerLaneSetting]) -> Result<(), String> {
    let vscode = json!({
        "rust-analyzer.checkOnSave": false,
        "rust-analyzer.cargo.buildScripts.enable": false,
        "rust-analyzer.cargo.buildScripts.rebuildOnSave": false,
        "rust-analyzer.procMacro.enable": false
    });
    // Project TOML cannot disable the global procMacro option, which also requests builds.
    let analyzer = json!({
        "checkOnSave": false,
        "cargo": {
            "buildScripts": {
                "enable": false,
                "rebuildOnSave": false,
                "overrideCommand": ["git", "--version"]
            }
        }
    });
    let mut written: Vec<String> = Vec::new();
    for (relative, patch) in [(SETTINGS_FILES[0], &vscode), (SETTINGS_FILES[1], &analyzer)]
        .into_iter()
        .chain(
            provider_settings
                .iter()
                .map(|setting| (setting.path.as_str(), &setting.patch)),
        )
    {
        refuse_escaping_path(relative)?;
        // A project's tracked files (including .gitignore and tracked provider settings)
        // must never be modified or hidden with skip-worktree.
        if is_tracked(cwd, relative)? {
            continue;
        }
        write_settings(cwd, relative, patch)?;
        if !written.iter().any(|item| item == relative) {
            written.push(relative.to_string());
        }
    }
    if !written.is_empty() {
        ensure_common_excludes(cwd, &written)?;
    }
    Ok(())
}

/// Repairs a legacy lane whose tracked `.gitignore` was appended by older Domios versions and
/// hidden with `--skip-worktree`. Touches `.gitignore` ONLY when the working-tree diff is
/// strictly our legacy marker block; leaves any other edit untouched and reports why.
pub fn repair_legacy_gitignore(
    cwd: &str,
    provider_settings: &[WorkerLaneSetting],
) -> Result<LegacyGitignoreRepair, String> {
    let ls = super::git_value(cwd, ["ls-files", "-v", "--", ".gitignore"])?;
    if !ls.starts_with("S ") {
        return Ok(LegacyGitignoreRepair::Clean);
    }
    refuse_symlink_path(cwd, ".gitignore")?;
    let show = super::git_output(cwd, ["show", ":.gitignore"])?;
    if !show.status.success() {
        let reason = format!(
            "cannot read tracked .gitignore from index: {}",
            codeterm_util::process_util::git_diagnostics(&show.stderr)
        );
        log::warn!("[worker-lane] leaving skip-worktree .gitignore untouched in {cwd}: {reason}");
        return Ok(LegacyGitignoreRepair::SkippedModified { reason });
    }
    let index_content = String::from_utf8_lossy(&show.stdout);
    let ignore_path = Path::new(cwd).join(".gitignore");
    let worktree_content = read_optional(&ignore_path)?;
    let Some(legacy_paths) =
        extract_exact_legacy_block(&index_content, &worktree_content, provider_settings)
    else {
        let reason =
            "tracked .gitignore has changes outside Domios legacy lane-settings lines".to_string();
        log::warn!("[worker-lane] leaving skip-worktree .gitignore untouched in {cwd}: {reason}");
        return Ok(LegacyGitignoreRepair::SkippedModified { reason });
    };

    let mut migrated = Vec::new();
    for relative in legacy_paths {
        if !is_tracked(cwd, &relative)? {
            migrated.push(relative);
        }
    }
    if !migrated.is_empty() {
        ensure_common_excludes(cwd, &migrated)?;
    }
    super::run_git(
        cwd,
        ["update-index", "--no-skip-worktree", "--", ".gitignore"],
    )?;
    super::run_git(cwd, ["checkout", "--", ".gitignore"])?;
    log::info!(
        "[worker-lane] repaired legacy skip-worktree .gitignore in {cwd} (migrated {} exclude(s))",
        migrated.len()
    );
    Ok(LegacyGitignoreRepair::Repaired {
        migrated_excludes: migrated,
    })
}

fn extract_exact_legacy_block(
    index_content: &str,
    worktree_content: &str,
    provider_settings: &[WorkerLaneSetting],
) -> Option<Vec<String>> {
    let index_norm = normalize_newlines(index_content);
    let worktree_norm = normalize_newlines(worktree_content);
    let suffix = worktree_norm.strip_prefix(&index_norm)?;
    let body = suffix
        .strip_prefix('\n')
        .unwrap_or(suffix)
        .strip_prefix(LEGACY_GITIGNORE_HEADER)?
        .strip_prefix('\n')?;
    let mut lines = body.lines();
    if lines.next()? != "/.gitignore" {
        return None;
    }
    let mut paths = Vec::new();
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let relative = line.strip_prefix('/')?;
        if !is_known_generated_settings_path(relative, provider_settings) {
            return None;
        }
        paths.push(relative.to_string());
    }
    Some(paths)
}

fn is_known_generated_settings_path(
    relative: &str,
    provider_settings: &[WorkerLaneSetting],
) -> bool {
    SETTINGS_FILES.contains(&relative)
        || provider_settings
            .iter()
            .any(|setting| setting.path == relative)
}

fn normalize_newlines(input: &str) -> String {
    input.replace("\r\n", "\n")
}

fn is_tracked(cwd: &str, relative: &str) -> Result<bool, String> {
    Ok(!super::git_value(cwd, ["ls-files", "--", relative])?.is_empty())
}

fn ensure_common_excludes(cwd: &str, relatives: &[String]) -> Result<(), String> {
    let (_, common_dir) =
        super::git_checkout_paths(Path::new(cwd)).map_err(|error| error.to_string())?;
    let info_dir = common_dir.join("info");
    refuse_symlink_absolute(&info_dir)?;
    std::fs::create_dir_all(&info_dir)
        .map_err(|error| format!("{}: {error}", info_dir.display()))?;
    let lock_path = info_dir.join(".exclude.domios.lock");
    refuse_symlink_absolute(&lock_path)?;
    let lock_file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&lock_path)
        .map_err(|error| format!("{}: {error}", lock_path.display()))?;
    lock_file
        .lock()
        .map_err(|error| format!("lock {}: {error}", lock_path.display()))?;

    let exclude_path = info_dir.join("exclude");
    refuse_symlink_absolute(&exclude_path)?;
    // Read, merge, and replace strictly under the exclusive lock so concurrent lane setups
    // never overwrite each other's exclude entries.
    let existing = read_optional(&exclude_path)?;
    let updated = merge_marked_excludes(&existing, relatives);
    if updated == existing {
        return Ok(());
    }
    let tmp_name = format!("exclude.domios-{}.tmp", uuid::Uuid::new_v4().simple());
    let tmp_path = info_dir.join(tmp_name);
    std::fs::write(&tmp_path, updated.as_bytes())
        .map_err(|error| format!("{}: {error}", tmp_path.display()))?;
    if let Err(error) = std::fs::rename(&tmp_path, &exclude_path) {
        let _ = std::fs::remove_file(&tmp_path);
        std::fs::write(&exclude_path, updated.as_bytes()).map_err(|write_err| {
            format!("{}: {error}; fallback: {write_err}", exclude_path.display())
        })?;
    }
    drop(lock_file);
    Ok(())
}

fn merge_marked_excludes(existing: &str, relatives: &[String]) -> String {
    let mut entries: BTreeSet<String> = BTreeSet::new();
    let mut outside_lines: Vec<&str> = Vec::new();
    let mut inside = false;
    let mut had_block = false;
    for line in existing.lines() {
        if line == EXCLUDE_START_MARKER {
            inside = true;
            had_block = true;
            continue;
        }
        if inside {
            if line == EXCLUDE_END_MARKER {
                inside = false;
            } else if !line.trim().is_empty() {
                entries.insert(line.trim().to_string());
            }
            continue;
        }
        outside_lines.push(line);
    }
    for relative in relatives {
        entries.insert(format!("/{relative}"));
    }
    let mut out = outside_lines.join("\n");
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    if !out.is_empty() && !had_block && !out.ends_with("\n\n") {
        out.push('\n');
    }
    out.push_str(EXCLUDE_START_MARKER);
    out.push('\n');
    for entry in entries {
        out.push_str(&entry);
        out.push('\n');
    }
    out.push_str(EXCLUDE_END_MARKER);
    out.push('\n');
    out
}

fn refuse_escaping_path(relative: &str) -> Result<(), String> {
    let path = Path::new(relative);
    if relative.is_empty()
        || !path
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
    {
        return Err(format!(
            "worker lane settings path must stay inside the lane: {relative}"
        ));
    }
    Ok(())
}

fn refuse_symlink_absolute(path: &Path) -> Result<(), String> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => Err(format!(
            "worker lane settings refuse symlink: {}",
            path.display()
        )),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

fn refuse_symlink_path(cwd: &str, relative: &str) -> Result<(), String> {
    let mut path = Path::new(cwd).to_path_buf();
    for component in Path::new(relative).components() {
        path.push(component);
        refuse_symlink_absolute(&path)?;
    }
    Ok(())
}

fn read_optional(path: &Path) -> Result<String, String> {
    match std::fs::read_to_string(path) {
        Ok(content) => Ok(content),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(format!("{}: {error}", path.display())),
    }
}

fn write_settings(cwd: &str, relative: &str, patch: &Value) -> Result<(), String> {
    refuse_symlink_path(cwd, relative)?;
    let path = Path::new(cwd).join(relative);
    let content = read_optional(&path)?;
    let is_toml = relative.ends_with(".toml");
    let mut settings = if content.trim().is_empty() {
        json!({})
    } else if is_toml {
        let parsed: toml::Value =
            toml::from_str(&content).map_err(|error| format!("{}: {error}", path.display()))?;
        serde_json::to_value(parsed).map_err(|error| error.to_string())?
    } else {
        serde_json::from_str(&content).map_err(|error| format!("{}: {error}", path.display()))?
    };
    merge_settings(&mut settings, patch)?;
    let content = if is_toml {
        toml::to_string_pretty(&settings).map_err(|error| error.to_string())?
    } else {
        serde_json::to_string_pretty(&settings).map_err(|error| error.to_string())?
    };
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    std::fs::write(&path, content).map_err(|error| format!("{}: {error}", path.display()))
}

fn merge_settings(settings: &mut Value, patch: &Value) -> Result<(), String> {
    let target = settings
        .as_object_mut()
        .ok_or_else(|| "worker lane settings must be an object".to_string())?;
    let patch = patch
        .as_object()
        .ok_or_else(|| "worker lane settings patch must be an object".to_string())?;
    for (key, value) in patch {
        if value.is_object() {
            let target = target.entry(key.clone()).or_insert_with(|| json!({}));
            merge_settings(target, value)?;
        } else {
            target.insert(key.clone(), value.clone());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
