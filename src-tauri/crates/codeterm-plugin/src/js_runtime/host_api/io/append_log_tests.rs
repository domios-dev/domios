use super::*;
use crate::js_runtime::vm::{call_json, PluginVm};
use std::time::{Duration, Instant};

const SOURCE: &str = r#"
function run(steps) { return host.io.run(steps); }
module.exports = {
  detected() { return ["appendFile", "readFileRange", "fileSize"].every(function(name) { return typeof host.io.fs[name] === "function"; }); },
  append(path, text) { return run((function*() { return yield* host.io.fs.appendFile(path, text); })()); },
  range(path, offset, maxBytes) { return run((function*() {
    try { return yield* host.io.fs.readFileRange(path, offset, maxBytes); }
    catch(error) { return {range: error instanceof RangeError}; }
  })()); },
  size(path) { return run((function*() { return yield* host.io.fs.fileSize(path); })()); },
};
"#;

fn vm(id: &str, root: &std::path::Path) -> Arc<PluginVm> {
    let sandbox = PluginSandbox::restricted(vec![root.into()], vec![root.into()]).with_identity(id);
    let manifest =
        json!({"id":id,"version":"0.0.0","hostIoJobs":true,"displayName":"Fixture"}).to_string();
    Arc::new(
        PluginVm::from_source_sandboxed(id, SOURCE.into(), Some(manifest), Arc::new(sandbox))
            .unwrap(),
    )
}

#[test]
fn append_log_primitives_are_detectable_and_confined_like_write_file() {
    let root = tempfile::tempdir().unwrap();
    let foreign = tempfile::tempdir().unwrap();
    let owned = root.path().join("nested").join("session.jsonl");
    let denied = foreign.path().join("denied.jsonl");
    std::fs::write(&denied, "foreign\n").unwrap();
    let vm = vm("io-append-log", root.path());
    assert!(call_json::<bool>(&vm, "detected", &[]).unwrap());

    assert!(call_json::<bool>(&vm, "append", &[json!(owned), json!("{\"a\":1}\n")]).unwrap());
    assert!(call_json::<bool>(&vm, "append", &[json!(owned), json!("{\"b\":\"é\"}\n")]).unwrap());
    assert_eq!(
        std::fs::read_to_string(&owned).unwrap(),
        "{\"a\":1}\n{\"b\":\"é\"}\n",
        "appendFile creates parent directories and appends each call in order"
    );
    assert!(!call_json::<bool>(&vm, "append", &[json!(denied), json!("x\n")]).unwrap());
    assert_eq!(std::fs::read_to_string(&denied).unwrap(), "foreign\n");

    let size = std::fs::metadata(&owned).unwrap().len();
    assert_eq!(
        call_json::<Value>(&vm, "size", &[json!(owned)]).unwrap(),
        json!(size)
    );
    assert_eq!(
        call_json::<Value>(&vm, "range", &[json!(owned), json!(8), json!(64)]).unwrap(),
        json!({"text":"{\"b\":\"é\"}\n","offset":8,"bytes":size - 8,"size":size,"eof":true})
    );
    for path in [&denied, &root.path().join("missing.jsonl")] {
        assert_eq!(
            call_json::<Value>(&vm, "size", &[json!(path)]).unwrap(),
            Value::Null
        );
        assert_eq!(
            call_json::<Value>(&vm, "range", &[json!(path), json!(0), json!(8)]).unwrap(),
            Value::Null
        );
    }
    assert_eq!(
        call_json::<Value>(&vm, "range", &[json!(root.path()), json!(0), json!(8)]).unwrap(),
        Value::Null,
        "a directory is not a regular file"
    );
    assert_eq!(
        call_json::<Value>(
            &vm,
            "range",
            &[json!(owned), json!(0), json!(4 * 1024 * 1024 + 1)]
        )
        .unwrap(),
        json!({"range": true}),
        "the window is bounded like readFileTail"
    );
}

#[test]
fn observation_only_reads_ranges_but_never_appends() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("observed.jsonl");
    std::fs::write(&path, "kept\n").unwrap();
    let vm = vm("io-append-observed", root.path());
    let _observation = codeterm_decision::physical::RequestScope::observation_only(
        Instant::now() + Duration::from_secs(2),
    );
    assert_eq!(
        call_json::<Value>(&vm, "range", &[json!(path), json!(0), json!(64)]).unwrap()["text"],
        "kept\n"
    );
    assert!(!call_json::<bool>(&vm, "append", &[json!(path), json!("lost\n")]).unwrap());
    assert_eq!(std::fs::read_to_string(path).unwrap(), "kept\n");
}
