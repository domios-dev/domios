use crate::agent::chat_types::ChatMsg;
use codeterm_plugin::agent_runtime::{AgentRuntimeEvent, RuntimeContext};
use codeterm_util::private_file;
use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

const SUBTYPE: &str = "host_general_bootstrap";
const MAX_RECORD_BYTES: u64 = 4096;
static WITNESS: LazyLock<Mutex<Option<Witness>>> = LazyLock::new(Default::default);

struct Witness {
    tab: String,
    send: String,
    wire: String,
    body: String,
    segments: String,
    binding: Option<(String, u64)>,
    origin: Option<Origin>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Origin {
    tab: String,
    provider: String,
    session: String,
    cwd: String,
    send: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    source: Option<String>,
    wire: String,
    body: String,
    segments: String,
}

fn digest(bytes: impl AsRef<[u8]>) -> String {
    format!("{:x}", Sha256::digest(bytes.as_ref()))
}

fn segment_digest(row: &ChatMsg) -> Option<String> {
    serde_json::to_vec(&row.segments).ok().map(digest)
}

fn plain(row: &ChatMsg) -> bool {
    row.kind == "user"
        && row.attachments.as_ref().is_none_or(Vec::is_empty)
        && row.image_data.is_none()
        && row.image_mime_type.is_none()
        && row.interactive.is_empty()
}

pub(crate) fn register(tab: &str, send: &str, wire: &str) {
    *WITNESS.lock() = registered(tab, send, wire);
}

fn registered(tab: &str, send: &str, wire: &str) -> Option<Witness> {
    let row = crate::service::messenger::Messenger::restore_framed_delivery(wire)
        .ok()
        .and_then(|frame| frame.chat_message(send.into()));
    row.and_then(|row| {
        Some(Witness {
            tab: tab.into(),
            send: send.into(),
            wire: digest(wire),
            body: digest(&row.content),
            segments: segment_digest(&row)?,
            binding: None,
            origin: None,
        })
    })
}

impl Origin {
    fn owns(&self, tab: &str, provider: &str, session: &str, cwd: &str) -> bool {
        self.tab == tab && self.provider == provider && self.session == session && self.cwd == cwd
    }

    fn identifies(&self, row: &ChatMsg) -> bool {
        row.id == self.send || self.source.as_deref() == Some(row.id.as_str())
    }

    fn matches(&self, row: &ChatMsg) -> bool {
        let expected = if row.id == self.send {
            &self.body
        } else {
            &self.wire
        };
        plain(row)
            && self.identifies(row)
            && digest(&row.content) == *expected
            && (row.segments.is_none()
                || segment_digest(row).as_deref() == Some(self.segments.as_str()))
    }

    fn path(&self) -> std::path::PathBuf {
        super::super::chatbackend_history::archive_path(&self.provider, &self.session)
            .with_extension("bootstrap.json")
    }

    fn save(&self) -> std::io::Result<()> {
        self.write(&self.path())
    }

    fn write(&self, path: &std::path::Path) -> std::io::Result<()> {
        let bytes = serde_json::to_vec(self)?;
        if bytes.len() as u64 > MAX_RECORD_BYTES {
            return Err(std::io::Error::other(
                "Bootstrap witness exceeds its size bound",
            ));
        }
        private_file::write_atomic(path, &bytes)
    }

    fn allows_projection(
        &self,
        row: &ChatMsg,
        evidence: &std::collections::HashSet<(String, Option<String>)>,
    ) -> bool {
        !(self.identifies(row) || evidence.contains(&(self.send.clone(), Some(row.id.clone()))))
            || self.source.as_deref() == Some(row.id.as_str())
                && plain(row)
                && digest(&row.content) == self.wire
                && row.segments.is_none()
    }
}

pub(crate) fn clear(row: &mut ChatMsg) {
    if row.system_subtype.as_deref() == Some(SUBTYPE) {
        row.system_subtype = None;
    }
}

fn current(context: &RuntimeContext, provider: &str) -> Option<Origin> {
    current_from(WITNESS.lock().as_ref(), context, provider)
}

fn current_from(
    witness: Option<&Witness>,
    context: &RuntimeContext,
    provider: &str,
) -> Option<Origin> {
    let witness = witness?;
    if witness.binding.as_ref() != Some(&(context.binding_nonce.clone(), context.epoch)) {
        return None;
    }
    witness
        .origin
        .as_ref()
        .filter(|origin| {
            context.thread_id.as_deref().is_some_and(|session| {
                origin.owns(&context.tab_id, provider, session, &context.cwd)
            })
        })
        .cloned()
}

fn candidate(context: &RuntimeContext, provider: &str) -> Option<Origin> {
    candidate_from(WITNESS.lock().as_ref(), context, provider)
}

fn candidate_from(
    witness: Option<&Witness>,
    context: &RuntimeContext,
    provider: &str,
) -> Option<Origin> {
    current_from(witness, context, provider).or_else(|| {
        let witness = witness?;
        if witness.origin.is_some()
            || witness.tab != context.tab_id
            || witness
                .binding
                .as_ref()
                .is_some_and(|binding| binding != &(context.binding_nonce.clone(), context.epoch))
        {
            return None;
        }
        let session = context.thread_id.as_deref()?;
        context.claimed_sends.iter().find(|claim| {
            claim.send_id == witness.send
                && claim.thread_id == session
                && claim.input.attachments.is_empty()
                && digest(&claim.input.text) == witness.wire
        })?;
        Some(Origin {
            tab: context.tab_id.clone(),
            provider: provider.into(),
            session: session.into(),
            cwd: context.cwd.clone(),
            send: witness.send.clone(),
            source: None,
            wire: witness.wire.clone(),
            body: witness.body.clone(),
            segments: witness.segments.clone(),
        })
    })
}

pub(crate) fn written(
    context: &RuntimeContext,
    provider: &str,
    send: &str,
    wire: &str,
    row: &mut ChatMsg,
) {
    written_from(WITNESS.lock().as_mut(), context, provider, send, wire, row);
}

fn written_from(
    witness: Option<&mut Witness>,
    context: &RuntimeContext,
    provider: &str,
    send: &str,
    wire: &str,
    row: &mut ChatMsg,
) {
    clear(row);
    let Some(session) = context.thread_id.as_deref() else {
        return;
    };
    {
        let Some(witness) = witness else {
            return;
        };
        if witness.tab != context.tab_id
            || witness.send != send
            || row.id != send
            || witness.wire != digest(wire)
            || witness.body != digest(&row.content)
            || segment_digest(row).as_deref() != Some(witness.segments.as_str())
            || !plain(row)
            || witness.origin.as_ref().is_some_and(|origin| {
                !origin.owns(&context.tab_id, provider, session, &context.cwd)
            })
            || witness
                .binding
                .as_ref()
                .is_some_and(|binding| binding != &(context.binding_nonce.clone(), context.epoch))
        {
            return;
        }
        witness.binding = Some((context.binding_nonce.clone(), context.epoch));
        let origin = Origin {
            tab: context.tab_id.clone(),
            provider: provider.into(),
            session: session.into(),
            cwd: context.cwd.clone(),
            send: send.into(),
            source: witness
                .origin
                .as_ref()
                .and_then(|origin| origin.source.clone()),
            wire: witness.wire.clone(),
            body: witness.body.clone(),
            segments: witness.segments.clone(),
        };
        witness.origin = Some(origin);
        row.system_subtype = Some(SUBTYPE.into());
    };
}

async fn persist(origin: Origin) -> bool {
    match tokio::task::spawn_blocking(move || origin.save()).await {
        Ok(Ok(())) => true,
        failure => {
            log::debug!("[general-bootstrap] witness persistence unavailable: {failure:?}");
            false
        }
    }
}

pub(crate) async fn observe(
    context: &RuntimeContext,
    provider: &str,
    events: &[AgentRuntimeEvent],
) {
    let Some(origin) = candidate(context, provider) else {
        return;
    };
    if origin.source.is_some() {
        return;
    }
    let Some(origin) = evidenced(origin, context, events) else {
        return;
    };
    if persist(origin.clone()).await {
        if let Some(witness) = WITNESS.lock().as_mut().filter(|witness| {
            witness.tab == context.tab_id
                && witness.send == origin.send
                && witness.binding.as_ref().is_none_or(|binding| {
                    binding == &(context.binding_nonce.clone(), context.epoch)
                })
        }) {
            witness.binding = Some((context.binding_nonce.clone(), context.epoch));
            witness.origin = Some(origin);
        }
    }
}

fn evidenced(
    mut origin: Origin,
    context: &RuntimeContext,
    events: &[AgentRuntimeEvent],
) -> Option<Origin> {
    let evidence =
        crate::service::agent_runtime::model::validated_evidence(&context.claimed_sends, events);
    let mut candidates = evidence.iter().filter(|(send, _)| send == &origin.send);
    let Some((_, Some(id))) = candidates.next() else {
        return None;
    };
    if candidates.next().is_some() {
        return None;
    }
    let mut rows = events.iter().filter_map(|event| match event {
        AgentRuntimeEvent::ChatItem { thread_id, item }
            if thread_id == &origin.session && &item.id == id =>
        {
            Some(item)
        }
        _ => None,
    });
    let Some(item) = rows.next() else { return None };
    if rows.next().is_some()
        || !plain(item)
        || digest(&item.content) != origin.wire
        || item.segments.is_some()
    {
        return None;
    }
    if codeterm_plugin::agent_runtime::validate_runtime_reduction(
        context,
        &codeterm_plugin::agent_runtime::RuntimeReduction {
            state: serde_json::Value::Null,
            events: events.to_vec(),
        },
    )
    .is_err()
    {
        return None;
    }
    origin.source = Some(id.clone());
    Some(origin)
}

pub(crate) fn defer_response_projection(
    context: &RuntimeContext,
    provider: &str,
    send: &str,
) -> bool {
    candidate(context, provider).is_some_and(|origin| origin.send == send)
}

pub(crate) fn allows_projection(
    context: &RuntimeContext,
    provider: &str,
    row: &ChatMsg,
    evidence: &std::collections::HashSet<(String, Option<String>)>,
) -> bool {
    candidate(context, provider).is_none_or(|origin| origin.allows_projection(row, evidence))
}

pub(crate) fn mark(context: &RuntimeContext, provider: &str, row: &mut ChatMsg) {
    mark_from(current(context, provider).as_ref(), row);
}

fn mark_from(origin: Option<&Origin>, row: &mut ChatMsg) {
    clear(row);
    if origin.is_some_and(|origin| origin.matches(row)) {
        row.system_subtype = Some(SUBTYPE.into());
    }
}

pub(crate) fn restore(tab: &str, provider: &str, session: &str, cwd: &str, rows: &mut [ChatMsg]) {
    let _ = restore_origin(tab, provider, session, cwd, rows);
}

pub(crate) fn hydrate(context: &RuntimeContext, provider: &str, rows: &mut [ChatMsg]) {
    let Some(session) = context.thread_id.as_deref() else {
        for row in rows {
            clear(row);
        }
        return;
    };
    if let Some(origin) = restore_origin(&context.tab_id, provider, session, &context.cwd, rows) {
        let mut witness = WITNESS.lock();
        if witness
            .as_ref()
            .is_none_or(|witness| witness.origin.is_some())
        {
            *witness = Some(rebound(origin, context));
        }
    }
}

fn rebound(origin: Origin, context: &RuntimeContext) -> Witness {
    Witness {
        tab: origin.tab.clone(),
        send: origin.send.clone(),
        wire: origin.wire.clone(),
        body: origin.body.clone(),
        segments: origin.segments.clone(),
        binding: Some((context.binding_nonce.clone(), context.epoch)),
        origin: Some(origin),
    }
}

fn restore_origin(
    tab: &str,
    provider: &str,
    session: &str,
    cwd: &str,
    rows: &mut [ChatMsg],
) -> Option<Origin> {
    let path = super::super::chatbackend_history::archive_path(provider, session)
        .with_extension("bootstrap.json");
    restore_at(&path, tab, provider, session, cwd, rows)
}

fn restore_at(
    path: &std::path::Path,
    tab: &str,
    provider: &str,
    session: &str,
    cwd: &str,
    rows: &mut [ChatMsg],
) -> Option<Origin> {
    for row in rows.iter_mut() {
        clear(row);
    }
    let origin = private_file::open_owner_only(path, MAX_RECORD_BYTES)
        .and_then(|file| serde_json::from_reader::<_, Origin>(file).map_err(std::io::Error::other));
    let origin = origin.ok()?;
    if !origin.owns(tab, provider, session, cwd)
        || origin.source.as_deref().is_none_or(str::is_empty)
    {
        return None;
    }
    let mut matching = rows.iter_mut().filter(|row| origin.identifies(row));
    let row = matching.next()?;
    if matching.next().is_none() && origin.matches(row) {
        row.system_subtype = Some(SUBTYPE.into());
        return Some(origin);
    }
    None
}

#[cfg(test)]
mod tests;
