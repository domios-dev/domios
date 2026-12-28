use super::{
    engine::{self, Session},
    model::{self, RuntimeFailure},
    prompt_notices::Opened,
};
use crate::service::{tab::RespondPromptOutcome, ServiceContext};
use codeterm_plugin::agent_runtime::{PromptAnswer, RpcId, RuntimeContext, RuntimeOperation};
use codeterm_types::pty::{PendingPrompt, PromptIdentity, PromptKind};
use parking_lot::Mutex;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, LazyLock},
};

#[derive(Clone)]
struct Entry {
    request: RpcId,
    epoch: u64,
    binding: String,
    thread: Option<String>,
    prompt: PendingPrompt,
    kind: PromptKind,
    detail: Option<serde_json::Value>,
    claimed: bool,
    notice: Option<String>,
    /// Kept while the person had the tab in front of them, so leaving it can still interrupt.
    quiet: Option<Arc<Opened>>,
    /// The agent that was asked instead of the person, and what it was asked.
    told: Option<(String, Arc<Opened>)>,
}

impl Entry {
    fn belongs_to(&self, context: &RuntimeContext) -> bool {
        self.epoch == context.epoch
            && self.binding == context.binding_nonce
            && self.thread == context.thread_id
    }

    fn identity(&self) -> PromptIdentity {
        PromptIdentity::new(self.kind, &self.prompt)
    }
}

static PROMPTS: LazyLock<Mutex<HashMap<String, VecDeque<Entry>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn request_token(context: &RuntimeContext, request: &RpcId) -> String {
    serde_json::json!([context.epoch, context.binding_nonce, request]).to_string()
}

fn has_token(entry: &Entry, token: &str) -> bool {
    entry.prompt.request_id.as_deref() == Some(token)
}

#[cfg(test)]
fn is_open(tab: &str, token: &str) -> bool {
    PROMPTS
        .lock()
        .get(tab)
        .is_some_and(|queue| queue.iter().any(|entry| has_token(entry, token)))
}

/// Returns the notice to close: the one this replaces, or this one when the
/// request closed before its notification existed.
pub(super) fn attach_notice(opened: &Arc<Opened>, notice: String, quiet: bool) -> Option<String> {
    let mut prompts = PROMPTS.lock();
    let entry = prompts.get_mut(&opened.tab_id).and_then(|queue| {
        queue
            .iter_mut()
            .find(|entry| has_token(entry, &opened.token))
    });
    let Some(entry) = entry else {
        return Some(notice);
    };
    entry.quiet = quiet.then(|| opened.clone());
    entry
        .notice
        .replace(notice.clone())
        .filter(|replaced| *replaced != notice)
}

/// The open requests that interrupted nobody yet; a second call finds none.
/// One being answered stays: it either closes or comes back in `release_claim`.
pub(super) fn take_quiet(tab: &str) -> Vec<Arc<Opened>> {
    PROMPTS
        .lock()
        .get_mut(tab)
        .map(|queue| {
            queue
                .iter_mut()
                .filter(|entry| !entry.claimed)
                .filter_map(|entry| entry.quiet.take())
                .collect()
        })
        .unwrap_or_default()
}

pub(super) fn told(opened: &Arc<Opened>, agent: &str) {
    let mut prompts = PROMPTS.lock();
    let entry = prompts.get_mut(&opened.tab_id).and_then(|queue| {
        queue
            .iter_mut()
            .find(|entry| has_token(entry, &opened.token))
    });
    if let Some(entry) = entry {
        entry.told = Some((agent.to_owned(), opened.clone()));
    }
}

/// Every open request this agent was asked; a second call finds none.
pub(super) fn take_told(agent: &str) -> Vec<Arc<Opened>> {
    PROMPTS
        .lock()
        .values_mut()
        .flatten()
        .filter_map(|entry| entry.told.take_if(|(told, _)| told.as_str() == agent))
        .map(|(_, opened)| opened)
        .collect()
}

/// This one request, if it is still open and the person has not heard of it yet.
pub(super) fn take_told_request(tab: &str, token: &str) -> Option<Arc<Opened>> {
    PROMPTS
        .lock()
        .get_mut(tab)?
        .iter_mut()
        .find(|entry| has_token(entry, token))?
        .told
        .take()
        .map(|(_, opened)| opened)
}

/// Ends a request nobody can answer, so the run goes on instead of hanging.
pub(super) async fn decline_unanswered(svc: &ServiceContext, tab: &str, token: &str) {
    let Some(session) = engine::for_tab(tab) else {
        return;
    };
    let Ok(_permit) = session.gate.acquire().await else {
        return;
    };
    let Some(process) = session.process.lock().clone() else {
        return;
    };
    let entry = {
        let mut prompts = PROMPTS.lock();
        prompts
            .get_mut(tab)
            .and_then(|queue| queue.iter_mut().find(|entry| has_token(entry, token)))
            .filter(|entry| !entry.claimed)
            .map(|entry| {
                entry.claimed = true;
                entry.clone()
            })
    };
    let Some(entry) = entry else {
        return;
    };
    log::info!("[runtime-prompt] tab={tab} declined: nobody to ask");
    let answer = PromptAnswer::Cancel;
    let settled = match super::client_bridge::answer(
        svc,
        &session,
        &process,
        &entry.request,
        &answer,
    )
    .await
    {
        Ok(true) => Ok(()),
        Ok(false) => engine::run(
            svc,
            &session.provider,
            &session,
            &process,
            RuntimeOperation::Answer {
                request_id: entry.request.clone(),
                answer,
            },
        )
        .await
        .map(|_| ()),
        Err(error) => Err(error),
    };
    if let Err(error) = settled {
        log::warn!("[runtime-prompt] tab={tab} could not be declined: {error}");
        release_claim(tab, &entry);
    }
    if !session.prompts.lock().contains_key(&entry.request) {
        resolve(svc, &session, &entry.request);
    }
}

/// The open request a report named, or `None` once it is closed.
pub fn identity_for_key(tab: &str, key: &str) -> Option<PromptIdentity> {
    PROMPTS
        .lock()
        .get(tab)?
        .iter()
        .find(|entry| {
            entry
                .prompt
                .request_id
                .as_deref()
                .is_some_and(|token| super::prompt_notices::request_key(token) == key)
        })
        .map(Entry::identity)
}

/// The request a tab shows now, so an unnamed answer cannot slip to the next one.
pub fn shown_identity(tab: &str) -> Option<PromptIdentity> {
    PROMPTS.lock().get(tab)?.front().map(Entry::identity)
}

/// `None` when this runtime holds no such request. Only a request that came
/// with its own question form is a question; the rest asks for a permission.
pub(crate) fn asks_permission(tab: &str, request: Option<&str>) -> Option<bool> {
    let prompts = PROMPTS.lock();
    let queue = prompts.get(tab)?;
    let entry = match request {
        Some(token) => queue.iter().find(|entry| has_token(entry, token)),
        None => queue.front(),
    }?;
    Some(entry.kind != PromptKind::Structured || elicitation(entry).is_none())
}

/// Without a named request, any open secret counts: the answer could reach it.
pub(crate) fn asks_for_secret(tab: &str, request: Option<&str>) -> bool {
    PROMPTS.lock().get(tab).is_some_and(|queue| {
        queue
            .iter()
            .filter(|entry| request.is_none_or(|token| has_token(entry, token)))
            .any(|entry| super::question_answers::asks_for_secret(entry.detail.as_ref()))
    })
}

fn elicitation(entry: &Entry) -> Option<&serde_json::Value> {
    entry
        .detail
        .as_ref()?
        .get("elicitation")
        .filter(|form| !form.is_null())
}

/// What a caller must be told when its answer names no request.
pub fn name_the_request(tab: &str) -> String {
    let open: Vec<String> = PROMPTS
        .lock()
        .get(tab)
        .into_iter()
        .flatten()
        .filter_map(|entry| {
            let key = super::prompt_notices::request_key(entry.prompt.request_id.as_deref()?);
            Some(format!("{key}: {}", entry.prompt.question))
        })
        .collect();
    format!(
        "A permission answer must name its request. Add --request KEY to the command. Open now:\n{}",
        open.join("\n")
    )
}

pub fn publish(
    svc: &ServiceContext,
    session: &Session,
    request: RpcId,
    prompt: PendingPrompt,
    kind: PromptKind,
) {
    publish_with_detail(svc, session, request, prompt, kind, None, None);
}

pub fn publish_with_detail(
    svc: &ServiceContext,
    session: &Session,
    request: RpcId,
    mut prompt: PendingPrompt,
    kind: PromptKind,
    file_diffs: Option<serde_json::Value>,
    elicitation: Option<serde_json::Value>,
) {
    let context = session.context.lock().clone();
    super::client_bridge::approvals::remember(&context, &request);
    let token = request_token(&context, &request);
    prompt.request_id = Some(token.clone());
    let detail = if file_diffs.is_some() || elicitation.is_some() {
        Some(serde_json::json!({
            "requestId": token,
            "fileDiffs": file_diffs,
            "elicitation": elicitation,
        }))
    } else {
        None
    };
    let automatic = super::client_bridge::pending(&context, &request)
        && automatic_bridge_enabled(svc, &context.tab_id);
    let (changed, head_detail, opened) = {
        let mut prompts = PROMPTS.lock();
        if !session.prompts.lock().contains_key(&request) {
            return;
        }
        let mut mux = svc.mux.write();
        let Some(tab) = mux
            .get_tab_mut(&context.tab_id)
            .filter(|tab| bound(tab, &context))
        else {
            return;
        };
        let tab_title = tab.title.clone();
        let kind = if tab.is_chat_backend() {
            kind
        } else {
            PromptKind::Structured
        };
        let queue = prompts.entry(context.tab_id.clone()).or_default();
        queue.retain(|entry| entry.belongs_to(&context));
        let mut newly_inserted = false;
        if let Some(entry) = queue.iter_mut().find(|entry| entry.request == request) {
            entry.prompt = prompt.clone();
            entry.kind = kind;
            entry.detail = detail.clone();
        } else {
            newly_inserted = true;
            queue.push_back(Entry {
                request,
                epoch: context.epoch,
                binding: context.binding_nonce.clone(),
                thread: context.thread_id.clone(),
                prompt: prompt.clone(),
                kind,
                detail: detail.clone(),
                claimed: false,
                notice: None,
                quiet: None,
                told: None,
            });
        }
        let opened = newly_inserted
            .then(|| {
                let identity = PromptIdentity::new(kind, &prompt);
                Opened::new(
                    &context.tab_id,
                    tab_title,
                    token,
                    prompt,
                    identity,
                    detail.as_ref(),
                )
            })
            .flatten();
        let head_detail = queue.front().and_then(|entry| entry.detail.clone());
        (set_visible(tab, queue.front()), head_detail, opened)
    };
    {
        let mut state = session.state.lock();
        if state.pending_prompt_detail != head_detail {
            state.pending_prompt_detail = head_detail;
            drop(state);
            engine::publish_controls(svc, &context.tab_id, session);
        }
    }
    emit_visible(svc, &context.tab_id, changed);
    if let Some(opened) = opened {
        super::prompt_notices::announce(svc, opened, automatic);
    }
    svc.mark_agent_waiting(&context.tab_id);
    auto_confirm_bridge(svc, &context.tab_id);
}

pub fn resolve(svc: &ServiceContext, session: &Session, request: &RpcId) {
    let context = session.context.lock().clone();
    remove(svc, &context, Some(request));
}

pub fn clear(svc: &ServiceContext, context: &RuntimeContext) {
    remove(svc, context, None);
}

/// The turn ended, and with it every question except those of background work.
pub(super) fn expire(svc: &ServiceContext, session: &Session, context: &RuntimeContext) {
    let open: HashSet<RpcId> = {
        let mut prompts = session.prompts.lock();
        prompts.retain(|_, request| request.prompt.is_none() || request.outlives_turn);
        prompts
            .iter()
            .filter(|(_, request)| request.outlives_turn)
            .map(|(id, _)| id.clone())
            .collect()
    };
    if open.is_empty() {
        return clear(svc, context);
    }
    let ended: Vec<RpcId> = PROMPTS
        .lock()
        .get(&context.tab_id)
        .into_iter()
        .flatten()
        .filter(|entry| !open.contains(&entry.request))
        .map(|entry| entry.request.clone())
        .collect();
    for request in &ended {
        remove(svc, context, Some(request));
    }
}

fn bound(tab: &crate::multiplexer::types::Tab, context: &RuntimeContext) -> bool {
    tab.session_binding_nonce.as_deref() == Some(context.binding_nonce.as_str())
        && tab.agent_session_id == context.thread_id
}

fn set_visible(
    tab: &mut crate::multiplexer::types::Tab,
    entry: Option<&Entry>,
) -> Option<(Option<PendingPrompt>, Option<PromptKind>)> {
    let prompt = entry.map(|entry| entry.prompt.clone());
    let kind = entry.map(|entry| entry.kind);
    if tab.pending_prompt == prompt && tab.pending_prompt_kind == kind {
        return None;
    }
    tab.pending_prompt = prompt.clone();
    tab.pending_prompt_kind = kind;
    Some((prompt, kind))
}

fn emit_visible(
    svc: &ServiceContext,
    tab: &str,
    changed: Option<(Option<PendingPrompt>, Option<PromptKind>)>,
) {
    if let Some((prompt, kind)) = changed {
        svc.emit_structured_prompt(tab, prompt.as_ref(), kind.unwrap_or(PromptKind::Structured));
    }
}

fn remove(svc: &ServiceContext, context: &RuntimeContext, request: Option<&RpcId>) {
    super::client_bridge::approvals::forget(context, request);
    let mut notices = Vec::new();
    let (removed_identities, next_detail, changed) = {
        let mut prompts = PROMPTS.lock();
        let Some(queue) = prompts.get_mut(&context.tab_id) else {
            return;
        };
        let before = queue
            .front()
            .filter(|entry| entry.belongs_to(context))
            .map(Entry::identity);
        let mut removed_identities = Vec::new();
        queue.retain(|entry| {
            let matches = entry.belongs_to(context)
                && request.is_none_or(|request| &entry.request == request);
            if matches {
                removed_identities.push(entry.identity());
                notices.extend(entry.notice.clone());
            }
            !matches
        });
        let next = queue.front().filter(|entry| entry.belongs_to(context));
        let next_detail = next.and_then(|entry| entry.detail.clone());
        let changed = if before.is_some() && before != next.map(Entry::identity) {
            let mut mux = svc.mux.write();
            mux.get_tab_mut(&context.tab_id)
                .filter(|tab| bound(tab, context) && tab.prompt_identity() == before)
                .and_then(|tab| set_visible(tab, next))
        } else {
            None
        };
        if queue.is_empty() {
            prompts.remove(&context.tab_id);
        }
        (removed_identities, next_detail, changed)
    };
    if !removed_identities.is_empty() || changed.is_some() {
        if let Some(session) = engine::for_tab(&context.tab_id) {
            let mut state = session.state.lock();
            if state.pending_prompt_detail != next_detail {
                state.pending_prompt_detail = next_detail;
                drop(state);
                engine::publish_controls(svc, &context.tab_id, &session);
            }
        }
        for identity in &removed_identities {
            svc.resolve_prompt_notifications(&context.tab_id, identity);
        }
        for notice in &notices {
            svc.close_runtime_prompt_notice(notice);
        }
        emit_visible(svc, &context.tab_id, changed);
        auto_confirm_bridge(svc, &context.tab_id);
    }
}

fn matching_entry(entry: &Entry, context: &RuntimeContext, expected: &PromptIdentity) -> bool {
    !entry.claimed
        && entry.belongs_to(context)
        && entry.prompt.request_id.as_deref()
            == Some(request_token(context, &entry.request).as_str())
        && entry.identity() == *expected
}

fn current_prompt_matches(
    svc: &ServiceContext,
    tab: &str,
    context: &RuntimeContext,
    expected: &PromptIdentity,
    must_match_displayed: bool,
) -> bool {
    svc.mux.read().get_tab(tab).is_some_and(|tab| {
        tab.session_binding_nonce.as_deref() == Some(context.binding_nonce.as_str())
            && tab.reported_session_binding_nonce.as_deref() == Some(context.binding_nonce.as_str())
            && tab.agent_session_id == context.thread_id
            && (!must_match_displayed || tab.prompt_identity().as_ref() == Some(expected))
    })
}

fn answer(prompt: &PendingPrompt, value: &str) -> Result<PromptAnswer, RuntimeFailure> {
    let answer = if prompt.options.is_empty() {
        PromptAnswer::Text { text: value.into() }
    } else if prompt.multi_select == Some(true) {
        let values = if value.starts_with('[') {
            serde_json::from_str::<Vec<String>>(value)
                .map_err(|error| RuntimeFailure::Refused(error.to_string()))?
        } else {
            let mask = value
                .parse::<u64>()
                .ok()
                .and_then(|value| value.checked_sub(10000))
                .ok_or_else(|| RuntimeFailure::Refused("Invalid prompt selection".into()))?;
            let mut known = 0;
            let mut selected = Vec::new();
            for option in &prompt.options {
                let index = option
                    .value
                    .parse::<u32>()
                    .ok()
                    .and_then(|value| value.checked_sub(1))
                    .filter(|index| *index < 31)
                    .ok_or_else(|| {
                        RuntimeFailure::Refused("Prompt requires native values".into())
                    })?;
                let bit = 1_u64 << index;
                known |= bit;
                if mask & bit != 0 {
                    selected.push(option.value.clone());
                }
            }
            if mask & !known != 0 {
                return Err(RuntimeFailure::Refused("Unknown prompt selection".into()));
            }
            selected
        };
        PromptAnswer::Choice { values }
    } else {
        let option = prompt
            .options
            .iter()
            .find(|option| option.value == value)
            .or_else(|| {
                value
                    .parse::<usize>()
                    .ok()
                    .and_then(|index| index.checked_sub(1))
                    .and_then(|index| prompt.options.get(index))
            })
            .ok_or_else(|| RuntimeFailure::Refused("Unknown prompt option".into()))?;
        PromptAnswer::Choice {
            values: vec![option.value.clone()],
        }
    };
    model::validate_prompt_answer(prompt, &answer)?;
    Ok(answer)
}

fn release_claim(tab: &str, claimed: &Entry) {
    let mut prompts = PROMPTS.lock();
    let entry = prompts.get_mut(tab).and_then(|queue| {
        queue
            .iter_mut()
            .find(|entry| entry.prompt.request_id == claimed.prompt.request_id)
    });
    if let Some(entry) = entry {
        entry.claimed = false;
    }
}

pub async fn respond(
    svc: &ServiceContext,
    tab: &str,
    value: &str,
    expected: Option<&PromptIdentity>,
) -> Option<Result<RespondPromptOutcome, String>> {
    respond_inner(svc, tab, value, expected, false).await
}

pub(crate) fn auto_confirm_bridge(svc: &ServiceContext, tab: &str) {
    if !automatic_bridge_enabled(svc, tab) {
        return;
    }
    let entry = PROMPTS
        .lock()
        .get(tab)
        .and_then(|queue| queue.front())
        .filter(|entry| !entry.claimed)
        .cloned();
    let Some(entry) = entry else {
        return;
    };
    let Some(session) = engine::for_tab(tab) else {
        return;
    };
    let context = session.context.lock().clone();
    if !super::client_bridge::pending(&context, &entry.request) {
        return;
    }
    let identity = entry.identity();
    let owner = svc.clone();
    let tab = tab.to_owned();
    crate::async_runtime::spawn(async move {
        let _ = respond_inner(&owner, &tab, "allow_once", Some(&identity), true).await;
    });
}

/// Requests already waiting on the owner follow a changed permission setting.
pub(super) fn settle_after_policy_change(svc: &ServiceContext, tab: &str) {
    let Some(session) = engine::for_tab(tab) else {
        return;
    };
    let waiting: Vec<(RpcId, PendingPrompt)> = PROMPTS
        .lock()
        .get(tab)
        .map(|queue| {
            queue
                .iter()
                .filter(|entry| !entry.claimed)
                .map(|entry| (entry.request.clone(), entry.prompt.clone()))
                .collect()
        })
        .unwrap_or_default();
    for (request, prompt) in waiting {
        let permission = session
            .prompts
            .lock()
            .get(&request)
            .and_then(|pending| pending.permission.clone());
        super::permission_policy::answer(svc, &session, &request, &prompt, permission.as_ref());
    }
    auto_confirm_bridge(svc, tab);
}

fn automatic_bridge_enabled(svc: &ServiceContext, tab: &str) -> bool {
    svc.mux
        .read()
        .get_tab(tab)
        .is_some_and(|tab| tab.auto_approve || tab.permission_auto_confirm)
}

fn should_handle_prompt_response(
    svc: &ServiceContext,
    tab: &str,
    expected: Option<&PromptIdentity>,
) -> bool {
    if expected.is_some_and(|identity| identity.request_id.is_some()) {
        return true;
    }
    if !super::requested_for_tab(svc, tab) {
        return false;
    }
    if engine::for_tab(tab).is_none()
        && svc
            .mux
            .read()
            .get_tab(tab)
            .is_some_and(|tab| tab.pty_id.is_some())
    {
        return false;
    }
    true
}

async fn respond_inner(
    svc: &ServiceContext,
    tab: &str,
    value: &str,
    expected: Option<&PromptIdentity>,
    automatic_bridge: bool,
) -> Option<Result<RespondPromptOutcome, String>> {
    if !should_handle_prompt_response(svc, tab, expected) {
        return None;
    }
    Some(
        async {
            let Some(session) = engine::for_tab(tab) else {
                return Ok(RespondPromptOutcome::StalePrompt);
            };
            let captured = session.context.lock().clone();
            let explicit_expected = expected.is_some();
            let entry = PROMPTS.lock().get(tab).and_then(|queue| {
                if let Some(expected) = expected {
                    queue
                        .iter()
                        .find(|entry| matching_entry(entry, &captured, expected))
                        .cloned()
                } else {
                    queue.front().cloned()
                }
            });
            let Some(entry) = entry else {
                return Ok(RespondPromptOutcome::StalePrompt);
            };
            let snapshot_identity = entry.identity();
            let expected = expected.unwrap_or(&snapshot_identity);
            if !matching_entry(&entry, &captured, expected)
                || !current_prompt_matches(svc, tab, &captured, expected, !explicit_expected)
            {
                return Ok(RespondPromptOutcome::StalePrompt);
            }
            let questions = super::question_answers::asked(entry.detail.as_ref());
            let value = match &questions {
                Some(questions) => match super::question_answers::reply_for(questions, value) {
                    Some(reply) => reply,
                    None => return Ok(RespondPromptOutcome::InvalidOption),
                },
                None => value.to_owned(),
            };
            let answer = match answer(&entry.prompt, &value) {
                Ok(answer) => answer,
                Err(_) => return Ok(RespondPromptOutcome::InvalidOption),
            };
            // The button this answer equals, so the notification shows what was chosen elsewhere.
            let tapped = match (&questions, &answer) {
                (Some(questions), _) => super::question_answers::tapped(questions, &value),
                (None, PromptAnswer::Choice { values }) if values.len() == 1 => {
                    Some(values[0].clone())
                }
                _ => None,
            };
            let _permit =
                tokio::time::timeout(std::time::Duration::from_secs(30), session.gate.acquire())
                    .await
                    .map_err(|_| "Runtime approval permit deadline")?
                    .map_err(|_| "Runtime stopped")?;
            let current = session.context.lock().clone();
            if automatic_bridge
                && (!automatic_bridge_enabled(svc, tab)
                    || !super::client_bridge::pending(&current, &entry.request))
            {
                return Ok(RespondPromptOutcome::StalePrompt);
            }
            if !matching_entry(&entry, &current, expected)
                || !current_prompt_matches(svc, tab, &current, expected, !explicit_expected)
                || engine::validate_binding(svc, &session).is_err()
                || !session.prompts.lock().contains_key(&entry.request)
            {
                return Ok(RespondPromptOutcome::StalePrompt);
            }
            let process = session
                .process
                .lock()
                .clone()
                .ok_or("Runtime process unavailable")?;
            {
                let mut prompts = PROMPTS.lock();
                let Some(live) = prompts
                    .get_mut(tab)
                    .and_then(|queue| queue.iter_mut().find(|item| item.request == entry.request))
                else {
                    return Ok(RespondPromptOutcome::StalePrompt);
                };
                if !matching_entry(live, &current, expected) {
                    return Ok(RespondPromptOutcome::StalePrompt);
                }
                live.claimed = true;
            }
            let bridged =
                super::client_bridge::answer(svc, &session, &process, &entry.request, &answer)
                    .await
                    .map_err(|error| error.to_string())?;
            if bridged {
                if let Some(tapped) = &tapped {
                    svc.answer_prompt_value(tab, &snapshot_identity, tapped, "tab_respond");
                }
                return Ok(RespondPromptOutcome::Structured);
            }
            log::debug!(
                "[runtime-prompt] tab={tab} epoch={} request={:?} caller=prompt_response",
                captured.epoch,
                entry.request
            );
            let native_question =
                session
                    .prompts
                    .lock()
                    .get(&entry.request)
                    .is_some_and(|pending| {
                        matches!(
                            pending.request.method.as_str(),
                            "question/request" | "item/tool/requestUserInput"
                        ) || ["toolUseId", "toolCallId", "itemId"].iter().any(|key| {
                            pending
                                .request
                                .params
                                .get(*key)
                                .and_then(serde_json::Value::as_str)
                                .is_some_and(|id| !id.is_empty())
                        })
                    });
            let result = engine::run(
                svc,
                &session.provider,
                &session,
                &process,
                RuntimeOperation::Answer {
                    request_id: entry.request.clone(),
                    answer,
                },
            )
            .await;
            if result.is_ok() {
                if let Some(tapped) = &tapped {
                    svc.answer_prompt_value(tab, &snapshot_identity, tapped, "tab_respond");
                }
            }
            if result.is_ok() && entry.kind == PromptKind::Structured && !native_question {
                answered::record(
                    svc,
                    &session,
                    &captured,
                    &entry.request,
                    entry.detail.as_ref(),
                    &value,
                )
                .await
                .map_err(|error| error.to_string())?;
            }
            if !session.prompts.lock().contains_key(&entry.request) {
                remove(svc, &captured, Some(&entry.request));
            }
            if let Err(error) = result {
                if matches!(&error, RuntimeFailure::ReplyRefused { .. }) {
                    // The provider took nothing, so the same request can still be answered.
                    release_claim(tab, &entry);
                    super::prompt_notices::renotify_if_unwatched(svc, tab);
                    return Err(error.to_string());
                }
                session.state.lock().degrade(captured.epoch, &error);
                clear(svc, &captured);
                engine::publish(svc, tab, &session);
                return Err(error.to_string());
            }
            Ok(RespondPromptOutcome::Structured)
        }
        .await,
    )
}

pub fn respond_blocking(
    svc: &ServiceContext,
    tab: &str,
    value: &str,
    expected: Option<&PromptIdentity>,
) -> Option<Result<RespondPromptOutcome, String>> {
    if !should_handle_prompt_response(svc, tab, expected) {
        return None;
    }
    let owner = svc.clone();
    let tab = tab.to_string();
    let value = value.to_string();
    let expected = expected.cloned();
    match super::blocking::task(
        async move { respond(&owner, &tab, &value, expected.as_ref()).await },
    ) {
        Ok(result) => result,
        Err(error) => Some(Err(error)),
    }
}

pub(super) async fn cancel_pending(
    svc: &ServiceContext,
    session: &std::sync::Arc<Session>,
    process: &std::sync::Arc<super::process::Process>,
) -> Result<(), RuntimeFailure> {
    let mut context = session.context.lock().clone();
    let Some(adapter) = session.adapter.lock().clone() else {
        clear(svc, &context);
        return Ok(());
    };
    if context.client_bridges.is_none()
        && adapter
            .agent_runtime()
            .is_none_or(|cap| cap.client_bridges.is_none())
    {
        return Ok(());
    }
    let pending = std::mem::take(&mut *session.prompts.lock());
    let mut errors = Vec::new();
    for (request_id, pending) in pending {
        context.pending_request = Some(pending.request);
        let operation = RuntimeOperation::Answer {
            request_id: request_id.clone(),
            answer: PromptAnswer::Cancel,
        };
        let invocation = session.invocation.lock().clone();
        let plan = codeterm_plugin::provider_account::scope(
            invocation,
            tokio::time::timeout(
                codeterm_plugin::agent_runtime::RUNTIME_HOOK_DEADLINE,
                adapter.runtime_plan(&context, &operation),
            ),
        )
        .await;
        let result = match plan {
            Ok(Ok(codeterm_plugin::agent_runtime::RuntimePlan {
                action:
                    codeterm_plugin::agent_runtime::RuntimeAction::Reply {
                        request_id: id,
                        result,
                    },
                ..
            })) if id == request_id => {
                process
                    .client
                    .reply(
                        &id,
                        match result {
                            codeterm_plugin::agent_runtime::RpcReply::Success { value } => {
                                Ok(value)
                            }
                            codeterm_plugin::agent_runtime::RpcReply::Error { error } => Err(error),
                        },
                    )
                    .await
            }
            _ => Err(RuntimeFailure::Refused(
                "Pending request cancellation was refused".into(),
            )),
        };
        if let Err(error) = result {
            errors.push(error.to_string());
        }
        resolve(svc, session, &request_id);
    }
    clear(svc, &context);
    if errors.is_empty() {
        Ok(())
    } else {
        Err(RuntimeFailure::Refused(errors.join("; ")))
    }
}

mod answered;

#[cfg(test)]
mod tests;
