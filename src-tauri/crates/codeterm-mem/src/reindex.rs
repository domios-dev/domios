//! Catch-up vector reindexing for items that were inserted before the embeddings
//! feature was active or while the embed worker was down.

use std::sync::Arc;

use super::MemManager;

/// Minimum trimmed body length worth embedding. Below this the item has no real
/// content for vector search — only its title/metadata header — so we skip the
/// vector and let FTS handle it. Keeps the index free of empty/thin nodes.
pub const MIN_EMBED_BODY_CHARS: usize = 12;

/// Single source of truth for "is this body worth a vector?", shared by the live
/// save path and the catch-up reindex so they never disagree.
pub fn body_is_embeddable(body: &str) -> bool {
    body.trim().chars().count() >= MIN_EMBED_BODY_CHARS
}

pub fn compose_item_embed_text(
    kind: &str,
    title: &str,
    area: Option<&str>,
    tags: &[String],
    body: &str,
    source: Option<&str>,
    summary: Option<&str>,
) -> String {
    if source == Some("blueprint-library") {
        if let Ok(document) = codeterm_blueprint_types::blueprint_memory::parse_document(body) {
            return blueprint_description(&document, summary.unwrap_or_default());
        }
    }
    compose_embed_text(kind, title, area, tags, body)
}

fn blueprint_description(
    document: &codeterm_blueprint_types::blueprint_document::Document,
    when_to_use: &str,
) -> String {
    use std::collections::BTreeSet;
    let mut kinds = BTreeSet::new();
    let mut sources = BTreeSet::new();
    let mut sinks = BTreeSet::new();
    use codeterm_blueprint_types::blueprint_document::{NodeKind, Trigger};
    if let Some(trigger) = &document.trigger {
        sources.insert(
            match trigger {
                Trigger::Webhook { .. } => "webhook",
                Trigger::Schedule { .. } => "schedule",
                Trigger::Event { .. } => "event",
                Trigger::Input { .. } => "input",
            }
            .to_owned(),
        );
    }
    for node in document.nodes() {
        kinds.insert(node.kind().to_owned());
        if matches!(
            node.uses,
            Some(NodeKind::Probe | NodeKind::Observe | NodeKind::Input | NodeKind::Terminal)
        ) {
            sources.insert(node.kind().to_owned());
        }
        if node.uses.as_ref().is_some_and(NodeKind::effect) {
            sinks.insert(node.kind().to_owned());
        }
    }
    if let Some(to) = document
        .result
        .to
        .as_ref()
        .and_then(codeterm_blueprint_types::blueprint_document::ResultTarget::fixed)
    {
        sinks.insert(to.to_owned());
    }
    let join = |values: BTreeSet<String>| values.into_iter().collect::<Vec<_>>().join(", ");
    format!(
        "{}\nNode kinds: {}\nSources: {}\nSinks: {}",
        when_to_use.trim(),
        join(kinds),
        join(sources),
        join(sinks)
    )
}

/// Build the embedding input text for an item.
/// Format: "kind: title [area] #tag1 #tag2\n\nbody" — compact header so
/// the embedder captures title/kind/area/tags alongside body content.
pub fn compose_embed_text(
    kind: &str,
    title: &str,
    area: Option<&str>,
    tags: &[String],
    body: &str,
) -> String {
    let mut header = format!("{}: {}", kind, title);
    if let Some(a) = area {
        if !a.is_empty() {
            header.push_str(&format!(" [{}]", a));
        }
    }
    for tag in tags.iter().filter(|t| !t.is_empty()) {
        header.push_str(&format!(" #{}", tag));
    }
    format!("{}\n\n{}", header, body)
}

fn enqueue_missing_from(
    store: &dyn crate::backend::MemStore,
    embed_queue: &crate::embed_queue::EmbedQueue,
) -> (usize, usize) {
    let missing = store.missing_item_vectors();
    let mut queued = 0usize;
    let mut skipped = 0usize;
    for (id, embed_text) in missing {
        if embed_queue.enqueue_if_absent(id, embed_text) {
            queued += 1;
        } else {
            skipped += 1;
        }
    }
    (queued, skipped)
}

impl MemManager {
    /// Catch-up for items missing vectors and items left vector pending.
    /// Spawns a background scan thread that routes missing items through the
    /// deduplicated embed queue instead of running a second parallel embedder.
    pub fn reindex_missing(self: &Arc<Self>) {
        self.backfill_pending();
        let store = match self.store.background_store() {
            Ok(store) => store,
            Err(error) => {
                log::warn!("[mem] reindex catch-up: {error}");
                return;
            }
        };
        let embed_queue = self.embed_queue.clone();
        if let Err(error) = std::thread::Builder::new()
            .name("mem-reindex-scan".into())
            .spawn(move || {
                let _ = codeterm_util::thread_priority::lower_current("mem-reindex-scan");
                let (queued, skipped) = enqueue_missing_from(store.as_ref(), &embed_queue);
                if queued == 0 && skipped == 0 {
                    log::info!("[mem] reindex catch-up: nothing missing");
                } else {
                    log::info!(
                        "[mem] reindex catch-up: queued={queued} already_in_queue={skipped}"
                    );
                }
            })
        {
            log::warn!("[mem] reindex catch-up thread not started: {error}");
        }
    }

    #[cfg(all(test, feature = "embeddings"))]
    pub(crate) fn enqueue_missing_items(&self) -> (usize, usize) {
        self.backfill_pending();
        enqueue_missing_from(self.store.as_ref(), &self.embed_queue)
    }
}

#[cfg(test)]
mod tests;
