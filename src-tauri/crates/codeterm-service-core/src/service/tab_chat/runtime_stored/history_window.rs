use super::{bootstrap_origin, read_stored_delta, store_environment, StoredTailStamp};
use crate::agent::chat_types::ChatMsg;
use crate::multiplexer::types::Tab;
use crate::service::{
    tab_chat::{resume, resume_cursor::ChatEpoch},
    ServiceContext,
};

pub(in crate::service::tab_chat) fn read(
    svc: &ServiceContext,
    tab: &Tab,
    epoch: &ChatEpoch,
    stamp: &str,
    start: u64,
    end: u64,
) -> Option<Vec<ChatMsg>> {
    let expected = StoredTailStamp::parse(stamp)?;
    let provider = svc
        .agent_registry
        .provider_arc(tab.agent_type.as_deref()?)?;
    let cwd = tab.cwd.as_deref().unwrap_or_default();
    let session = &epoch.source_session_id;
    let store_env = store_environment(svc, tab, provider.id());
    codeterm_plugin::provider_account::with_store_environment(store_env, || {
        let path = provider.session_file_path_checked(cwd, session).ok()??;
        let source = svc.chat_registry.jsonl_source(&tab.id);
        let held = resume::capture_incarnation(&source, epoch, &path, end, None)?;
        let stamp_matches = || {
            let actual = StoredTailStamp::capture(&path, &held.boot_id, end)?;
            Some(
                actual.incarnation_id == expected.incarnation_id
                    && actual.tail_hash == expected.tail_hash,
            )
        };
        if !stamp_matches()?
            || !resume::boundary(&path, start).ok()?
            || !resume::boundary(&path, end).ok()?
        {
            return None;
        }
        let mut window = read_stored_delta(provider.as_ref(), &path, session, start, end).ok()?;
        if window.start != start
            || window.end != end
            || resume::capture_incarnation(&source, epoch, &path, end, Some(&held))? != held
            || !stamp_matches()?
        {
            return None;
        }
        bootstrap_origin::restore(&tab.id, provider.id(), session, cwd, &mut window.messages);
        Some(window.messages)
    })
}
