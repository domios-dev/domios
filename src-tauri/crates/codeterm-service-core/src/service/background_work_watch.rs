use super::tab_chat::file_events::{self, WatchGuard};
use super::ServiceContext;
use crate::service::MuxEmitCause;
use codeterm_types::agent::chat_types::RichMessage;
use parking_lot::Mutex;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Read, Seek, SeekFrom},
    path::Path,
    sync::{mpsc, OnceLock},
};
struct Watch {
    identity: (String, String),
    _watcher: Option<WatchGuard>,
}
fn watches() -> &'static Mutex<HashMap<String, Watch>> {
    static WATCHES: OnceLock<Mutex<HashMap<String, Watch>>> = OnceLock::new();
    WATCHES.get_or_init(Mutex::default)
}
pub(crate) fn cancel(svc: &ServiceContext, tab: &str) {
    super::agent_runtime::capacity_retry::transcript::retire(svc, tab);
    super::background_work::clear_tab_labels(tab);
    let old = { watches().lock().remove(tab) };
    drop(old);
}
pub(crate) fn ensure(svc: &ServiceContext, tab: &str) {
    let target = {
        let mux = svc.mux.read();
        mux.get_tab(tab).and_then(|tab| {
            let is_chat_backend = matches!(
                tab.backing,
                crate::multiplexer::types::TabBacking::ChatBackend { .. }
            );
            Some((
                tab.agent_type.clone()?,
                tab.cwd.clone()?,
                tab.agent_session_id.clone()?,
                tab.session_binding_nonce.clone()?,
                is_chat_backend,
            ))
        })
    };
    let Some((provider, cwd, session, nonce, is_chat_backend)) = target else {
        cancel(svc, tab);
        return;
    };
    let supported = svc
        .agent_registry
        .with_provider(&provider, |provider| {
            if is_chat_backend {
                provider.tracks_background_work()
            } else {
                provider.supports_chat_ui()
            }
        })
        .unwrap_or(false);
    if !supported {
        log::debug!("[provider-access] no session capability tab={tab}");
        cancel(svc, tab);
        return;
    }
    let queue = svc.pending_delivery_payloads.user_sends.tab(tab);
    let old = {
        let mut watches = watches().lock();
        if queue.revoked.load(std::sync::atomic::Ordering::Acquire)
            || watches
                .get(tab)
                .is_some_and(|watch| watch.identity == (session.clone(), nonce.clone()))
        {
            return;
        }
        watches.insert(
            tab.into(),
            Watch {
                identity: (session.clone(), nonce.clone()),
                _watcher: None,
            },
        )
    };
    drop(old);
    mark_unavailable(svc, tab, &session, &nonce);
    let svc = svc.clone();
    let tab = tab.to_string();
    if let Err(error) = std::thread::Builder::new()
        .name("background-transcript-watch".into())
        .spawn(move || {
            let Ok(invocation) = super::provider_accounts::for_tab(&svc, &tab) else {
                return;
            };
            codeterm_plugin::provider_account::with_context(invocation, || {
                let path = svc
                    .agent_registry
                    .with_provider(&provider, |provider| {
                        provider.session_jsonl_path(&cwd, &session)
                    })
                    .flatten();
                let Some(path) = path else {
                    return;
                };
                let (tx, rx) = mpsc::sync_channel(1);
                let Ok(watcher) = file_events::watch(&path, tx.clone()) else {
                    return;
                };
                {
                    let mut watches = watches().lock();
                    let Some(entry) = watches
                        .get_mut(&tab)
                        .filter(|watch| watch.identity == (session.clone(), nonce.clone()))
                    else {
                        return;
                    };
                    if !is_chat_backend {
                        super::agent_runtime::capacity_retry::transcript::register(
                            &svc, &tab, &session, &nonce, &path,
                        );
                    }
                    entry._watcher = Some(watcher);
                }
                let _ = tx.try_send(());
                drop(tx);
                let mut offset = 0;
                let mut incomplete_history = false;
                while rx.recv().is_ok() {
                    let current = svc
                        .mux
                        .read()
                        .get_tab(&tab)
                        .filter(|tab| {
                            tab.agent_session_id.as_deref() == Some(&session)
                                && tab.session_binding_nonce.as_deref() == Some(&nonce)
                        })
                        .map(|tab| {
                            (
                                tab.fork_source_session_id.is_some(),
                                tab.provider_signals.background.history_initialized,
                            )
                        });
                    let Some((fork, initialized)) = current else {
                        break;
                    };
                    match read(&svc, &provider, &path, offset) {
                        Ok((mut records, end, incomplete, partial)) => {
                            records.retain(|row| {
                                row.provider_session_id
                                    .as_deref()
                                    .is_none_or(|id| id == session)
                                    && (!fork
                                        || row.provider_session_id.as_deref() == Some(&session))
                            });
                            if incomplete {
                                mark_unavailable(&svc, &tab, &session, &nonce);
                            }
                            super::background_work::apply_observed(
                                &svc,
                                &tab,
                                &session,
                                &nonce,
                                &records,
                                initialized && !incomplete,
                            );
                            if !is_chat_backend {
                                super::provider_signals::apply(
                                    &svc, &tab, &session, &nonce, &records,
                                );
                                if !incomplete {
                                    super::agent_runtime::capacity_retry::transcript::observe(
                                        &svc, &tab, &session, &nonce, &records,
                                    );
                                }
                                if let Some(context) = records
                                    .iter()
                                    .rev()
                                    .find_map(|record| record.context_usage.as_ref())
                                {
                                    crate::service::context_feed::apply_snapshot(
                                        &svc,
                                        &tab,
                                        &session,
                                        Some(&nonce),
                                        Some(context),
                                    );
                                }
                            }
                            offset = end;
                            incomplete_history |= incomplete;
                            if !partial {
                                set_initialized(&svc, &tab, &session, &nonce, !incomplete_history);
                            }
                        }
                        Err(_) => {
                            mark_unavailable(&svc, &tab, &session, &nonce);
                        }
                    }
                }
            });
        })
    {
        log::warn!("[background-work] watcher could not start: {error}");
    }
}
fn set_initialized(svc: &ServiceContext, id: &str, session: &str, nonce: &str, complete: bool) {
    let changed = {
        let mut mux = svc.mux.write();
        let Some(tab) = mux.get_tab_mut(id).filter(|tab| {
            tab.agent_session_id.as_deref() == Some(session)
                && tab.session_binding_nonce.as_deref() == Some(nonce)
        }) else {
            return;
        };
        let before = tab.provider_signals.background.clone();
        tab.provider_signals.background.history_initialized = true;
        tab.provider_signals.background.history_incomplete = !complete;
        before != tab.provider_signals.background
    };
    if changed {
        svc.emit_state_changed(MuxEmitCause::BackgroundWork);
        super::provider_update::background_work_changed(svc, id);
    }
}
fn read(
    svc: &ServiceContext,
    provider: &str,
    path: &Path,
    offset: u64,
) -> std::io::Result<(Vec<RichMessage>, u64, bool, bool)> {
    read_file(path, offset, |value| {
        svc.agent_registry
            .with_provider(provider, |provider| RichMessage {
                provider_session_id: value
                    .get("sessionId")
                    .or_else(|| value.get("session_id"))
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
                role: value
                    .get("type")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                uuid: value
                    .get("uuid")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
                provider_observations: provider.parse_session_observations(value),
                background_work: provider.parse_background_work(value),
                background_tool_calls: provider.parse_background_tool_calls(value),
                context_usage: provider.parse_context_usage(value),
                ..Default::default()
            })
    })
}
fn read_file(
    path: &Path,
    offset: u64,
    decode: impl Fn(&serde_json::Value) -> Option<RichMessage>,
) -> std::io::Result<(Vec<RichMessage>, u64, bool, bool)> {
    const BOUND: u64 = 8 * 1024 * 1024;
    let mut file = std::fs::File::open(path)?;
    let total = file.metadata()?.len();
    let start = if offset > total { 0 } else { offset };
    let mut incomplete = offset > total || total.saturating_sub(start) > BOUND;
    let start = if incomplete {
        codeterm_plugin::jsonl_window::tail_window_start(path, total, BOUND)
    } else {
        start
    };
    file.seek(SeekFrom::Start(start))?;
    let mut reader = BufReader::new(file.take(BOUND.min(total.saturating_sub(start))));
    let mut records = Vec::new();
    let mut end = start;
    loop {
        let mut line = String::new();
        let count = reader.read_line(&mut line)?;
        if count == 0 || !line.ends_with('\n') {
            break;
        }
        end += count as u64;
        let Ok(value) = serde_json::from_str(&line) else {
            incomplete = true;
            continue;
        };
        if let Some(mut record) = decode(&value) {
            record.record_start = Some(end - count as u64);
            if record.role == "user"
                || record.provider_observations.is_some()
                || !record.background_work.is_empty()
                || !record.background_tool_calls.is_empty()
                || record.context_usage.is_some()
            {
                records.push(record);
            }
        }
    }
    Ok((records, end, incomplete, end < total))
}

fn mark_unavailable(svc: &ServiceContext, id: &str, session: &str, nonce: &str) {
    let changed = {
        let mut mux = svc.mux.write();
        let Some(tab) = mux.get_tab_mut(id).filter(|tab| {
            tab.agent_session_id.as_deref() == Some(session)
                && tab.session_binding_nonce.as_deref() == Some(nonce)
        }) else {
            return;
        };
        let before = tab.provider_signals.background.clone();
        tab.provider_signals.background.invalidate();
        tab.provider_signals.background.history_initialized = false;
        before != tab.provider_signals.background
    };
    if changed {
        svc.emit_state_changed(MuxEmitCause::BackgroundWork);
        super::provider_update::background_work_changed(svc, id);
    }
}

#[cfg(test)]
mod tests;
