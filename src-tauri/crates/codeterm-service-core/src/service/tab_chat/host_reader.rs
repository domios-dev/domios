//! Blocking source adoption for the one-list command surface. Reads never start a runtime.
use super::{host_pty_transcript as host, snapshot_source, ChatMsg};
use crate::{
    multiplexer::types::{Tab, TabBacking},
    service::{
        agent_runtime::{engine, transport},
        ServiceContext,
    },
};
use codeterm_types::host_transcript::*;

mod disk;
#[cfg(test)]
mod tests;

pub(crate) fn clear(svc: &ServiceContext, tab: &str) {
    disk::clear(svc, tab);
    host::clear(svc, tab);
    super::host_visits::clear(svc, tab);
}

struct Target {
    tab: Tab,
    provider: Option<String>,
    session: String,
    nonce: Option<String>,
    key: String,
    runtime: bool,
}

impl Target {
    fn capture(svc: &ServiceContext, tab: &str) -> Result<Self, String> {
        svc.require_public_transcript_tab(tab)?;
        let target = svc
            .mux
            .read()
            .get_tab(tab)
            .cloned()
            .ok_or("Tab not found")?;
        let runtime = snapshot_source::runtime_backing_provider(svc, &target).is_some();
        let effective = snapshot_source::effective_tab_provider_session(&target);
        let provider = effective
            .as_ref()
            .map(|(provider, _)| provider.clone())
            .or_else(|| target.agent_type.clone());
        let session = effective.map(|(_, session)| session).unwrap_or_default();
        let nonce = target.session_binding_nonce.clone();
        let archives: Vec<_> = target
            .context_epoch_archives
            .iter()
            .map(|archive| {
                (
                    &archive.provider,
                    &archive.session_id,
                    &archive.cwd,
                    &archive.boundary,
                    &archive.visit,
                    archive.empty,
                )
            })
            .collect();
        let key = serde_json::to_string(&(
            &provider,
            &session,
            &nonce,
            &target.cwd,
            &target.restorable_launch.account_id,
            &target.restorable_launch.account_namespace,
            &target.restorable_launch.session_store,
            &target.fork_source_session_id,
            &archives,
            crate::service::agent_runtime::launch_profile::of_tab(&target),
        ))
        .map_err(|error| error.to_string())?;
        drop(archives);
        Ok(Self {
            tab: target,
            provider,
            session,
            nonce,
            key,
            runtime,
        })
    }
    fn validate(&self, svc: &ServiceContext) -> Result<(), String> {
        let mux = svc.mux.read();
        if !mux.get_tab(&self.tab.id).is_some_and(|current| {
            crate::service::messenger::switch_handoff::same_binding(&self.tab, current)
                && current.restorable_launch.session_store
                    == self.tab.restorable_launch.session_store
                && current.fork_source_session_id == self.tab.fork_source_session_id
                && current.context_epoch_archives == self.tab.context_epoch_archives
                && crate::service::agent_runtime::launch_profile::of_tab(current)
                    == crate::service::agent_runtime::launch_profile::of_tab(&self.tab)
        }) {
            return Err("Transcript binding changed during source read".into());
        }
        Ok(())
    }
}

fn cached_runtime(svc: &ServiceContext, tab: &str) -> bool {
    engine::for_tab(tab).is_some_and(|session| engine::validate_binding(svc, &session).is_ok())
}

fn has_history(target: &Target) -> bool {
    !target.tab.context_epoch_archives.is_empty()
        || target
            .tab
            .fork_source_session_id
            .as_deref()
            .is_some_and(|session| !session.is_empty() && session != target.session)
}

pub fn read(
    svc: &ServiceContext,
    tab: &str,
    lease: &str,
    follow: bool,
    known: Option<&HostTranscriptCut>,
) -> Result<HostTranscriptRead, String> {
    read_with_pending(svc, tab, lease, follow, known).map(|(read, _)| read)
}

/// Readiness belongs to the captured response cut, not a later observation of the runtime.
pub fn read_with_pending(
    svc: &ServiceContext,
    tab: &str,
    lease: &str,
    follow: bool,
    known: Option<&HostTranscriptCut>,
) -> Result<(HostTranscriptRead, bool), String> {
    let target = Target::capture(svc, tab)?;
    if target.session.is_empty() {
        bootstrap(svc, &target, HostTranscriptOlder::Complete)?;
        return host::reader::read(svc, tab, "", target.nonce.as_deref(), None)?
            .map(|read| (read, true))
            .ok_or("Unbound transcript owner is unavailable".into());
    }
    if target
        .provider
        .as_deref()
        .is_none_or(|provider| svc.agent_registry.provider_arc(provider).is_none())
    {
        return Ok((
            unavailable(
                HostTranscriptSourceUnavailable::ProviderRemoved,
                format!(
                    "Transcript provider '{}' is no longer installed",
                    target.provider.as_deref().unwrap_or("unknown")
                ),
            ),
            false,
        ));
    }
    let scope = match super::reader_scope::ReaderScope::for_tab(
        svc,
        &target.tab,
        target.provider.as_deref().unwrap_or_default(),
    ) {
        Ok(scope) => scope,
        Err(error) => {
            return Ok((
                unavailable(HostTranscriptSourceUnavailable::Unreadable, error),
                false,
            ))
        }
    };
    let mut pending = false;
    let read = scope.run(|| read_bound(svc, tab, lease, follow, known, target, &mut pending))?;
    Ok((read, pending))
}

fn read_bound(
    svc: &ServiceContext,
    tab: &str,
    lease: &str,
    follow: bool,
    known: Option<&HostTranscriptCut>,
    target: Target,
    pending: &mut bool,
) -> Result<HostTranscriptRead, String> {
    if target.runtime && cached_runtime(svc, tab) {
        return transport::host_read_with_pending(svc, tab, known).map(|(read, waiting)| {
            *pending = waiting;
            read
        });
    }
    if target.runtime {
        let seeded = disk::seed(svc, &target);
        target.validate(svc)?;
        if cached_runtime(svc, tab) {
            return transport::host_read_with_pending(svc, tab, known).map(|(read, waiting)| {
                *pending = waiting;
                read
            });
        }
        return match seeded {
            Ok(true) => finish_owned(svc, &target, known),
            Ok(false) => Ok(unavailable(
                HostTranscriptSourceUnavailable::Missing,
                "The bound session's transcript file is missing".into(),
            )),
            Err(error) => Ok(unavailable(
                HostTranscriptSourceUnavailable::Unreadable,
                error,
            )),
        };
    } else if let Some(provider_id) = target
        .provider
        .as_deref()
        .filter(|_| !target.session.is_empty())
    {
        let adapter = svc
            .agent_registry
            .provider_arc(provider_id)
            .ok_or("Transcript provider is unavailable")?;
        if crate::service::structured_endpoint_sse(tab).is_some() {
            let cut = host::cut(svc, tab);
            let rows = match crate::service::structured_prompt::read_snapshot(svc, tab) {
                Ok(rows) => rows,
                Err(error) => {
                    target.validate(svc)?;
                    return Ok(unavailable(
                        HostTranscriptSourceUnavailable::Unreadable,
                        error,
                    ));
                }
            };
            target.validate(svc)?;
            host::seed_structured(
                svc,
                tab,
                &target.session,
                target.nonce.as_deref(),
                &rows,
                None,
                HostTranscriptOlder::Lost,
                &cut,
            )?;
        } else if let TabBacking::ChatBackend {
            plugin_id,
            session_id,
        } = &target.tab.backing
        {
            let cut = host::cut(svc, tab);
            let path = super::chatbackend_history::session_path(plugin_id, session_id);
            let window = match super::chatbackend_history::read_tail(&path) {
                Ok(window) => window,
                Err(error) => {
                    target.validate(svc)?;
                    return Ok(unavailable(
                        if error.kind() == std::io::ErrorKind::NotFound {
                            HostTranscriptSourceUnavailable::Missing
                        } else {
                            HostTranscriptSourceUnavailable::Unreadable
                        },
                        error.to_string(),
                    ));
                }
            };
            let older = if window.start_offset == 0 {
                HostTranscriptOlder::Complete
            } else {
                HostTranscriptOlder::Lost
            };
            target.validate(svc)?;
            host::seed_structured(
                svc,
                tab,
                &target.session,
                target.nonce.as_deref(),
                &window.messages,
                None,
                older,
                &cut,
            )?;
        } else if adapter.uses_structured_chat() {
            let cut = host::cut(svc, tab);
            let delta = adapter.read_structured_chat(
                target.tab.cwd.as_deref().unwrap_or_default(),
                &target.session,
                None,
            );
            target.validate(svc)?;
            let rows = match structured_rows(svc, &target, delta.messages) {
                Ok(rows) => rows,
                Err(error) => {
                    return Ok(unavailable(
                        HostTranscriptSourceUnavailable::Unreadable,
                        error,
                    ))
                }
            };
            host::seed_structured(
                svc,
                tab,
                &target.session,
                target.nonce.as_deref(),
                &rows,
                delta.cursor.as_deref(),
                HostTranscriptOlder::Complete,
                &cut,
            )?;
            if let Some(nonce) = target.nonce.as_deref() {
                crate::service::provider_signals_apply_structured(
                    svc,
                    tab,
                    &target.session,
                    nonce,
                    &delta.observations,
                );
            }
            if follow
                && !svc.chat_registry.acquire_current(
                    svc,
                    &target.tab,
                    &target.session,
                    target.nonce.as_deref(),
                    lease,
                )
            {
                let sink = super::structured_sink::make_sink(
                    svc.lifecycle_journal.clone(),
                    svc,
                    svc.mux.clone(),
                    Some(target.session.clone()),
                    target.nonce.clone(),
                    Some(svc.chat_send_ledger.clone()),
                );
                let handle = super::spawn_structured_poller(
                    super::StructuredPollConfig {
                        tab_id: tab.into(),
                        provider_id: provider_id.into(),
                        cwd: target.tab.cwd.clone().unwrap_or_default(),
                        session_id: target.session.clone(),
                        start_cursor: delta.cursor,
                        poll_interval: super::live_chat_poll_interval(),
                    },
                    svc.agent_registry.clone(),
                    sink,
                );
                svc.chat_registry.insert_current(
                    svc,
                    &target.tab,
                    target.session.clone(),
                    target.nonce.clone(),
                    lease.into(),
                    handle,
                );
            }
        } else {
            let path = match path(svc, &target) {
                Ok(path) => path,
                Err(error) => {
                    target.validate(svc)?;
                    return Ok(unavailable(
                        HostTranscriptSourceUnavailable::Unreadable,
                        error,
                    ));
                }
            };
            if let Some(path) = path.as_ref() {
                svc.chat_registry
                    .bind_current(svc, &target.tab, &target.session, path)?;
            }
            if let Some(path) = path.as_ref().filter(|path| path.is_file()) {
                if let Err(error) = super::resume::host_page(
                    svc,
                    tab,
                    provider_id,
                    &target.session,
                    target.nonce.as_deref(),
                    path,
                    None,
                ) {
                    target.validate(svc)?;
                    return Ok(unavailable(
                        HostTranscriptSourceUnavailable::Unreadable,
                        error,
                    ));
                }
                target.validate(svc)?;
                if follow {
                    let through = host::reader::boundary(
                        svc,
                        tab,
                        &target.session,
                        target.nonce.as_deref(),
                        None,
                    )
                    .map_or(0, |(_, _, through)| through);
                    follow_file(svc, &target, lease, through, path)?;
                }
            } else {
                if follow
                    && !svc.chat_registry.acquire_current(
                        svc,
                        &target.tab,
                        &target.session,
                        target.nonce.as_deref(),
                        lease,
                    )
                {
                    let sink = flatten(svc, &target);
                    super::spawn_store_watch(
                        super::StoreWatchConfig {
                            tab_id: tab.into(),
                            provider_id: provider_id.into(),
                            cwd: target.tab.cwd.clone().unwrap_or_default(),
                            session_id: target.session.clone(),
                            session_binding_nonce: target.nonce.clone(),
                            poll_interval: super::store_watch::PENDING_STORE_WATCH_POLL_INTERVAL,
                        },
                        svc.agent_registry.clone(),
                        svc.chat_registry.clone(),
                        sink,
                    )
                    .register_current(svc, &target.tab, lease.into());
                }
                target.validate(svc)?;
                return Ok(unavailable(
                    if path.is_none() {
                        HostTranscriptSourceUnavailable::NoSource
                    } else {
                        HostTranscriptSourceUnavailable::Missing
                    },
                    format!(
                        "Provider '{provider_id}' has no readable transcript for session '{}'",
                        target.session
                    ),
                ));
            }
        }
    } else {
        bootstrap(svc, &target, HostTranscriptOlder::Complete)?;
    }
    target.validate(svc)?;
    finish_owned(svc, &target, known)
}

fn unavailable(reason: HostTranscriptSourceUnavailable, detail: String) -> HostTranscriptRead {
    HostTranscriptRead::Unavailable {
        reason,
        detail: Some(detail),
    }
}

fn structured_rows(
    svc: &ServiceContext,
    target: &Target,
    mut rows: Vec<ChatMsg>,
) -> Result<Vec<ChatMsg>, String> {
    for row in &mut rows {
        if row.source_record.is_none() && !row.id.is_empty() {
            row.source_record = Some(codeterm_types::agent::delivery::SourceRecord::Structured {
                thread_id: row
                    .inherited_from_session_id
                    .clone()
                    .unwrap_or_else(|| target.session.clone()),
                item_id: row
                    .runtime_source_item_id
                    .clone()
                    .unwrap_or_else(|| row.id.clone()),
            });
        }
    }
    if target.tab.context_epoch_archives.is_empty() {
        Ok(rows)
    } else {
        super::session_segments::current_visit_prefix(svc, &target.tab, rows, 0)
    }
}

fn finish_owned(
    svc: &ServiceContext,
    target: &Target,
    known: Option<&HostTranscriptCut>,
) -> Result<HostTranscriptRead, String> {
    let read = host::reader::read(
        svc,
        &target.tab.id,
        &target.session,
        target.nonce.as_deref(),
        known,
    )?
    .ok_or("Transcript owner was replaced during attachment")?;
    let HostTranscriptRead::Page { mut page } = read else {
        return Ok(read);
    };
    if page.older != HostTranscriptOlder::Complete {
        return Ok(HostTranscriptRead::Page { page });
    }
    for _ in 0..3 {
        let cut = host::reader::current_cut(
            svc,
            &target.tab.id,
            &target.session,
            target.nonce.as_deref(),
        )
        .ok_or("Transcript owner changed")?;
        let history = history(svc, target, &cut, None)?;
        let HostTranscriptPageResult::Page { page: historical } = history else {
            return Err("Visit history is unavailable for this source cut".into());
        };
        let HostTranscriptRead::Page { page: current } = host::reader::read(
            svc,
            &target.tab.id,
            &target.session,
            target.nonce.as_deref(),
            None,
        )?
        .ok_or("Transcript owner changed")?
        else {
            return Err("Expected an owning page".into());
        };
        if current.epoch != historical.epoch || current.revision != historical.revision {
            continue;
        }
        page = current;
        if historical.rows.is_empty() {
            page.older = historical.older;
        } else if page.rows.is_empty() {
            page = historical;
        } else if page.rows.len().saturating_add(historical.rows.len()) <= 200 {
            let bytes =
                page.rows
                    .iter()
                    .chain(&historical.rows)
                    .try_fold(0usize, |bytes, row| {
                        super::host_page_edge::row_bytes(row).map(|size| bytes.saturating_add(size))
                    })?;
            if bytes <= 1024 * 1024 {
                let mut rows = historical.rows;
                rows.append(&mut page.rows);
                page.rows = rows;
                page.start = historical.start;
                page.older = historical.older;
            } else {
                page.older = HostTranscriptOlder::Available;
            }
        } else {
            page.older = HostTranscriptOlder::Available;
        }
        return Ok(HostTranscriptRead::Page { page });
    }
    Err("Transcript changed during three bounded visit reads".into())
}

fn history(
    svc: &ServiceContext,
    target: &Target,
    cut: &HostTranscriptCut,
    requested: Option<&HostTranscriptTarget>,
) -> Result<HostTranscriptPageResult, String> {
    let floor = if target.runtime { -(1_i64 << 40) } else { 0 };
    let current = || {
        target
            .validate(svc)
            .ok()
            .filter(|_| !cached_runtime(svc, &target.tab.id))
            .and_then(|_| {
                host::reader::current_cut(
                    svc,
                    &target.tab.id,
                    &target.session,
                    target.nonce.as_deref(),
                )
            })
    };
    let commit = |rows: &[ChatMsg], removals: &[String], epoch: &str| {
        host::commit_history(
            svc,
            &target.tab.id,
            &target.session,
            target.nonce.as_deref(),
            epoch,
            rows,
            removals,
            super::host_visits::MIN_SEQUENCE..floor,
        )
    };
    match requested {
        Some(requested) => {
            super::host_visits::page(svc, &target.tab.id, cut, requested, floor, current, commit)
        }
        None => super::host_visits::tail(svc, &target.tab.id, cut, floor, current, commit),
    }
}

fn path(svc: &ServiceContext, target: &Target) -> Result<Option<std::path::PathBuf>, String> {
    let Some(provider) = target.provider.as_deref() else {
        return Ok(None);
    };
    let adapter = svc
        .agent_registry
        .provider_arc(provider)
        .ok_or("Transcript provider unavailable")?;
    let invocation = crate::service::provider_accounts::recorded_invocation(
        svc,
        provider,
        target.tab.restorable_launch.account_id.as_deref(),
        target.tab.restorable_launch.account_namespace.as_deref(),
    )?;
    Ok(codeterm_plugin::provider_account::with_context(
        invocation,
        || {
            adapter.session_jsonl_path(
                target.tab.cwd.as_deref().unwrap_or_default(),
                &target.session,
            )
        },
    ))
}

fn bootstrap(
    svc: &ServiceContext,
    target: &Target,
    older: HostTranscriptOlder,
) -> Result<(), String> {
    if host::reader::current_cut(
        svc,
        &target.tab.id,
        &target.session,
        target.nonce.as_deref(),
    )
    .is_some()
    {
        return Ok(());
    }
    let cut = host::cut(svc, &target.tab.id);
    host::reader::seed_rows(
        svc,
        &target.tab.id,
        &target.session,
        target.nonce.as_deref(),
        &format!(
            "unbound:{}:{}",
            target.tab.id,
            target.nonce.as_deref().unwrap_or("")
        ),
        Vec::new(),
        older,
        &cut,
    )?;
    Ok(())
}

fn flatten(svc: &ServiceContext, target: &Target) -> std::sync::Arc<dyn super::tailer::DeltaSink> {
    super::structured_sink::make_flatten_sink(
        svc.lifecycle_journal.clone(),
        svc,
        svc.mux.clone(),
        0,
        Some(target.session.clone()),
        target.nonce.clone(),
        Some(svc.chat_send_ledger.clone()),
    )
}

fn follow_file(
    svc: &ServiceContext,
    target: &Target,
    lease: &str,
    through: u64,
    path: &std::path::Path,
) -> Result<(), String> {
    let source = svc
        .chat_registry
        .bind_current(svc, &target.tab, &target.session, path)?;
    if svc.chat_registry.acquire_current(
        svc,
        &target.tab,
        &target.session,
        target.nonce.as_deref(),
        lease,
    ) {
        return Ok(());
    }
    let handle = super::tailer::spawn_sourced_tailer(
        super::TailConfig {
            tab_id: target.tab.id.clone(),
            provider_id: target.provider.clone().unwrap_or_default(),
            cwd: target.tab.cwd.clone().unwrap_or_default(),
            session_id: target.session.clone(),
            start_offset: through,
        },
        Some(source),
        svc.agent_registry.clone(),
        flatten(svc, target),
    );
    svc.chat_registry.insert_current(
        svc,
        &target.tab,
        target.session.clone(),
        target.nonce.clone(),
        lease.into(),
        handle,
    );
    Ok(())
}

pub fn page(
    svc: &ServiceContext,
    tab: &str,
    epoch: &str,
    target: &HostTranscriptTarget,
) -> Result<HostTranscriptPageResult, String> {
    let binding = Target::capture(svc, tab)?;
    if binding.session.is_empty() {
        bootstrap(svc, &binding, HostTranscriptOlder::Complete)?;
        return match host::reader::read(svc, tab, "", binding.nonce.as_deref(), None)? {
            Some(HostTranscriptRead::Page { page }) if page.epoch == epoch => {
                Ok(HostTranscriptPageResult::Page { page })
            }
            _ => Ok(HostTranscriptPageResult::Unavailable {
                reason: HostTranscriptUnavailable::EpochChanged,
            }),
        };
    }
    if binding
        .provider
        .as_deref()
        .is_none_or(|provider| svc.agent_registry.provider_arc(provider).is_none())
    {
        return Ok(HostTranscriptPageResult::SourceUnavailable {
            reason: HostTranscriptSourceUnavailable::ProviderRemoved,
            detail: Some(format!(
                "Transcript provider '{}' is no longer installed",
                binding.provider.as_deref().unwrap_or("unknown")
            )),
        });
    }
    let scope = match super::reader_scope::ReaderScope::for_tab(
        svc,
        &binding.tab,
        binding.provider.as_deref().unwrap_or_default(),
    ) {
        Ok(scope) => scope,
        Err(error) => {
            return Ok(HostTranscriptPageResult::SourceUnavailable {
                reason: HostTranscriptSourceUnavailable::Unreadable,
                detail: Some(error),
            })
        }
    };
    let result = scope.run(|| page_bound(svc, tab, epoch, target, binding))?;
    if matches!(
        result,
        HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::EpochChanged
        }
    ) {
        let current = Target::capture(svc, tab).ok().and_then(|current| {
            if current.runtime {
                if let Some(cut) = transport::host_current_cut(svc, tab) {
                    return Some(cut);
                }
            }
            host::reader::current_cut(svc, tab, &current.session, current.nonce.as_deref())
        });
        return Ok(super::host_visits::changed_scope(epoch, current.as_ref()));
    }
    Ok(result)
}

fn page_bound(
    svc: &ServiceContext,
    tab: &str,
    epoch: &str,
    target: &HostTranscriptTarget,
    binding: Target,
) -> Result<HostTranscriptPageResult, String> {
    if binding.runtime && cached_runtime(svc, tab) {
        return transport::host_page_at(svc, tab, epoch, target);
    }
    if binding.runtime {
        let mut page = match disk::page(svc, &binding, epoch, target) {
            Ok(page) => page,
            Err(error) => {
                binding.validate(svc)?;
                if host::reader::current_cut(svc, tab, &binding.session, binding.nonce.as_deref())
                    .is_none_or(|current| current.epoch != epoch)
                {
                    return Ok(HostTranscriptPageResult::Unavailable {
                        reason: HostTranscriptUnavailable::EpochChanged,
                    });
                }
                if host::is_canonical_call_unavailable(&error) {
                    return Ok(HostTranscriptPageResult::Unavailable {
                        reason: HostTranscriptUnavailable::HistoryUnavailable,
                    });
                }
                return Ok(HostTranscriptPageResult::SourceUnavailable {
                    reason: HostTranscriptSourceUnavailable::Unreadable,
                    detail: Some(error),
                });
            }
        };
        let Some(cut) =
            host::reader::current_cut(svc, tab, &binding.session, binding.nonce.as_deref())
                .filter(|cut| cut.epoch == epoch)
        else {
            return Ok(HostTranscriptPageResult::Unavailable {
                reason: HostTranscriptUnavailable::EpochChanged,
            });
        };
        if matches!(&page, HostTranscriptPageResult::Page { page } if page.rows.is_empty() && page.older == HostTranscriptOlder::Lost && matches!(target, HostTranscriptTarget::Before { .. }))
        {
            return Ok(HostTranscriptPageResult::Unavailable {
                reason: HostTranscriptUnavailable::HistoryUnavailable,
            });
        }
        if matches!(&page, HostTranscriptPageResult::Page { page } if page.rows.is_empty() && page.older == HostTranscriptOlder::Complete && matches!(target, HostTranscriptTarget::Before { .. }))
        {
            return history(svc, &binding, &cut, None);
        }
        if matches!(
            &page,
            HostTranscriptPageResult::Unavailable {
                reason: HostTranscriptUnavailable::NotFound
                    | HostTranscriptUnavailable::HistoryUnavailable
            }
        ) && super::host_visits::owns_id(
            svc,
            tab,
            epoch,
            match target {
                HostTranscriptTarget::Before { id }
                | HostTranscriptTarget::After { id }
                | HostTranscriptTarget::Around { id } => id,
            },
        ) {
            return history(svc, &binding, &cut, Some(target));
        }
        if let HostTranscriptPageResult::Page { page } = &mut page {
            if page.older == HostTranscriptOlder::Complete && has_history(&binding) {
                page.older = HostTranscriptOlder::Available;
            }
        }
        return Ok(page);
    }
    let adapter = binding
        .provider
        .as_deref()
        .and_then(|provider| svc.agent_registry.provider_arc(provider))
        .ok_or("Transcript provider was replaced")?;
    if !adapter.uses_structured_chat() && crate::service::structured_endpoint_sse(tab).is_none() {
        let backend = matches!(binding.tab.backing, TabBacking::ChatBackend { .. });
        let source_path = match &binding.tab.backing {
            TabBacking::ChatBackend {
                plugin_id,
                session_id,
            } => Some(super::chatbackend_history::session_path(
                plugin_id, session_id,
            )),
            _ => match path(svc, &binding) {
                Ok(path) => path,
                Err(error) => {
                    binding.validate(svc)?;
                    return Ok(HostTranscriptPageResult::SourceUnavailable {
                        reason: HostTranscriptSourceUnavailable::Unreadable,
                        detail: Some(error),
                    });
                }
            },
        };
        let Some(source_path) = source_path else {
            return Ok(HostTranscriptPageResult::SourceUnavailable {
                reason: HostTranscriptSourceUnavailable::NoSource,
                detail: Some("The provider has no transcript source for this session".into()),
            });
        };
        let source = if !backend {
            Some(svc.chat_registry.bind_current(
                svc,
                &binding.tab,
                &binding.session,
                &source_path,
            )?)
        } else {
            None
        };
        if let Err(error) = std::fs::metadata(&source_path) {
            return Ok(HostTranscriptPageResult::SourceUnavailable {
                reason: if error.kind() == std::io::ErrorKind::NotFound {
                    HostTranscriptSourceUnavailable::Missing
                } else {
                    HostTranscriptSourceUnavailable::Unreadable
                },
                detail: Some(error.to_string()),
            });
        }
        if let Some(source) = source {
            let through =
                host::reader::boundary(svc, tab, &binding.session, binding.nonce.as_deref(), None)
                    .map_or(0, |(_, _, through)| through);
            let observed = source.observe(&binding.session, &source_path, None, through);
            let super::registry::SourceObservation::Present {
                incarnation: Some(incarnation),
                restart: false,
            } = observed
            else {
                host::reader::invalidate_at_epoch(
                    svc,
                    tab,
                    &binding.session,
                    binding.nonce.as_deref(),
                    epoch,
                );
                return Ok(HostTranscriptPageResult::Unavailable {
                    reason: HostTranscriptUnavailable::EpochChanged,
                });
            };
            if !host::reader::file_current(
                svc,
                tab,
                &binding.session,
                binding.nonce.as_deref(),
                incarnation,
            ) {
                host::reader::invalidate_at_epoch(
                    svc,
                    tab,
                    &binding.session,
                    binding.nonce.as_deref(),
                    epoch,
                );
                return Ok(HostTranscriptPageResult::Unavailable {
                    reason: HostTranscriptUnavailable::EpochChanged,
                });
            }
        }
    }
    let id = match target {
        HostTranscriptTarget::Before { id }
        | HostTranscriptTarget::After { id }
        | HostTranscriptTarget::Around { id } => id,
    };
    if let Some((read_cut, seq)) = host::reader::boundary_cut(
        svc,
        tab,
        &binding.session,
        binding.nonce.as_deref(),
        Some(id),
    ) {
        let cut = HostTranscriptCut {
            epoch: read_cut
                .epoch
                .clone()
                .ok_or("Transcript owner was removed")?,
            revision: read_cut.revision,
        };
        if cut.epoch != epoch {
            return Ok(HostTranscriptPageResult::Unavailable {
                reason: HostTranscriptUnavailable::EpochChanged,
            });
        }
        if let Some(seq) = seq.filter(|seq| *seq >= 0) {
            let mut result = host::reader::page(
                svc,
                tab,
                &binding.session,
                binding.nonce.as_deref(),
                epoch,
                target,
            )?;
            if matches!(target, HostTranscriptTarget::Before { .. }) {
                let empty = matches!(&result, HostTranscriptPageResult::Page { page } if page.rows.is_empty() && page.older == HostTranscriptOlder::Available)
                    || matches!(
                        &result,
                        HostTranscriptPageResult::Unavailable {
                            reason: HostTranscriptUnavailable::HistoryUnavailable
                                | HostTranscriptUnavailable::NotFound
                        }
                    );
                if empty {
                    if let Some(path) = path(svc, &binding)? {
                        if let Some(provider) = binding.provider.as_deref() {
                            let page = super::resume::host_page(
                                svc,
                                tab,
                                provider,
                                &binding.session,
                                binding.nonce.as_deref(),
                                &path,
                                Some((id.as_str(), seq, &read_cut)),
                            );
                            binding.validate(svc)?;
                            let mut page = match page {
                                Ok(page) => page,
                                Err(error) => {
                                    if host::reader::current_cut(
                                        svc,
                                        tab,
                                        &binding.session,
                                        binding.nonce.as_deref(),
                                    )
                                    .is_none_or(|current| current.epoch != epoch)
                                    {
                                        return Ok(HostTranscriptPageResult::Unavailable {
                                            reason: HostTranscriptUnavailable::EpochChanged,
                                        });
                                    }
                                    if host::is_canonical_call_unavailable(&error) {
                                        return Ok(HostTranscriptPageResult::Unavailable {
                                            reason: HostTranscriptUnavailable::HistoryUnavailable,
                                        });
                                    }
                                    return Ok(HostTranscriptPageResult::SourceUnavailable {
                                        reason: HostTranscriptSourceUnavailable::Unreadable,
                                        detail: Some(error),
                                    });
                                }
                            };
                            if page.rows.is_empty() && page.older == HostTranscriptOlder::Complete {
                                return history(svc, &binding, &cut, None);
                            }
                            if page.older == HostTranscriptOlder::Complete && has_history(&binding)
                            {
                                page.older = HostTranscriptOlder::Available;
                            }
                            return Ok(HostTranscriptPageResult::Page { page });
                        }
                    }
                }
            }
            if matches!(&result, HostTranscriptPageResult::Page { page } if page.rows.is_empty() && page.older == HostTranscriptOlder::Lost && matches!(target, HostTranscriptTarget::Before { .. }))
            {
                return Ok(HostTranscriptPageResult::Unavailable {
                    reason: HostTranscriptUnavailable::HistoryUnavailable,
                });
            }
            if matches!(&result, HostTranscriptPageResult::Page { page } if page.rows.is_empty() && page.older == HostTranscriptOlder::Complete && matches!(target, HostTranscriptTarget::Before { .. }))
            {
                return history(svc, &binding, &cut, None);
            }
            if let HostTranscriptPageResult::Page { page } = &mut result {
                if page.older == HostTranscriptOlder::Complete && has_history(&binding) {
                    page.older = HostTranscriptOlder::Available;
                }
            }
            return Ok(result);
        }
        if super::host_visits::owns_id(svc, tab, epoch, id) {
            return history(svc, &binding, &cut, Some(target));
        }
        return Ok(HostTranscriptPageResult::Unavailable {
            reason: HostTranscriptUnavailable::HistoryUnavailable,
        });
    }
    Ok(HostTranscriptPageResult::Unavailable {
        reason: HostTranscriptUnavailable::EpochChanged,
    })
}
