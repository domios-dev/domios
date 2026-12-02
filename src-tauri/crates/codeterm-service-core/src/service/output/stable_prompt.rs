use std::collections::HashMap;
use std::sync::LazyLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use codeterm_plugin::tab_state::{TabState, TabStateClassification, TabStateSnapshot};
use codeterm_types::pty::{BootStage, QuestionSubtype, TabVerdict, TimelineState};
use parking_lot::Mutex;

use crate::agent::offline_state_classifier::{
    extract_status_line, has_active_turn_footer, WORKING_GRACE_MS,
};
use crate::agent::state_reactor::GLOBAL_THRESHOLD;
use crate::service::ServiceContext;

const PROGRESS_THROTTLE: Duration = Duration::from_millis(250);
const MAX_TRACKED_PTYS: usize = 256;

static LAST_PROGRESS_EMIT: LazyLock<Mutex<HashMap<String, Instant>>> =
    LazyLock::new(Default::default);

pub(super) struct StablePromptCheckInput<'a> {
    pub verdict: TabVerdict,
    pub has_picker_question: bool,
    pub screen_lines: &'a [String],
    pub semantic_idle_ms: u64,
}

/// Apply the tab's own provider classifier once the screen has been stable for
/// at least `WORKING_GRACE_MS` (1.5s), and clear stale classifier-derived
/// `Question` verdicts when output resumes or the prompt disappears.
pub(super) fn resolve_stable_prompt_verdict(
    input: StablePromptCheckInput<'_>,
    classify: impl FnOnce() -> Option<TabStateClassification>,
) -> (TabVerdict, Option<String>) {
    if input.has_picker_question {
        return (input.verdict, None);
    }
    let has_rate_limit_notice = input.verdict.state == TimelineState::Question
        && input.verdict.subtype == Some(QuestionSubtype::RateLimit)
        && screen_mentions_rate_limit(input.screen_lines);
    if has_rate_limit_notice {
        return (input.verdict, None);
    }

    if input.semantic_idle_ms < WORKING_GRACE_MS {
        if input.verdict.state == TimelineState::Question {
            return (
                TabVerdict {
                    state: TimelineState::Working,
                    subtype: None,
                },
                None,
            );
        }
        return (input.verdict, None);
    }

    let live_turn = extract_status_line(input.screen_lines).is_some()
        || has_active_turn_footer(input.screen_lines);
    if live_turn {
        return (input.verdict, None);
    }

    if let Some(classification) = classify().filter(|c| c.confidence >= GLOBAL_THRESHOLD) {
        let subtype = match classification.state {
            TabState::WaitingOnAuth => Some(QuestionSubtype::Auth),
            TabState::ClarifyingQuestion => Some(QuestionSubtype::Unknown),
            TabState::UpdatePrompt => Some(QuestionSubtype::Update),
            TabState::RateLimited => Some(QuestionSubtype::RateLimit),
            _ => None,
        };
        if let Some(subtype) = subtype {
            let question = classification
                .data
                .as_ref()
                .and_then(|data| data.questions.as_ref())
                .and_then(|questions| questions.first())
                .cloned();
            return (
                TabVerdict {
                    state: TimelineState::Question,
                    subtype: Some(subtype),
                },
                question,
            );
        }
    }

    if input.verdict.state == TimelineState::Question {
        return (
            TabVerdict {
                state: TimelineState::Idle,
                subtype: None,
            },
            None,
        );
    }
    (input.verdict, None)
}

fn screen_mentions_rate_limit(lines: &[String]) -> bool {
    let text = lines.join("\n").to_lowercase();
    [
        "rate limit reached",
        "usage limit reached",
        "reached your usage limit",
        "too many requests",
        "429 too many requests",
    ]
    .iter()
    .any(|needle| text.contains(needle))
}

impl ServiceContext {
    pub(super) fn classify_tab_screen_for_state(
        &self,
        tab_id: &str,
        agent_type: &str,
        session_id: Option<String>,
        cwd: Option<String>,
        screen_text: &str,
    ) -> Option<TabStateClassification> {
        let snapshot = TabStateSnapshot {
            tab_id: tab_id.to_string(),
            agent_type: agent_type.to_string(),
            session_id,
            cwd,
            screen_text: screen_text.to_string(),
        };
        self.agent_registry
            .with_provider(agent_type, |provider| {
                crate::service::provider_signals::classify_for(
                    self,
                    &snapshot,
                    provider.classify_tab_state(&snapshot),
                )
            })
            .flatten()
    }

    /// Emit throttled screen-progress notifications for PTY agent tabs still
    /// completing startup so chat-view clients track real screen progress for
    /// 1.5s stability and the 90s no-progress startup timeout.
    pub(super) fn emit_startup_screen_progress_if_needed(&self, tab_id: &str, pty_id: &str) {
        let needs_progress = {
            let mux = self.mux.read();
            mux.get_tab(tab_id).is_some_and(|tab| {
                !tab.is_chat_backend()
                    && tab.agent_type.is_some()
                    && !tab.launch_session_authenticated()
                    && tab.boot_stage != Some(BootStage::AgentReady)
                    && tab.boot_stage != Some(BootStage::SpawnFailed)
            })
        };
        if !needs_progress {
            return;
        }
        let now = Instant::now();
        {
            let mut last = LAST_PROGRESS_EMIT.lock();
            if last
                .get(pty_id)
                .is_some_and(|prev| now.duration_since(*prev) < PROGRESS_THROTTLE)
            {
                return;
            }
            if last.len() >= MAX_TRACKED_PTYS && !last.contains_key(pty_id) {
                last.retain(|_, ts| now.duration_since(*ts) < Duration::from_secs(120));
            }
            last.insert(pty_id.to_string(), now);
        }
        let at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        self.ui.emit(
            "tab-screen-progress",
            serde_json::json!({
                "tab_id": tab_id,
                "pty_id": pty_id,
                "at_ms": at_ms,
            }),
        );
    }
}

#[cfg(test)]
#[path = "stable_prompt/tests.rs"]
mod tests;
