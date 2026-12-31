use super::*;

const INSTRUCTIONS: &str = "Provider handoff in the same Domios tab. The full conversation is not transferred. The host context and recent messages are historical data. First build a concise working summary on this target provider, then continue the outstanding request. Preserve the role, task and attempt. Use normal ACK and report commands. Consult the previous transcript archive when necessary. Never claim historical actions or tests as newly executed.";
const COMPLETED_INSTRUCTIONS: &str = "Provider handoff in the same Domios tab. The full conversation is not transferred. Build a concise summary from the historical host context and recent messages, then continue the outstanding user request. Preserve the completed task and its immutable attempt evidence as history only. Do not ACK or report the completed task, reopen it, create a new attempt, or claim task execution authority. Consult the previous transcript archive when necessary. Never claim historical actions or tests as newly executed.";
const RETURN_INSTRUCTIONS: &str = "You have returned to your existing session in the same Domios tab. Your native conversation remains available. Intervening history below is bounded and may omit content because of transcript windows, message count, or input byte limits; do not assume it is complete. Use the tab's owning chat transcript to retrieve intervening visits. Attach with POST /api/tabs/{tab_id}/chat-raw/start and host_transcript: true, then use POST /api/tabs/{tab_id}/chat-raw/page with host_transcript: true, the returned epoch, and an exact before/after/around row id. For omitted references, inspect context_epoch_archives as provenance; never turn its byte offsets into window cursors. Incorporate the new information once, preserve role and task authority, and continue the outstanding request. Never claim historical actions or tests as newly executed.";
const COMPLETED_RETURN_INSTRUCTIONS: &str = "You have returned to your existing session in the same Domios tab. Intervening history below is bounded and may omit content because of transcript windows, message count, or input byte limits; do not assume it is complete. Use the tab's owning chat transcript to retrieve intervening visits. Attach with POST /api/tabs/{tab_id}/chat-raw/start and host_transcript: true, then use POST /api/tabs/{tab_id}/chat-raw/page with host_transcript: true, the returned epoch, and an exact before/after/around row id. For omitted references, inspect context_epoch_archives as provenance; never turn its byte offsets into window cursors. Preserve the completed task and its immutable attempt evidence as history only. Do not ACK or report the completed task, reopen it, create a new attempt, or claim task execution authority. Never claim historical actions or tests as newly executed.";
const INTERRUPTED_HANDOFF_NOTE: &str = "The previous provider's last response was interrupted mid-turn before the switch; treat that partial answer as incomplete and continue from where it stopped.";
const INTERRUPTED_ASSISTANT_MARKER: &str = "\n\n[Interrupted before completion]";
const MAX_CUT_OFF_ANSWER_BYTES: usize = 64 * 1024;

pub trait ProviderSwitchInputExt {
    fn provider_switch_history(
        &self,
        tab_id: &str,
        path: &str,
    ) -> Result<Vec<crate::agent::chat_types::ChatMsg>, String>;
    fn provider_switch_input(
        &self,
        tab: &Tab,
        messages: &[crate::agent::chat_types::ChatMsg],
        archive: &std::path::Path,
        target: &str,
        model: Option<&str>,
        returning: bool,
        return_reference: Option<&serde_json::Value>,
    ) -> Result<String, String>;
}

impl ProviderSwitchInputExt for ServiceContext {
    fn provider_switch_history(
        &self,
        tab_id: &str,
        path: &str,
    ) -> Result<Vec<crate::agent::chat_types::ChatMsg>, String> {
        let tab = self
            .mux
            .read()
            .resolve_tab_id(tab_id)
            .ok_or("tab not found")?;
        let pad = self.ensure_agent_pad(&tab)?;
        let path = std::path::Path::new(path);
        let relative = path.strip_prefix(pad.path()).unwrap_or(path);
        if relative.components().count() != 2
            || relative.parent() != Some(std::path::Path::new("inbox"))
            || relative
                .extension()
                .is_none_or(|extension| extension != "md")
        {
            return Err("provider history must name this tab's inbox archive".into());
        }
        let text = pad.read_utf8(relative)?;
        if text.len() > 8 * 1024 * 1024 {
            return Err("provider history exceeds its read bound".into());
        }
        serde_json::from_str(&text)
            .map_err(|error| format!("provider history is not a transcript: {error}"))
    }

    fn provider_switch_input(
        &self,
        tab: &Tab,
        messages: &[crate::agent::chat_types::ChatMsg],
        archive: &std::path::Path,
        target: &str,
        model: Option<&str>,
        returning: bool,
        return_reference: Option<&serde_json::Value>,
    ) -> Result<String, String> {
        build_provider_switch_input(
            self,
            tab,
            messages,
            archive,
            target,
            model,
            returning,
            return_reference,
            false,
        )
    }
}

#[allow(clippy::too_many_arguments)]
pub(super) fn build_provider_switch_input(
    svc: &ServiceContext,
    tab: &Tab,
    messages: &[crate::agent::chat_types::ChatMsg],
    archive: &std::path::Path,
    target: &str,
    model: Option<&str>,
    returning: bool,
    return_reference: Option<&serde_json::Value>,
    interrupted_tail: bool,
) -> Result<String, String> {
    let pad = svc.ensure_agent_pad(&tab.id)?;
    let task = tab
        .task_binding
        .as_ref()
        .and_then(|binding| binding.task_id.as_deref())
        .map(|task| svc.plan_store.provider_switch_task_context_projection(task))
        .transpose()
        .map_err(|error| error.to_string())?
        .flatten();
    if returning && return_reference.is_none() {
        return Err(
            "provider_switch_history_unverified: intervening history reference is missing".into(),
        );
    }
    if return_reference.is_some_and(|value| value.to_string().len() > 8_000) {
        return Err(
            "provider_switch_history_unavailable: intervening history reference exceeds its bound"
                .into(),
        );
    }
    let context = serde_json::json!({
        "tab_id": tab.id, "title": tab.title, "description": tab.description,
        "role": tab.role, "role_profile": tab.role_profile,
        "parent_tab_id": tab.parent_tab_id, "team_id": tab.team_id,
        "cwd": tab.cwd, "task_binding": tab.task_binding, "task_context": task,
        "pad_path": pad.path(), "previous_provider": tab.agent_type,
        "previous_session_id": tab.agent_session_id, "previous_transcript_path": archive,
        "intervening_history": return_reference,
    })
    .to_string();
    let context = crate::service::launch_diagnostics::redact_secrets(&context);
    let context = provider_handoff::input::inert_json(&context);
    let completed = task
        .as_ref()
        .is_some_and(|detail| detail.task.status == crate::plan::TaskStatus::Done);
    let base_instructions = match (returning, completed) {
        (true, true) => COMPLETED_RETURN_INSTRUCTIONS,
        (true, false) => RETURN_INSTRUCTIONS,
        (false, true) => COMPLETED_INSTRUCTIONS,
        (false, false) => INSTRUCTIONS,
    };
    let truncated_mirror = returning
        && return_reference
            .and_then(|value| value["truncated_visits"].as_u64())
            .is_some_and(|count| count > 0);
    let mut instructions = String::from(base_instructions);
    if truncated_mirror {
        instructions.push_str(
            " Earlier messages from one or more intervening sessions were not retained in the local mirror and are omitted.",
        );
    }
    if interrupted_tail {
        instructions.push(' ');
        instructions.push_str(INTERRUPTED_HANDOFF_NOTE);
    }
    let provider = svc.agent_registry.get(target);
    let provider_name = provider.as_ref().map(|provider| provider.display_name());
    let model_name = provider.as_ref().and_then(|provider| {
        let model = model?;
        provider
            .available_models()
            .into_iter()
            .find(|entry| entry.id.eq_ignore_ascii_case(model))
            .map(|entry| entry.display_name)
    });
    let available = provider_handoff::input::MAX_INPUT_BYTES.saturating_sub(
        instructions.len()
            + context.len()
            + 4
            + provider_handoff::input::system_message_overhead(
                provider_name,
                model_name.as_deref(),
            ),
    );
    let mut recent = provider_handoff::input::recent_messages(messages);
    if interrupted_tail {
        if let Some(last) = recent.last_mut().filter(|row| row.kind == "assistant") {
            last.content.push_str(INTERRUPTED_ASSISTANT_MARKER);
        }
    }
    let history = provider_handoff::input::select_history_literal(&recent, available);
    let payload = provider_handoff::input::assemble(provider_handoff::input::HandoffFragments {
        instructions: &instructions,
        context: &context,
        history: &history,
    })?;
    provider_handoff::input::system_message(&payload, provider_name, model_name.as_deref())
}

fn is_assistant_text_row(row: &crate::agent::chat_types::ChatMsg) -> bool {
    row.kind == "assistant"
        && row.tool_kind.is_none()
        && row.tool_result.is_none()
        && row.tool_summary.is_none()
        && !row.content.trim().is_empty()
}

fn tail_after_last_user(
    rows: &[crate::agent::chat_types::ChatMsg],
) -> &[crate::agent::chat_types::ChatMsg] {
    let start = rows
        .iter()
        .rposition(|row| row.kind == "user")
        .map_or(0, |index| index + 1);
    &rows[start..]
}

fn strip_whitespace(text: &str) -> String {
    text.chars().filter(|ch| !ch.is_whitespace()).collect()
}

fn normalized_assistant_text(rows: &[crate::agent::chat_types::ChatMsg]) -> String {
    rows.iter()
        .filter(|row| is_assistant_text_row(row))
        .flat_map(|row| row.content.chars())
        .filter(|ch| !ch.is_whitespace())
        .collect()
}

fn last_stored_user_matches(
    persisted_visit_rows: &[crate::agent::chat_types::ChatMsg],
    live_user_row: Option<&crate::agent::chat_types::ChatMsg>,
) -> bool {
    let Some(live_user) = live_user_row else {
        return false;
    };
    let live_text = strip_whitespace(&live_user.content);
    if live_text.is_empty() {
        return false;
    }
    persisted_visit_rows
        .iter()
        .rev()
        .find(|row| row.kind == "user")
        .is_some_and(|stored| strip_whitespace(&stored.content) == live_text)
}

fn decide_interrupted_turn_patch(
    stored_rows: &[crate::agent::chat_types::ChatMsg],
    user_row: Option<crate::agent::chat_types::ChatMsg>,
    shown_assistant_rows: Vec<crate::agent::chat_types::ChatMsg>,
) -> (bool, Option<InterruptedTurnPatch>) {
    let shown = normalized_assistant_text(&shown_assistant_rows);
    let stored_tail = tail_after_last_user(stored_rows);
    let stored = normalized_assistant_text(stored_tail);
    let user_matches = last_stored_user_matches(stored_rows, user_row.as_ref());
    let covered =
        shown.is_empty() || ((user_matches || user_row.is_none()) && stored.contains(&shown));
    if !covered {
        // Replace the last stored turn's assistant rows when the user matches and the stored
        // assistant text is a whitespace-free prefix (including empty) or non-empty substring
        // of what was shown (same turn, partly stored).
        let stored_is_prefix = shown.starts_with(&stored);
        let same_turn_partial =
            user_matches && (stored_is_prefix || (!stored.is_empty() && shown.contains(&stored)));
        if same_turn_partial {
            let stored_turn_assistant_count = stored_tail
                .iter()
                .filter(|row| is_assistant_text_row(row))
                .count();
            return (
                true,
                Some(InterruptedTurnPatch::ReplaceStored {
                    stored_turn_assistant_count,
                    stored_prefix_non_ws_chars: if stored_is_prefix {
                        stored.chars().count()
                    } else {
                        0
                    },
                    shown_assistant_rows,
                }),
            );
        }
        return (
            true,
            Some(InterruptedTurnPatch::AppendLiveTurn {
                user_row,
                shown_assistant_rows,
            }),
        );
    }
    let append_unwritten_user =
        (!user_matches && user_row.is_some()).then(|| InterruptedTurnPatch::AppendLiveTurn {
            user_row,
            shown_assistant_rows: Vec::new(),
        });
    (false, append_unwritten_user)
}

fn uncovered_shown_tail(joined: &str, stored_prefix_non_ws_chars: usize) -> &str {
    if stored_prefix_non_ws_chars == 0 {
        return joined;
    }
    let mut remaining = stored_prefix_non_ws_chars;
    for (idx, ch) in joined.char_indices() {
        if !ch.is_whitespace() {
            remaining -= 1;
            if remaining == 0 {
                return joined[idx + ch.len_utf8()..].trim();
            }
        }
    }
    ""
}

fn bounded_cut_off_text(text: &str) -> Option<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let redacted = crate::service::launch_diagnostics::redact_secrets(trimmed);
    if redacted.len() <= MAX_CUT_OFF_ANSWER_BYTES {
        return Some(redacted);
    }
    let mut end = MAX_CUT_OFF_ANSWER_BYTES;
    while end > 0 && !redacted.is_char_boundary(end) {
        end -= 1;
    }
    Some(redacted[..end].to_owned())
}

fn bounded_cut_off_answer(
    rows: &[crate::agent::chat_types::ChatMsg],
    stored_prefix_non_ws_chars: usize,
) -> Option<String> {
    let joined = rows
        .iter()
        .filter(|row| is_assistant_text_row(row))
        .map(|row| row.content.trim())
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    let uncovered = uncovered_shown_tail(&joined, stored_prefix_non_ws_chars);
    bounded_cut_off_text(uncovered)
}

enum InterruptedTurnPatch {
    ReplaceStored {
        stored_turn_assistant_count: usize,
        stored_prefix_non_ws_chars: usize,
        shown_assistant_rows: Vec<crate::agent::chat_types::ChatMsg>,
    },
    AppendLiveTurn {
        user_row: Option<crate::agent::chat_types::ChatMsg>,
        shown_assistant_rows: Vec<crate::agent::chat_types::ChatMsg>,
    },
}

impl InterruptedTurnPatch {
    fn shown_assistant_rows(&self) -> &[crate::agent::chat_types::ChatMsg] {
        match self {
            Self::ReplaceStored {
                shown_assistant_rows,
                ..
            }
            | Self::AppendLiveTurn {
                shown_assistant_rows,
                ..
            } => shown_assistant_rows,
        }
    }

    fn stored_prefix_non_ws_chars(&self) -> usize {
        match self {
            Self::ReplaceStored {
                stored_prefix_non_ws_chars,
                ..
            } => *stored_prefix_non_ws_chars,
            Self::AppendLiveTurn { .. } => 0,
        }
    }

    fn unstored_user_row(&self) -> Option<&crate::agent::chat_types::ChatMsg> {
        match self {
            Self::ReplaceStored { .. } => None,
            Self::AppendLiveTurn { user_row, .. } => user_row.as_ref(),
        }
    }
}

fn apply_interrupted_turn_patch(
    messages: &mut Vec<crate::agent::chat_types::ChatMsg>,
    patch: &InterruptedTurnPatch,
) {
    match patch {
        InterruptedTurnPatch::ReplaceStored {
            stored_turn_assistant_count,
            shown_assistant_rows,
            ..
        } => {
            let mut remaining = *stored_turn_assistant_count;
            let mut index = messages.len();
            while remaining > 0 && index > 0 {
                index -= 1;
                if messages[index].kind == "user" {
                    break;
                }
                if is_assistant_text_row(&messages[index]) {
                    messages.remove(index);
                    remaining -= 1;
                }
            }
            messages.extend(
                shown_assistant_rows
                    .iter()
                    .filter(|row| is_assistant_text_row(row))
                    .cloned(),
            );
        }
        InterruptedTurnPatch::AppendLiveTurn {
            user_row,
            shown_assistant_rows,
        } => {
            if let Some(user) = user_row
                .as_ref()
                .filter(|row| !row.content.trim().is_empty())
            {
                messages.push(user.clone());
            }
            messages.extend(
                shown_assistant_rows
                    .iter()
                    .filter(|row| is_assistant_text_row(row))
                    .cloned(),
            );
        }
    }
}

fn is_handoff_or_notice_row(row: &crate::agent::chat_types::ChatMsg) -> bool {
    matches!(
        row.system_subtype.as_deref(),
        Some(
            "archived_visit_truncated"
                | "archived_visit_cutoff"
                | "archived_visit_cutoff_user"
                | "archived_visit_cutoff_answer"
        )
    ) || row.from_context.as_deref()
        == Some(crate::service::provider_handoff::input::HANDOFF_CONTEXT)
        || codeterm_wire::message_markers::parse_host_injected(&row.content).is_some_and(|frame| {
            frame.attrs.get("context").is_some_and(|context| {
                context == crate::service::provider_handoff::input::HANDOFF_CONTEXT
            })
        })
}

pub(super) enum SwitchHandoffMode<'a> {
    Return(&'a crate::multiplexer::types::ContextEpochArchive),
    Fresh(crate::service::messenger::AgentInput),
}

pub(super) fn prepare_handoff(
    handoff: &str,
) -> Result<crate::service::messenger::AgentInput, String> {
    crate::service::messenger::Messenger::restore_framed_delivery(handoff)
        .map(crate::service::messenger::AgentInput::Framed)
        .map_err(|error| format!("provider_switch_handoff_invalid: {error}"))
}

#[allow(clippy::too_many_arguments)]
fn prepare_retired_source_handoff(
    svc: &ServiceContext,
    tab: &Tab,
    source_authority: &crate::service::messenger::switch_handoff::SwitchSourceAuthority,
    target: &str,
    model: Option<&str>,
    archive: std::path::PathBuf,
    pre_stop_messages: &[crate::agent::chat_types::ChatMsg],
    mode: SwitchHandoffMode<'_>,
    retirement_outcome: agent_runtime::engine::SwitchRetirementOutcome,
) -> Result<(crate::service::messenger::AgentInput, std::path::PathBuf), String> {
    if !svc
        .mux
        .read()
        .get_tab(&tab.id)
        .is_some_and(|current| source_authority.matches_retired(current))
    {
        return Err(
            "provider_switch_superseded: source context changed during retirement; handoff was not sent"
                .into(),
        );
    }
    let has_shown_rows = !retirement_outcome.shown_assistant_rows.is_empty()
        || retirement_outcome
            .shown_user_row
            .as_ref()
            .is_some_and(|row| !row.content.trim().is_empty());
    svc.archive_provider_switch_source_for_retirement(
        &tab.id,
        tab,
        retirement_outcome.fallback_mirror,
        has_shown_rows,
    )?;
    let archives = svc
        .mux
        .read()
        .get_tab(&tab.id)
        .ok_or("provider_switch_superseded: tab closed after archive")?
        .context_epoch_archives
        .clone();
    let pushed_archive = archives.len() > tab.context_epoch_archives.len();
    let mut interrupted_patch: Option<InterruptedTurnPatch> = None;
    if retirement_outcome.interrupted_turn {
        if pushed_archive {
            let latest = archives
                .last()
                .ok_or("provider_switch_superseded: archived visit missing after commit")?;
            let latest_rows =
                crate::service::tab_chat::session_segments::archived_session_messages(svc, latest);
            if latest_rows
                .iter()
                .any(|row| row.system_subtype.as_deref() == Some("archived_session_unavailable"))
            {
                return Err(
                    "provider_switch_history_unavailable: source transcript cannot be read after stop"
                        .into(),
                );
            }
            let (needs_cutoff, patch) = decide_interrupted_turn_patch(
                &latest_rows,
                retirement_outcome.shown_user_row,
                retirement_outcome.shown_assistant_rows,
            );
            let stored_cut_off_user = patch
                .as_ref()
                .and_then(|patch| patch.unstored_user_row())
                .and_then(|row| bounded_cut_off_text(&row.content));
            if needs_cutoff || stored_cut_off_user.is_some() {
                let stored_cut_off = needs_cutoff.then(|| {
                    patch
                        .as_ref()
                        .and_then(|patch| {
                            bounded_cut_off_answer(
                                patch.shown_assistant_rows(),
                                patch.stored_prefix_non_ws_chars(),
                            )
                        })
                        .unwrap_or_default()
                });
                let mut mux = svc.mux.write();
                let current = mux
                    .get_tab_mut(&tab.id)
                    .ok_or("provider_switch_superseded: tab closed after archive")?;
                if !source_authority.matches_retired(current)
                    || current.context_epoch_archives.len() != archives.len()
                {
                    return Err(
                        "provider_switch_superseded: source context changed after archive".into(),
                    );
                }
                if let Some(entry) = current.context_epoch_archives.last_mut() {
                    if let Some(user) = stored_cut_off_user {
                        entry.cut_off_user = Some(user);
                    }
                    if let Some(answer) = stored_cut_off {
                        entry.cut_off_answer = Some(answer);
                    }
                }
            }
            interrupted_patch = patch;
        } else {
            let (_, patch) = decide_interrupted_turn_patch(
                pre_stop_messages,
                retirement_outcome.shown_user_row,
                retirement_outcome.shown_assistant_rows,
            );
            interrupted_patch = patch;
        }
    }
    match mode {
        SwitchHandoffMode::Return(return_target) => {
            let archives = svc
                .mux
                .read()
                .get_tab(&tab.id)
                .ok_or("provider_switch_superseded: tab closed after archive")?
                .context_epoch_archives
                .clone();
            let mut incremental = crate::service::tab_chat::session_segments::incremental_handoff(
                svc,
                &tab.id,
                &archives,
                return_target,
            )?;
            if let Some(patch) = interrupted_patch.as_ref() {
                apply_interrupted_turn_patch(&mut incremental.messages, patch);
            }
            let handoff = prepare_handoff(&build_provider_switch_input(
                svc,
                tab,
                &incremental.messages,
                &archive,
                target,
                model,
                true,
                Some(&incremental.reference),
                retirement_outcome.interrupted_turn,
            )?)?;
            Ok((handoff, archive))
        }
        SwitchHandoffMode::Fresh(handoff) => {
            if !retirement_outcome.interrupted_turn {
                return Ok((handoff, archive));
            }
            let archives = svc
                .mux
                .read()
                .get_tab(&tab.id)
                .ok_or("provider_switch_superseded: tab closed after archive")?
                .context_epoch_archives
                .clone();
            let mut fresh_messages = if pushed_archive {
                crate::service::tab_chat::session_segments::archived_provider_sessions(
                    svc, &tab.id, &archives, "",
                )
            } else {
                pre_stop_messages.to_vec()
            };
            fresh_messages.retain(|row| !is_handoff_or_notice_row(row));
            if let Some(patch) = interrupted_patch.as_ref() {
                apply_interrupted_turn_patch(&mut fresh_messages, patch);
            }
            let serialized = crate::service::launch_diagnostics::redact_secrets(
                &serde_json::to_string(&fresh_messages).map_err(|error| error.to_string())?,
            );
            let pad = svc.ensure_agent_pad(&tab.id)?;
            let updated_archive = pad.write_inbox_body(serialized.as_bytes())?;
            let updated_handoff = prepare_handoff(&build_provider_switch_input(
                svc,
                tab,
                &fresh_messages,
                &updated_archive,
                target,
                model,
                false,
                None,
                true,
            )?)?;
            Ok((updated_handoff, updated_archive))
        }
    }
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(super) fn finalize_retired_source_handoff(
    svc: &ServiceContext,
    tab: &Tab,
    source_authority: &crate::service::messenger::switch_handoff::SwitchSourceAuthority,
    target: &str,
    model: Option<&str>,
    archive: &std::path::Path,
    mode: SwitchHandoffMode<'_>,
    fallback_flush: Option<agent_runtime::SwitchFallbackMirror>,
) -> Result<crate::service::messenger::AgentInput, String> {
    finalize_retired_source_handoff_with_outcome(
        svc,
        tab,
        source_authority,
        target,
        model,
        archive.to_path_buf(),
        &[],
        mode,
        agent_runtime::engine::SwitchRetirementOutcome {
            fallback_mirror: fallback_flush,
            ..Default::default()
        },
    )
    .map(|(handoff, _)| handoff)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn finalize_retired_source_handoff_with_outcome(
    svc: &ServiceContext,
    tab: &Tab,
    source_authority: &crate::service::messenger::switch_handoff::SwitchSourceAuthority,
    target: &str,
    model: Option<&str>,
    archive: std::path::PathBuf,
    pre_stop_messages: &[crate::agent::chat_types::ChatMsg],
    mode: SwitchHandoffMode<'_>,
    retirement_outcome: agent_runtime::engine::SwitchRetirementOutcome,
) -> Result<(crate::service::messenger::AgentInput, std::path::PathBuf), String> {
    prepare_retired_source_handoff(
        svc,
        tab,
        source_authority,
        target,
        model,
        archive,
        pre_stop_messages,
        mode,
        retirement_outcome,
    )
    .map_err(|reason| {
        if !reason.starts_with("provider_switch_superseded:")
            && model::rollback_failed_source_retirement(svc, source_authority, &reason)
        {
            return format!("{reason} [source_stopped]");
        }
        reason
    })
}
