//! Bounded audience-filtered launch-prompt pointers for Core Preinstalled Apps.
//! Mirrors `codeterm_plugin::agent_prompt_lines` while keeping workers clutter-free
//! unless a core app explicitly declares `audience: all`.

use super::builtin_apps::LIVE_TRANSCRIPT_SLUG;
use super::types::{AppCliSpec, CoreAppAudience};

pub const CORE_APPS_HEADING: &str = "Core apps:";
pub const MAX_CORE_APP_PROMPT_LINE_CHARS: usize = 200;
pub const MAX_CORE_APP_PROMPT_ENTRIES: usize = 16;

const MIN_TRIMMED_DESC_CHARS: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PromptAudience {
    /// General, Orchestrator, Planner, Cartographer, Curator, custom managers, and roleless agents.
    Managers,
    /// Workers (`AgentRole::Worker`).
    Workers,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CoreAppPromptEntry {
    pub slug: String,
    pub title: String,
    pub description: String,
    pub audience: CoreAppAudience,
    pub cli: Option<AppCliSpec>,
}

static MANAGERS_CORE_APPS_SECTION: parking_lot::RwLock<Option<String>> =
    parking_lot::const_rwlock(None);
static WORKERS_CORE_APPS_SECTION: parking_lot::RwLock<Option<String>> =
    parking_lot::const_rwlock(None);

pub fn refresh() {
    let entries = super::core_apps::prompt_entries();
    *MANAGERS_CORE_APPS_SECTION.write() =
        compose_core_apps_section(&entries, PromptAudience::Managers);
    *WORKERS_CORE_APPS_SECTION.write() =
        compose_core_apps_section(&entries, PromptAudience::Workers);
}

pub fn section_for_audience(audience: PromptAudience) -> Option<String> {
    match audience {
        PromptAudience::Managers => MANAGERS_CORE_APPS_SECTION.read().clone(),
        PromptAudience::Workers => WORKERS_CORE_APPS_SECTION.read().clone(),
    }
}

fn audience_matches(app_audience: CoreAppAudience, filter: PromptAudience) -> bool {
    match filter {
        PromptAudience::Managers => matches!(
            app_audience,
            CoreAppAudience::Managers | CoreAppAudience::All
        ),
        PromptAudience::Workers => matches!(app_audience, CoreAppAudience::All),
    }
}

fn clean_single_line(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
        return None;
    }
    Some(trimmed.to_string())
}

fn truncate_with_ellipsis(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    if max_chars <= 1 {
        return "\u{2026}".to_string();
    }
    let mut out: String = text.chars().take(max_chars - 1).collect();
    while out.ends_with(char::is_whitespace) {
        out.pop();
    }
    out.push('\u{2026}');
    out
}

fn try_assemble_line(prefix: &str, desc: &str, suffix: &str) -> Option<String> {
    let prefix_len = prefix.chars().count();
    let suffix_len = suffix.chars().count();
    let budget = MAX_CORE_APP_PROMPT_LINE_CHARS.checked_sub(prefix_len + suffix_len)?;
    if desc.chars().count() <= budget {
        return Some(format!("{prefix}{desc}{suffix}"));
    }
    if budget >= MIN_TRIMMED_DESC_CHARS {
        let shortened = truncate_with_ellipsis(desc, budget);
        return Some(format!("{prefix}{shortened}{suffix}"));
    }
    None
}

pub fn format_core_app_prompt_line(entry: &CoreAppPromptEntry) -> Option<String> {
    let slug = clean_single_line(&entry.slug)?;
    if slug == LIVE_TRANSCRIPT_SLUG {
        return None;
    }
    let title = clean_single_line(&entry.title)?;
    let desc = clean_single_line(&entry.description)?;

    let prefix = format!("{slug} ({title}): ");
    let launch_suffix =
        format!(" \u{2014} launch: `domios app launch {slug} --scope <tab|team|general>`");

    let has_cli_entry = entry
        .cli
        .as_ref()
        .and_then(|spec| spec.entry.as_deref())
        .is_some_and(|e| !e.trim().is_empty());
    let cli_cmd = if has_cli_entry {
        Some(format!("domios app run {slug}"))
    } else {
        entry
            .cli
            .as_ref()
            .and_then(|spec| clean_single_line(&spec.command))
    };
    let cli_help = if has_cli_entry {
        Some(format!("domios app run {slug} --help"))
    } else {
        entry
            .cli
            .as_ref()
            .and_then(|spec| spec.help.as_deref())
            .and_then(clean_single_line)
    };

    let mut suffixes = Vec::with_capacity(3);
    if let Some(cmd) = cli_cmd.as_deref() {
        if let Some(help) = cli_help.as_deref() {
            suffixes.push(format!("{launch_suffix}; CLI: `{cmd}`; help: `{help}`"));
        }
        suffixes.push(format!("{launch_suffix}; CLI: `{cmd}`"));
    }
    suffixes.push(launch_suffix.clone());

    for suffix in &suffixes {
        if let Some(line) = try_assemble_line(&prefix, &desc, suffix) {
            return Some(line);
        }
    }

    let fallback = format!("{prefix}{desc}{launch_suffix}");
    Some(truncate_with_ellipsis(
        &fallback,
        MAX_CORE_APP_PROMPT_LINE_CHARS,
    ))
}

/// Composes the bounded `Core apps:` prompt section for `audience`.
/// Returns `None` when no core apps match the audience filter.
pub fn compose_core_apps_section(
    apps: &[CoreAppPromptEntry],
    audience: PromptAudience,
) -> Option<String> {
    let mut lines: Vec<(String, String)> = apps
        .iter()
        .filter(|app| app.slug != LIVE_TRANSCRIPT_SLUG && audience_matches(app.audience, audience))
        .filter_map(|app| {
            let line = format_core_app_prompt_line(app)?;
            Some((app.slug.trim().to_string(), line))
        })
        .collect();

    if lines.is_empty() {
        return None;
    }
    lines.sort_by(|a, b| a.0.cmp(&b.0));
    lines.dedup_by(|a, b| a.0 == b.0);
    lines.truncate(MAX_CORE_APP_PROMPT_ENTRIES);

    let mut section = CORE_APPS_HEADING.to_string();
    for (_, line) in lines {
        section.push_str("\n- ");
        section.push_str(&line);
    }
    Some(section)
}

#[cfg(test)]
#[path = "core_prompt/tests.rs"]
mod tests;
