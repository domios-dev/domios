use super::*;
use crate::provider_account::{with_context, with_store_environment, InvocationContext};
use std::collections::BTreeMap;

const SELECTOR: &str = "DOMIOS_FIXTURE_SESSION_HOME";

#[test]
fn a_cleared_root_selector_means_the_default_store_but_never_for_an_account() {
    let store = tempfile::tempdir().unwrap();
    let manifest = json!({
        "id": "demo", "version": "0.1.0", "displayName": "Demo",
        "sessions": {
            "rootDir": store.path(), "cwdEncoding": "none", "fileExtension": "jsonl",
            "rootEnvironment": { "variable": SELECTOR, "subdir": "projects" },
        },
    });
    let provider = load(&manifest.to_string(), "module.exports.default = {};");
    let cleared = BTreeMap::from([(SELECTOR.to_owned(), None)]);

    let default_store = with_store_environment(Some(Arc::new(cleared.clone())), || {
        provider.sessions_dir("work")
    });
    assert_eq!(default_store, Some(store.path().join("work")));

    let other = store.path().join("other");
    let selected = BTreeMap::from([(
        SELECTOR.to_owned(),
        Some(other.to_string_lossy().into_owned()),
    )]);
    let selected_store =
        with_store_environment(Some(Arc::new(selected)), || provider.sessions_dir("work"));
    assert_eq!(selected_store, Some(other.join("projects").join("work")));

    let account =
        InvocationContext::new("demo".into(), "account".into(), cleared, vec![], vec![]).unwrap();
    assert_eq!(
        with_context(Some(account), || provider.sessions_dir("work")),
        None
    );
}
