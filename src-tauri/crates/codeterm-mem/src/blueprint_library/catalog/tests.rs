use super::*;
use codeterm_blueprint_types::blueprint_document::{checker, projection};

#[test]
fn blueprint_v2_intent_catalog_is_native_typed_and_has_no_reference_runtime() {
    assert!(ENTRIES
        .iter()
        .any(|entry| entry.id == "catalog:github-run-jobs"));
    for entry in ENTRIES {
        let document = document(entry.id).unwrap();
        assert!(document.trigger.is_none(), "{}", entry.id);
        assert!(document.result.port.is_some(), "{}", entry.id);
        assert!(document.result.from.is_some(), "{}", entry.id);
        assert!(document.imports.is_empty(), "{}", entry.id);
        assert!(document.nodes().all(|n| n.kind() != "input"));
        assert!(
            document.steps[0]
                .input
                .as_ref()
                .is_none_or(|port| port.reference.is_none()),
            "{}: initial call arguments have no schema_id",
            entry.id
        );
        let diagnostics = checker::check_document(&document, &checker::CheckContext::default());
        assert!(
            !checker::has_errors(&diagnostics),
            "{}: {diagnostics:?}",
            entry.id
        );
        assert_eq!(projection::identity(&document).unwrap().len(), 64);
        assert!(!entry.source.contains("bpl "));
    }
}

#[test]
fn blueprint_v2_intent_catalog_gaps_are_explicit_and_cannot_open_a_body() {
    assert!(!UNAVAILABLE
        .iter()
        .any(|(id, _)| *id == "catalog:github-run-jobs"));
    for (id, reason) in UNAVAILABLE {
        assert!(document(id).unwrap_err().contains(reason));
    }
    assert!(document("catalog:missing").is_err());
    assert!(document("severity-grade").is_err());
}

#[test]
fn github_run_jobs_port_accepts_native_pending_response() {
    let document = document("catalog:github-run-jobs").unwrap();
    let port = document.steps[0].output.as_ref().unwrap();
    let value = serde_json::json!({"status":"waiting","conclusion":null,"url":"https://example.test/run","source_state":"pending","failed_jobs":[],"jobs":[{"name":"deploy","status":"waiting","conclusion":null,"databaseId":42,"startedAt":null,"completedAt":null,"url":"https://example.test/job"}]});
    assert!(port.accepts_with_types(&value, &document.types));
}
