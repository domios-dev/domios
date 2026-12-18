use super::*;

#[test]
fn embeddable_requires_real_body() {
    assert!(!body_is_embeddable(""));
    assert!(!body_is_embeddable("   \n  "));
    assert!(!body_is_embeddable("too short"));
    assert!(body_is_embeddable("a genuinely meaningful body of content"));
}

#[test]
fn blueprint_embedding_starts_with_intent_and_describes_structure() {
    let document = codeterm_blueprint_types::blueprint_document::Document::from_definition(
        &serde_json::json!({"schema_version":2,"kind":"pipeline","name":"fixture","owner":"team","trigger":{"type":"schedule","every":{"lit":"1m"}},"steps":[{"id":"echo","run":{"lit":"echo private"}}],"result":{"to":"notify"}})
    ).unwrap();
    let document = codeterm_blueprint_types::blueprint_memory::abstract_document(document);
    let text = blueprint_description(&document, "Detect stalled deployments");
    assert!(text.starts_with("Detect stalled deployments\n"));
    for term in ["schedule", "command", "notify"] {
        assert!(text.contains(term));
    }
    assert!(!text.contains("echo private"));
    #[cfg(feature = "embeddings")]
    assert_eq!(
        text,
        compose_item_embed_text(
            "skill",
            "ignored",
            None,
            &[],
            &document.yaml().unwrap(),
            Some("blueprint-library"),
            Some("Detect stalled deployments")
        )
    );
}

#[cfg(feature = "embeddings")]
#[test]
fn reindex_existing_blueprint_uses_saved_intent_in_canonical_description() {
    let mem = crate::MemManager::open_in_memory().unwrap();
    let document = codeterm_blueprint_types::blueprint_document::Document::from_definition(
        &serde_json::json!({"schema_version":2,"kind":"watch","name":"watch-ci","steps":[{"id":"source","uses":"probe","with":{"command":{"lit":"echo ready"}},"every":{"lit":"1m"},"timeout":{"lit":"1h"}},{"id":"decide","uses":"ask","with":{"question":{"lit":"Ready?"}},"buckets":["done"],"until":"done","routes":{"done":"notice"}},{"id":"notice","uses":"notify"}]})
    ).unwrap();
    let id = mem
        .save_blueprint(
            "project",
            document,
            &["Detect frozen releases".into()],
            codeterm_blueprint_types::blueprint_memory::Evidence {
                kept: true,
                successes: 1,
                ..Default::default()
            },
        )
        .unwrap()
        .id;
    let conn = mem.fixture_conn().lock();
    crate::embeddings::init_extension(&conn).unwrap();
    let accesses = |conn: &rusqlite::Connection| {
        conn.query_row(
            "SELECT access_count FROM mem_items WHERE id=?1",
            [&id],
            |row| row.get::<_, i64>(0),
        )
        .unwrap()
    };
    let before = accesses(&conn);
    let missing =
        crate::backend::sqlite::engines::missing::query_missing_vectors(&conn, &mem.blobs_dir);
    assert_eq!(accesses(&conn), before);
    let (_, text) = missing.iter().find(|(saved, _)| saved == &id).unwrap();
    assert_eq!(
        text,
        "Detect frozen releases\nNode kinds: ask, notify, probe\nSources: probe\nSinks: notify"
    );
    assert!(!text.contains("schema_version"));
    assert!(!text.contains("echo ready"));
}

#[cfg(feature = "embeddings")]
#[test]
fn seed_followed_by_reindex_missing_embeds_each_seeded_item_once_via_deduped_queue() {
    use crate::embedder::testing::{fixture, vector_rows, MockProvider, StepClock, DEADLINE};
    use std::sync::atomic::Ordering;

    let provider = MockProvider::new("mock", "m-8", 8);
    let fx = fixture(provider.clone(), StepClock::new());
    let (started, release) = provider.gated();

    // Seed bundled starter items while the embed queue is paused on the first chunk,
    // reproducing startup where reindex_missing runs immediately after seed_bundled_if_needed.
    let outcome = fx.mem.seed_bundled_if_needed().unwrap();
    assert!(outcome.created > 0);
    started.recv_timeout(DEADLINE).unwrap();

    let (queued, skipped) = fx.mem.enqueue_missing_items();
    assert_eq!(queued, 0, "freshly seeded items must not be re-queued");
    assert_eq!(
        skipped, outcome.created,
        "every freshly seeded item should already be tracked in embed_queue"
    );

    provider.ungate();
    release.send(()).unwrap();
    assert!(fx.mem.embed_queue.wait_idle(DEADLINE));

    let rows = vector_rows(&fx.mem);
    assert!(rows.len() >= outcome.created);
    assert_eq!(
        provider.passage_calls.load(Ordering::SeqCst),
        rows.len(),
        "each chunk of each seeded item must be embedded exactly once"
    );
    assert!(fx.mem.store.missing_item_vectors().is_empty());

    // Genuine crash-recovery catch-up (a vectorless item not in embed_queue) still reindexes.
    let target_id = rows
        .iter()
        .find(|row| !row.contains("_chunk_"))
        .cloned()
        .expect("at least one primary vector row");
    let removed = fx
        .mem
        .with_conn(|conn| crate::embeddings::clear_vectors(conn, &target_id));
    assert!(removed > 0);

    let calls_before = provider.passage_calls.load(Ordering::SeqCst);
    let (queued, skipped) = fx.mem.enqueue_missing_items();
    assert_eq!((queued, skipped), (1, 0));
    assert!(fx.mem.embed_queue.wait_idle(DEADLINE));
    assert_eq!(
        provider.passage_calls.load(Ordering::SeqCst),
        calls_before + removed
    );
    assert!(fx.mem.store.missing_item_vectors().is_empty());
}
