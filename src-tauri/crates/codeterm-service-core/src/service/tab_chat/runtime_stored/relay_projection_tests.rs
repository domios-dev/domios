use super::*;

#[test]
fn a_stored_byte_window_keeps_starter_and_queued_inputs_without_flows() {
    let fixture = "tests/fixtures/queued-mid-turn.jsonl";
    let plugins = crate::test_support::fixture_manifest_dir().join("../../../plugins");
    let plugin = std::fs::read_dir(plugins)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|plugin| plugin.join(fixture).is_file())
        .unwrap();
    let provider = codeterm_plugin::js_runtime::load_one(&plugin.join("plugin.json")).unwrap();
    let source = std::fs::read_to_string(plugin.join(fixture)).unwrap();
    let file = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(file.path(), source).unwrap();
    let window = read_stored_tail_at_path(
        &provider,
        file.path(),
        "fixture-session",
        &[WINDOW_BYTES],
        None,
        0,
    )
    .unwrap();
    for id in ["u-0001", "s-0006", "s-0012", "s-0013"] {
        let rows: Vec<_> = window
            .messages
            .iter()
            .filter(|row| row.id == id && row.kind == "user")
            .collect();
        assert_eq!(rows.len(), 1, "{id}");
        assert_eq!(rows[0].runtime_source_item_id.as_deref(), Some(id));
    }
    assert!(window.messages.iter().all(|row| row.tool_flow_id.is_none()));
    assert!(window.messages.iter().any(|row| row.kind == "tool_call"));
}
