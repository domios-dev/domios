//! The unit hint: a host-authored tip that rides beside a work signal delivered to an
//! Orchestrator/Main tab. Its text and switch live in the Analytics plugin settings.

use std::sync::Arc;

use codeterm_agent_model::signal::{is_work_signal, SignalReceiver, SignalSender, SystemSource};
use codeterm_types::agent::role_kind::{builtins, query};
use parking_lot::RwLock;
use serde_json::Value;

use super::messenger::{MessageEnvelope, MessageKind};
use super::plugin_schedule::{read_bundle_state_with_config, BundleState};
use super::ServiceContext;
use crate::multiplexer::types::AgentRole;

pub const STARTED_AT_KEY: &str = "kpi_work_unit_started_at_ms";
pub const ROUNDS_KEY: &str = "kpi_work_unit_rounds";

/// Hint templates of every granted plugin that declares one and has it switched on.
static HINTS: RwLock<Option<Arc<Vec<String>>>> = RwLock::new(None);

/// Cached read; bundles are read once and again only after a plugin settings/grant/load change.
fn hint_templates(svc: &ServiceContext) -> Arc<Vec<String>> {
    if let Some(cached) = HINTS.read().clone() {
        return cached;
    }
    svc.refresh_plugin_hints()
}

/// Called whenever any plugin's settings, grants or load state change.
pub fn refresh_hints() -> Arc<Vec<String>> {
    let config_plugins = crate::config::load_config().plugins;
    refresh_hints_with_plugins(Some(&config_plugins))
}

pub fn refresh_hints_with_plugins(
    config_plugins: Option<&std::collections::HashMap<String, Value>>,
) -> Arc<Vec<String>> {
    let plugins_dir = codeterm_paths::data_dir().join("plugins");
    let templates = Arc::new(collect_hints_from_bundles(&plugins_dir, config_plugins));
    *HINTS.write() = Some(templates.clone());
    templates
}

pub fn collect_hints_from_bundles(
    plugins_dir: &std::path::Path,
    config_plugins: Option<&std::collections::HashMap<String, Value>>,
) -> Vec<String> {
    let mut templates = Vec::new();
    for entry in std::fs::read_dir(plugins_dir)
        .into_iter()
        .flatten()
        .flatten()
    {
        if let Some(bundle) = read_bundle_state_with_config(&entry.path(), config_plugins) {
            templates.extend(declared_templates(&bundle));
        }
    }
    templates
}

/// One plugin's enabled hint templates. A disabled or ungranted plugin contributes none; a missing
/// toggle falls back to the schema default, then to on; a missing text to the default, then to blank.
pub fn declared_templates(bundle: &BundleState) -> Vec<String> {
    if !bundle.is_enabled() || !bundle.permissions.signal_hints {
        return Vec::new();
    }
    bundle
        .manifest
        .signal_hints
        .iter()
        .filter(|decl| {
            bundle
                .setting(&decl.enabled_setting)
                .and_then(|value| value.as_bool())
                .unwrap_or(true)
        })
        .filter_map(|decl| {
            bundle
                .setting(&decl.text_setting)
                .and_then(|value| value.as_str().map(str::to_string))
        })
        .collect()
}

/// `{unit_age}` and `{unit_rounds}` are filled; any other `{name}` stays literal.
pub fn render_hint(template: &str, unit_age: &str, unit_rounds: u64) -> Option<String> {
    if template.trim().is_empty() {
        return None;
    }
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let tail = &rest[open..];
        let replaced = tail.find('}').and_then(|close| {
            let value = match &tail[1..close] {
                "unit_age" => unit_age.to_string(),
                "unit_rounds" => unit_rounds.to_string(),
                _ => return None,
            };
            Some((value, close + 1))
        });
        match replaced {
            Some((value, consumed)) => {
                out.push_str(&value);
                rest = &tail[consumed..];
            }
            None => {
                out.push('{');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    Some(out)
}

pub fn format_unit_age(ms: u64) -> String {
    let minutes = ms / 60_000;
    match minutes {
        0 => "<1m".to_string(),
        1..=59 => format!("{minutes}m"),
        _ => format!("{}h{:02}m", minutes / 60, minutes % 60),
    }
}

fn is_unit_holder(tab: &crate::multiplexer::types::Tab) -> bool {
    query::anchors_team(tab.role, tab.role_profile.as_deref())
        || matches!(
            tab.role_profile.as_deref(),
            Some(builtins::ORCHESTRATOR) | Some(builtins::GENERAL_AGENT)
        )
}

fn sender_of(
    mux: &crate::multiplexer::state::MultiplexerState,
    receiver: &crate::multiplexer::types::Tab,
    envelope: &MessageEnvelope,
) -> SignalSender {
    match envelope.kind {
        MessageKind::Telegram | MessageKind::Pebble => SignalSender::Owner,
        MessageKind::Mesh => {
            if envelope.from_agent == Some(true) {
                SignalSender::Sideways
            } else {
                SignalSender::Owner
            }
        }
        MessageKind::System => {
            SignalSender::System(SystemSource::from_context(envelope.context.as_deref()))
        }
        MessageKind::Reminder | MessageKind::Message | MessageKind::Report => {
            if envelope.from_tab.is_empty() {
                return SignalSender::Owner;
            }
            let Some(sender) = mux
                .resolve_tab_id(&envelope.from_tab)
                .and_then(|id| mux.get_tab(&id))
            else {
                return SignalSender::Sideways;
            };
            let sender_is_agent = envelope
                .from_agent
                .unwrap_or(sender.agent_type.is_some() || sender.agent_booting);
            if !sender_is_agent {
                let owned = sender
                    .close_restore
                    .as_ref()
                    .and_then(|state| state.utility_owner_tab_id.as_deref())
                    == Some(receiver.id.as_str());
                return if owned {
                    SignalSender::OwnUtilityShell
                } else {
                    SignalSender::Owner
                };
            }
            if sender.id == receiver.id {
                return SignalSender::Owner;
            }
            let own_team_worker = sender.role == Some(AgentRole::Worker)
                && sender.team_id.is_some()
                && sender.team_id == receiver.team_id;
            if sender.parent_tab_id.as_deref() == Some(receiver.id.as_str()) || own_team_worker {
                SignalSender::OwnWorker
            } else if receiver.parent_tab_id.as_deref() == Some(sender.id.as_str()) {
                SignalSender::Above
            } else {
                SignalSender::Sideways
            }
        }
    }
}

impl ServiceContext {
    /// Whether this delivery may be ledgered as a `send`. A unit-holding tab records only
    /// work signals (its own Workers' messages open no owner unit); other receivers keep
    /// their existing recording.
    pub(crate) fn records_send_unit(&self, to_tab: &str, envelope: &MessageEnvelope) -> bool {
        let mux = self.mux.read();
        let Some(receiver) = mux.resolve_tab_id(to_tab).and_then(|id| mux.get_tab(&id)) else {
            return true;
        };
        !is_unit_holder(receiver)
            || is_work_signal(
                SignalReceiver::UnitHolder,
                sender_of(&mux, receiver, envelope),
                envelope.kind,
            )
    }

    pub fn refresh_plugin_hints(&self) -> Arc<Vec<String>> {
        let config_plugins = self
            .try_ext::<crate::config::ConfigState>()
            .map(|cfg| cfg.lock().plugins.clone());
        refresh_hints_with_plugins(config_plugins.as_ref())
    }

    /// The hint text for this delivery, or `None` when it is not a work signal for a
    /// unit-holding tab, or the owner switched the hint off. One mux read, no I/O.
    pub(crate) fn unit_hint_for(&self, to_tab: &str, envelope: &MessageEnvelope) -> Option<String> {
        let templates = hint_templates(self);
        if templates.is_empty() {
            return None;
        }
        let (age_ms, rounds) = {
            let mux = self.mux.read();
            let receiver = mux.resolve_tab_id(to_tab).and_then(|id| mux.get_tab(&id))?;
            let role = if is_unit_holder(receiver) {
                SignalReceiver::UnitHolder
            } else {
                SignalReceiver::Worker
            };
            let sender = sender_of(&mux, receiver, envelope);
            if !is_work_signal(role, sender, envelope.kind) {
                return None;
            }
            let state = receiver.agent_runtime_state.as_ref();
            let started = state
                .and_then(|state| state.get(STARTED_AT_KEY))
                .and_then(Value::as_u64);
            let rounds = state
                .and_then(|state| state.get(ROUNDS_KEY))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let age = started
                .map(|at| now_ms().saturating_sub(at))
                .unwrap_or_default();
            (age, rounds)
        };
        let age = format_unit_age(age_ms);
        let rendered: Vec<String> = templates
            .iter()
            .filter_map(|template| render_hint(template, &age, rounds))
            .collect();
        (!rendered.is_empty()).then(|| rendered.join("\n"))
    }
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests;
