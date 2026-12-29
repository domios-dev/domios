use super::*;
use serde_json::json;

fn step(name: &str, kind: serde_json::Value) -> Step {
    serde_json::from_value(json!({"name":name,"input":"text","kind":kind})).unwrap()
}

fn source() -> Step {
    step(
        "source",
        json!({"kind":"github","probe":{"repo":"owner/repo","id":42,"resource":"jobs"}}),
    )
}

fn classify(graph: &[Step]) -> bool {
    steps(graph, &BTreeMap::new(), &mut 64, 0)
}

#[test]
fn independent_information_nodes_disqualify_the_entire_graph() {
    for kind in [
        json!({"kind":"command","command":"echo fresh"}),
        json!({"kind":"http","probe":{"url":"https://example.com"}}),
        json!({"kind":"plugin","node_type":"opaque.read","revision":1,"params":{},"outcomes":["done"]}),
        json!({"kind":"agent","provider":"opaque","profile":"opaque","task":"read","deadline_ms":1000,"max_tokens":100,"max_turns":1}),
        json!({"kind":"code","code":{"lang":"python","src":"def main(value): return 1"}}),
    ] {
        assert!(!classify(&[source(), step("independent", kind)]));
    }
    let mut branch = source();
    branch.on.insert("done".into(), "stop".into());
    assert!(!classify(&[
        branch,
        step(
            "unexecuted",
            json!({"kind":"command","command":"echo fresh"})
        )
    ]));
}

#[test]
fn transforms_require_finite_input_provenance() {
    let filter = step("filter", json!({"kind":"filter","pattern":".*"}));
    assert!(classify(&[source(), filter.clone()]));
    assert!(!classify(&[filter]));
    let mut code = step(
        "format",
        json!({"kind":"code","code":{"lang":"python","src":"def main(value): return value"}}),
    );
    code.execution = Some(serde_json::from_value(json!({"input_binding":"source.out"})).unwrap());
    assert!(classify(&[source(), code.clone()]));
    code.execution
        .as_mut()
        .unwrap()
        .input_bindings
        .insert("other".into(), "unknown.out".into());
    assert!(!classify(&[source(), code]));
}

#[test]
fn pinned_run_jobs_callable_retains_its_bound_finite_transform() {
    let path = codeterm_service_core::test_support::fixture_manifest_dir()
        .join("../codeterm-mem/resources/blueprint-catalog/github-run-jobs.yaml");
    let source = std::fs::read_to_string(&path).unwrap();
    let document =
        codeterm_blueprint_types::blueprint_document::parse(path.to_str().unwrap(), &source)
            .unwrap()
            .document;
    let hash =
        codeterm_blueprint_types::blueprint_document::projection::identity(&document).unwrap();
    let callee = calls::FrozenCallee {
        id: "local:run-jobs".into(),
        hash: hash.clone(),
        document: Box::new(document),
        locations: BTreeMap::new(),
        source_hash: None,
    };
    let pin = callee.pin();
    let call = step(
        "invoke",
        json!({"kind":"call","grants":[],"call":{"ref":pin.id,"pin":pin,"with":{"repo":{"lit":"owner/repo"},"id":{"lit":42}}}}),
    );
    let dependencies = BTreeMap::from([(callee.pin().key(), callee)]);
    assert!(steps(&[call], &dependencies, &mut 64, 0));
}
