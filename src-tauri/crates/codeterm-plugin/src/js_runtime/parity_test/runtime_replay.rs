use super::*;
use futures_util::FutureExt;
use std::panic::AssertUnwindSafe;
#[path = "runtime_replay/child_retention.rs"]
mod child_retention;
#[path = "runtime_replay/review_stop.rs"]
mod review_stop;
use std::collections::HashMap;
use std::time::{Duration, Instant};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Fixture {
    schema_version: u32,
    #[serde(default)]
    captured: Option<CaptureInfo>,
    context: RuntimeContext,
    operations: Vec<ReplayOperation>,
    rpc: Vec<Record>,
    expected: Expected,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct CaptureInfo {
    cli_version: String,
    model: String,
    scenario: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReplayOperation {
    operation: RuntimeOperation,
    context: Option<RuntimeContext>,
}
#[derive(Deserialize)]
#[serde(
    tag = "direction",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Record {
    Outbound {
        #[serde(default)]
        receipt_ms: Option<f64>,
        #[serde(default)]
        adapter_step: bool,
        operation: usize,
        action: RuntimeAction,
    },
    Inbound {
        #[serde(default)]
        receipt_ms: Option<f64>,
        #[serde(default)]
        adapter_step: bool,
        operation: Option<usize>,
        #[serde(default)]
        reply: Option<RpcReply>,
        #[serde(default)]
        frame: Option<RuntimeFrame>,
        #[serde(default)]
        frames: Option<Vec<RuntimeFrame>>,
        #[serde(default)]
        context: Option<RuntimeContext>,
    },
}
#[derive(Debug, Deserialize, serde::Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
struct ResultEntry {
    operation: usize,
    step: RuntimeStep,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlanError {
    operation: usize,
    code: RuntimeFailureCode,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Expected {
    #[serde(default)]
    plan_errors: Vec<PlanError>,
    results: Vec<ResultEntry>,
    events: Vec<AgentRuntimeEvent>,
}

struct FixturePaths {
    dir: PathBuf,
    manifest: PathBuf,
    declaration: PathBuf,
}
fn paths() -> Vec<FixturePaths> {
    let supplied = [
        "CODETERM_RUNTIME_FIXTURES",
        "CODETERM_RUNTIME_MANIFEST",
        "CODETERM_RUNTIME_DECLARATION",
    ]
    .map(std::env::var_os);
    if supplied.iter().any(Option::is_some) {
        let [dir, manifest, declaration] = supplied.map(|value| {
            PathBuf::from(value.expect("all three explicit runtime fixture paths are required"))
        });
        return vec![FixturePaths {
            dir,
            manifest,
            declaration,
        }];
    }
    let root = PathBuf::from(crate::test_support::fixture_manifest_dir())
        .join("../../..")
        .join("plugins");
    let mut directories: Vec<_> = std::fs::read_dir(root)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.is_dir())
        .collect();
    directories.sort();
    let discovered: Vec<_> = directories
        .into_iter()
        .filter_map(|bundle| {
            let dir = bundle.join("tests/fixtures/runtime");
            let declaration = bundle.join("tests/runtime-manifest.json");
            let manifest = bundle.join("plugin.json");
            (dir.is_dir() && declaration.is_file() && manifest.is_file()).then_some(FixturePaths {
                dir,
                manifest,
                declaration,
            })
        })
        .collect();
    assert!(
        !discovered.is_empty(),
        "runtime fixture inputs must exist and bundles must be built"
    );
    discovered
}

/// The runtime bundle that declares history bounds, with those bounds.
fn history_bounds_inputs() -> (FixturePaths, Value) {
    let inputs = paths()
        .into_iter()
        .find(|input| input.dir.with_file_name("history-bounds.json").is_file())
        .expect("a runtime bundle declares history bounds");
    let sizes = serde_json::from_str(
        &std::fs::read_to_string(inputs.dir.with_file_name("history-bounds.json")).unwrap(),
    )
    .unwrap();
    (inputs, sizes)
}

fn load_provider(manifest_path: &Path, declaration_path: &Path) -> JsProvider {
    let mut raw: Value =
        serde_json::from_str(&std::fs::read_to_string(manifest_path).unwrap()).unwrap();
    let extra: Value =
        serde_json::from_str(&std::fs::read_to_string(declaration_path).unwrap()).unwrap();
    for field in ["agentRuntime", "chatBackend"] {
        raw["capabilities"][field] = extra[field].clone();
    }
    let manifest = PluginManifest::from_json_str(&raw.to_string()).unwrap();
    let bundle = manifest_path.parent().unwrap().join(&manifest.entry);
    let vm = PluginVm::load_with_manifest(
        &manifest.id,
        &bundle,
        serde_json::to_string(&manifest).unwrap(),
    )
    .unwrap();
    JsProvider::new(manifest, Arc::new(vm))
}
fn scenario_paths(dir: &Path) -> Vec<PathBuf> {
    let mut paths: Vec<_> = std::fs::read_dir(dir)
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    paths.sort();
    paths
}
fn fixtures(inputs: &FixturePaths) -> Vec<(PathBuf, Fixture)> {
    fixtures_with_load(inputs, false)
}

fn load_fixture(path: &Path) -> Fixture {
    let pad = std::env::temp_dir().join("runtime-replay-agent-pad");
    assert!(pad.is_absolute());
    let pad_json = serde_json::to_string(&pad).unwrap();
    let raw = std::fs::read_to_string(path).unwrap();
    serde_json::from_str(&raw.replace(r#""/work/agent-pad""#, &pad_json)).unwrap()
}

// captured/load holds rate-measurement recordings: same frame kinds at larger volume, so only benchmarks replay them.
fn fixtures_with_load(inputs: &FixturePaths, load: bool) -> Vec<(PathBuf, Fixture)> {
    let dir = &inputs.dir;
    let mut paths = scenario_paths(dir);
    let declaration: Value =
        serde_json::from_str(&std::fs::read_to_string(&inputs.declaration).unwrap()).unwrap();
    let mut expected: Vec<String> = serde_json::from_value(declaration["scenarios"].clone())
        .expect("bundle must declare its root runtime scenarios");
    assert!(
        !expected.is_empty(),
        "runtime replay must declare scenarios"
    );
    expected.sort();
    assert!(
        !expected.windows(2).any(|pair| pair[0] == pair[1]),
        "runtime scenario declarations must be unique"
    );
    let discovered: Vec<_> = paths
        .iter()
        .map(|path| path.file_name().unwrap().to_str().unwrap().to_owned())
        .collect();
    assert_eq!(
        discovered,
        expected,
        "{} runtime scenario inventory",
        inputs.declaration.display()
    );
    let captures = dir.join("captured");
    if captures.exists() {
        paths.extend(scenario_paths(&captures));
    }
    let load_captures = captures.join("load");
    if load && load_captures.exists() {
        paths.extend(scenario_paths(&load_captures));
    }
    paths
        .into_iter()
        .map(|path| {
            let fixture = load_fixture(&path);
            let mut previous = 0.0;
            for record in &fixture.rpc {
                let (receipt, adapter_step) = match record {
                    Record::Outbound {
                        receipt_ms,
                        adapter_step,
                        ..
                    }
                    | Record::Inbound {
                        receipt_ms,
                        adapter_step,
                        ..
                    } => (receipt_ms, *adapter_step),
                };
                if let Some(receipt) = receipt {
                    assert!(!adapter_step, "an adapter step claims no receipt");
                    assert!(receipt.is_finite() && *receipt >= previous);
                    previous = *receipt;
                } else {
                    assert!(
                        fixture.captured.is_none() || adapter_step,
                        "captured RPC record must have receiptMs or be an adapterStep"
                    );
                }
            }
            (path, fixture)
        })
        .collect()
}

async fn replay(
    provider: &dyn AgentProvider,
    fixture: &Fixture,
    fixture_path: &Path,
    stage: &mut String,
) -> (Vec<ResultEntry>, Vec<AgentRuntimeEvent>) {
    *stage = "fixture schema".into();
    assert_eq!(fixture.schema_version, 1);
    if let Some(capture) = &fixture.captured {
        assert!(
            !capture.cli_version.is_empty()
                && !capture.model.is_empty()
                && !capture.scenario.is_empty()
        );
    }
    let mut histories: HashMap<usize, RuntimeHistory> = HashMap::new();
    let mut plans: HashMap<usize, RuntimePlan> = HashMap::new();
    let mut counts: HashMap<usize, usize> = HashMap::new();
    let mut state = Value::Null;
    let mut binding = None;
    let mut results = Vec::new();
    let mut events = Vec::new();
    for (record_index, record) in fixture.rpc.iter().enumerate() {
        match record {
            Record::Outbound {
                operation, action, ..
            } => {
                *stage = format!("record {record_index} plan operation {operation}");
                let case = fixture
                    .operations
                    .get(*operation)
                    .expect("operation index exists");
                let ctx = case.context.as_ref().unwrap_or(&fixture.context);
                if !plans.contains_key(operation) {
                    assert!(
                        !results
                            .iter()
                            .any(|result: &ResultEntry| result.operation == *operation),
                        "terminal operation must not replay"
                    );
                    plans.insert(
                        *operation,
                        provider.runtime_plan(ctx, &case.operation).await.unwrap(),
                    );
                }
                let mut expected = action.clone();
                if let RuntimeAction::Request { call } = &mut expected {
                    if call.method == "account/rateLimits/read" {
                        call.params = json!({"excludeResetCreditDetails":true});
                    }
                }
                assert_eq!(plans[operation].action, expected);
                if matches!(action, RuntimeAction::QuestionAnswer { .. }) {
                    plans.remove(operation);
                }
            }
            Record::Inbound {
                operation: Some(index),
                reply: Some(reply),
                frame: None,
                frames: None,
                context: None,
                ..
            } => {
                *stage = format!("record {record_index} response operation {index}");
                let case = &fixture.operations[*index];
                let ctx = case.context.as_ref().unwrap_or(&fixture.context);
                let plan = plans
                    .remove(index)
                    .expect("reply must have an outstanding plan");
                let count = counts.entry(*index).or_insert(0);
                *count += 1;
                assert!(*count <= MAX_RUNTIME_STEPS);
                let mut step = provider
                    .runtime_response(ctx, &case.operation, &plan.state, reply)
                    .await
                    .unwrap();
                if let RuntimeStep::Continue {
                    history: Some(chunk),
                    ..
                } = &step
                {
                    histories.entry(*index).or_default().append(chunk.clone());
                }
                if let RuntimeStep::Complete {
                    result:
                        RuntimeResult::HistoryPage {
                            thread_id,
                            next_cursor,
                            ..
                        },
                    ..
                } = &step
                {
                    let thread = thread_id.clone();
                    let cursor = next_cursor.clone();
                    if let RuntimeStep::Complete { result, .. } = &mut step {
                        let mut history = histories.remove(index).unwrap_or_default();
                        history.append(result.clone());
                        *result = history.finish(thread, cursor);
                    }
                }
                if let RuntimeStep::Continue { plan, .. } = &step {
                    plans.insert(*index, plan.clone());
                } else {
                    if let RuntimeStep::Complete {
                        events: Some(response_events),
                        ..
                    } = &step
                    {
                        events.extend(response_events.clone());
                    }
                    results.push(ResultEntry {
                        operation: *index,
                        step,
                    });
                }
            }
            Record::Inbound {
                operation: None,
                reply: None,
                frame,
                frames,
                context,
                ..
            } => {
                *stage = format!("record {record_index} reduce");
                let frames = match (frame, frames) {
                    (Some(frame), None) => std::slice::from_ref(frame),
                    (None, Some(frames)) => frames.as_slice(),
                    _ => panic!("exactly one frame or batch is required"),
                };
                let ctx = context.as_ref().unwrap_or(&fixture.context);
                let authority = (
                    ctx.epoch,
                    ctx.tab_id.clone(),
                    ctx.binding_nonce.clone(),
                    ctx.thread_id.clone(),
                );
                if binding.as_ref() != Some(&authority) {
                    state = Value::Null;
                    binding = Some(authority);
                }
                let reduced = provider.runtime_reduce(ctx, &state, frames).await.unwrap();
                crate::agent_runtime::validate_runtime_reduction(ctx, &reduced).unwrap();
                state = reduced.state;
                events.extend(reduced.events);
            }
            _ => panic!("invalid replay record envelope"),
        }
    }
    for expected in &fixture.expected.plan_errors {
        *stage = format!("plan refusal operation {}", expected.operation);
        let case = &fixture.operations[expected.operation];
        let ctx = case.context.as_ref().unwrap_or(&fixture.context);
        let failure = match provider.runtime_plan(ctx, &case.operation).await {
            Err(failure) => failure,
            Ok(plan) => panic!(
                "{} operation {} must refuse planning, got {:?}",
                fixture_path.display(),
                expected.operation,
                plan
            ),
        };
        assert_eq!(
            failure.code,
            expected.code,
            "{} operation {} plan refusal: {}",
            fixture_path.display(),
            expected.operation,
            failure.message
        );
    }
    *stage = "outstanding plans".into();
    assert!(plans.is_empty(), "every operation must terminate");
    (results, events)
}

// These captures predate host-owned queuing; mirror the JS replay: keep their identities,
// assert the active-turn submit is refused, then admit the same input sequentially.
const PREDATES_HOST_QUEUING: [&str; 3] = [
    "active-error-queued-prompt.json",
    "concurrent-rpc-refusal.json",
    "self-send-overlapping-prompts.json",
];

fn predates_host_queuing(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| PREDATES_HOST_QUEUING.contains(&name))
}

async fn replay_active_input_boundary(
    provider: &dyn AgentProvider,
    fixture: &Fixture,
    stage: &mut String,
) {
    for index in [0, 1] {
        *stage = format!("setup operation {index}");
        let entry = &fixture.operations[index];
        let ctx = entry.context.as_ref().unwrap_or(&fixture.context);
        let reply = fixture
            .rpc
            .iter()
            .find_map(|record| match record {
                Record::Inbound {
                    operation: Some(operation),
                    reply: Some(reply),
                    ..
                } if *operation == index => Some(reply),
                _ => None,
            })
            .expect("setup operation has a recorded reply");
        let plan = provider.runtime_plan(ctx, &entry.operation).await.unwrap();
        let step = provider
            .runtime_response(ctx, &entry.operation, &plan.state, reply)
            .await
            .unwrap();
        assert!(matches!(step, RuntimeStep::Complete { .. }));
    }
    let (first, second) = (&fixture.operations[2], &fixture.operations[3]);
    let first_ctx = first.context.as_ref().unwrap_or(&fixture.context);
    let active = second.context.as_ref().unwrap_or(&fixture.context);
    *stage = "first prompt plan".into();
    let first_plan = provider
        .runtime_plan(first_ctx, &first.operation)
        .await
        .unwrap();
    assert!(matches!(first_plan.action, RuntimeAction::Request { .. }));
    *stage = "active-turn submit refusal".into();
    let failure = provider
        .runtime_plan(active, &second.operation)
        .await
        .expect_err("an active-turn submit without steering must refuse");
    assert_eq!(failure.code, RuntimeFailureCode::ProviderRefused);
    *stage = "first prompt completion".into();
    let done = provider
        .runtime_response(
            first_ctx,
            &first.operation,
            &first_plan.state,
            &RpcReply::Success {
                value: json!({"stopReason":"end_turn"}),
            },
        )
        .await
        .unwrap();
    assert!(matches!(done, RuntimeStep::Complete { .. }));
    *stage = "sequential submit".into();
    let mut sequential = second.operation.clone();
    let RuntimeOperation::SubmitTurn { active_turn_id, .. } = &mut sequential else {
        panic!("expected submit fixture");
    };
    *active_turn_id = None;
    let mut idle = active.clone();
    idle.active_turn_id = None;
    idle.active_turns.clear();
    let plan = provider.runtime_plan(&idle, &sequential).await.unwrap();
    assert!(matches!(plan.action, RuntimeAction::Request { .. }));
}

#[tokio::test]
async fn runtime_shared_provider_fixture_replay() {
    let mut failures = Vec::new();
    for paths in paths() {
        let provider = load_provider(&paths.manifest, &paths.declaration);
        for (path, fixture) in fixtures(&paths) {
            let mut stage = String::from("fixture setup");
            let outcome = AssertUnwindSafe(async {
                if predates_host_queuing(&path) {
                    replay_active_input_boundary(&provider, &fixture, &mut stage).await;
                    eprintln!(
                        "RUNTIME_REPLAY_PASS {} active input refused",
                        path.display()
                    );
                    return;
                }
                let (results, events) = replay(&provider, &fixture, &path, &mut stage).await;
                stage = "result expectation".into();
                assert_eq!(
                    results,
                    fixture.expected.results,
                    "{} results",
                    path.display()
                );
                stage = "event expectation".into();
                assert_eq!(events, fixture.expected.events, "{} events", path.display());
                eprintln!(
                    "RUNTIME_REPLAY_PASS {} operations={} events={}",
                    path.display(),
                    results.len(),
                    events.len()
                );
            })
            .catch_unwind()
            .await;
            if let Err(error) = outcome {
                let message = error
                    .downcast_ref::<String>()
                    .map(String::as_str)
                    .or_else(|| error.downcast_ref::<&str>().copied())
                    .unwrap_or("non-string panic");
                let failure = format!("{} [{stage}]: {message}", path.display());
                eprintln!("RUNTIME_REPLAY_FAIL {failure}");
                failures.push(failure);
            }
        }
    }
    assert!(
        failures.is_empty(),
        "Shared runtime fixture failures ({}):\n{}",
        failures.len(),
        failures.join("\n")
    );
}

fn p99(samples: &mut [Duration]) -> Duration {
    samples.sort();
    samples[(samples.len() * 99).div_ceil(100).saturating_sub(1)]
}

#[tokio::test]
#[ignore = "Manual performance check: absolute wall-clock throughput depends on host load; see the testing skill"]
async fn runtime_quickjs_frame_mapping_benchmark() {
    for paths in paths() {
        benchmark(&paths).await;
    }
}

async fn benchmark(paths: &FixturePaths) {
    let fixtures = fixtures_with_load(paths, true);
    let (rate, peak) = observed_rates(&fixtures);
    let provider = load_provider(&paths.manifest, &paths.declaration);
    let mut batches = Vec::new();
    for (_, fixture) in &fixtures {
        for record in &fixture.rpc {
            if let Record::Inbound {
                operation: None,
                reply: None,
                frame: Some(frame),
                context,
                ..
            } = record
            {
                batches.push((
                    context.as_ref().unwrap_or(&fixture.context).clone(),
                    frame.clone(),
                ));
            }
        }
    }
    assert!(!batches.is_empty());
    let (ctx, frame) = &batches[0];
    let start = Instant::now();
    provider
        .runtime_reduce(ctx, &Value::Null, std::slice::from_ref(frame))
        .await
        .unwrap();
    let first_call = start.elapsed();
    let mut js_samples = Vec::new();
    let start = Instant::now();
    for _ in 0..20 {
        let mut state = Value::Null;
        let mut authority = None;
        for (ctx, frame) in &batches {
            let current = (ctx.epoch, ctx.binding_nonce.clone(), ctx.thread_id.clone());
            if authority.as_ref() != Some(&current) {
                state = Value::Null;
                authority = Some(current);
            }
            let started = Instant::now();
            let mapped = provider
                .runtime_reduce(ctx, &state, std::slice::from_ref(frame))
                .await
                .unwrap();
            js_samples.push(started.elapsed());
            state = mapped.state;
            std::hint::black_box(mapped.events);
        }
    }
    let js_elapsed = start.elapsed();
    let mut native_samples = Vec::new();
    let start = Instant::now();
    for _ in 0..20 {
        let mut state = Value::Null;
        for (_, frame) in &batches {
            let started = Instant::now();
            let mapped = super::native::native_frame_baseline(&state, std::slice::from_ref(frame));
            native_samples.push(started.elapsed());
            state = mapped.state;
            std::hint::black_box(mapped.events);
        }
    }
    let native_elapsed = start.elapsed();
    let frames = js_samples.len();
    let js_fps = frames as f64 / js_elapsed.as_secs_f64();
    let native_fps = frames as f64 / native_elapsed.as_secs_f64();
    eprintln!("RUNTIME_BENCH_PEAK measured_peak_fps={peak:.1} peak_bar_fps={:.1} quickjs_fps={js_fps:.1} peak_headroom_clear={}",peak*2.0,js_fps>=peak*2.0);

    let js_p99 = p99(&mut js_samples);
    let native_p99 = p99(&mut native_samples);
    eprintln!("RUNTIME_BENCH batch_size=1 frames={frames} first_call_ms={:.3} quickjs_fps={js_fps:.1} quickjs_p99_ms={:.3} native_baseline_fps={native_fps:.1} native_baseline_p99_ms={:.3} measured_stream_fps={rate:.1} headroom=2.0 bar_fps={:.1}",first_call.as_secs_f64()*1000.0,js_p99.as_secs_f64()*1000.0,native_p99.as_secs_f64()*1000.0,rate*2.0);
    assert!(
        js_fps >= rate * 2.0,
        "QuickJS must sustain measured streaming rate with 2x headroom"
    );
}

fn receipt(record: &Record) -> Option<f64> {
    match record {
        Record::Outbound { receipt_ms, .. } | Record::Inbound { receipt_ms, .. } => *receipt_ms,
    }
}
fn observed_rates(fixtures: &[(PathBuf, Fixture)]) -> (f64, f64) {
    let mut sustained = 0.0_f64;
    let mut peak = 0.0_f64;
    for (path, fixture) in fixtures {
        if fixture.captured.is_none() {
            continue;
        }
        let start = receipt(fixture.rpc.first().expect("capture contains RPC records")).unwrap();
        let end = receipt(fixture.rpc.last().unwrap()).unwrap();
        let times: Vec<_> = fixture
            .rpc
            .iter()
            .filter_map(|record| match record {
                Record::Inbound {
                    frame: Some(RuntimeFrame::Notification { .. }),
                    receipt_ms: Some(at),
                    ..
                } => Some(*at),
                _ => None,
            })
            .collect();
        let maximum = |duration: f64| {
            std::iter::once(start)
                .chain(times.iter().copied())
                .filter(|at| at + duration <= end)
                .map(|from| {
                    times
                        .iter()
                        .filter(|at| **at >= from && **at < from + duration)
                        .count() as f64
                        / (duration / 1000.0)
                })
                .reduce(f64::max)
        };
        if let Some(rate) = maximum(10000.0) {
            sustained = sustained.max(rate);
        }
        if let Some(rate) = maximum(1000.0) {
            peak = peak.max(rate);
        }
        eprintln!(
            "RUNTIME_CAPTURE_RATE {} sustained_fps={:?} peak_fps={:?}",
            path.display(),
            maximum(10000.0),
            maximum(1000.0)
        );
    }
    assert!(
        sustained.is_finite() && sustained > 0.0 && peak >= sustained,
        "a real complete ten-second streaming capture is required"
    );
    (sustained, peak)
}

#[tokio::test]
async fn runtime_large_history_streams_bounded_quickjs_state() {
    let (inputs, _) = history_bounds_inputs();
    let provider = load_provider(&inputs.manifest, &inputs.declaration);
    let fixture = load_fixture(&inputs.dir.join("resume.json"));
    let context = fixture.context;
    let op = RuntimeOperation::ReadHistory {
        thread_id: context.thread_id.clone().unwrap(),
        cursor: None,
        order: None,
    };
    let plan = provider.runtime_plan(&context, &op).await.unwrap();
    let mut step = provider.runtime_response(&context, &op, &plan.state, &RpcReply::Success { value: json!({"data":[{"id":"long-turn","status":"completed","ignored":"x".repeat(MAX_RUNTIME_STATE_BYTES)}]}) }).await.unwrap();
    let mut history = RuntimeHistory::default();
    for index in 0..80 {
        let RuntimeStep::Continue { plan, .. } = step else {
            panic!("history must continue")
        };
        validate_runtime_state(&plan.state).unwrap();
        assert!(serde_json::to_vec(&plan.state).unwrap().len() < 1024);
        let value = json!({"data":[{"item":{"type":"agentMessage","id":format!("item-{index}"),"text":"x".repeat(8192)}}],"nextCursor":(index < 79).then(|| format!("cursor-{index}"))});
        step = provider
            .runtime_response(&context, &op, &plan.state, &RpcReply::Success { value })
            .await
            .unwrap();
        if let RuntimeStep::Continue {
            history: Some(chunk),
            ..
        } = &step
        {
            history.append(chunk.clone());
        }
    }
    let RuntimeStep::Continue { plan, .. } = step else {
        panic!("expected goal")
    };
    validate_runtime_state(&plan.state).unwrap();
    let complete = provider
        .runtime_response(
            &context,
            &op,
            &plan.state,
            &RpcReply::Error {
                error: RpcFailure {
                    code: -32601,
                    message: "unsupported".into(),
                    data: None,
                },
            },
        )
        .await
        .unwrap();
    let RuntimeStep::Complete { result, .. } = complete else {
        panic!("expected completion")
    };
    history.append(result);
    let result = history.finish(context.thread_id.unwrap(), None);
    assert!(serde_json::to_vec(&result).unwrap().len() > MAX_RUNTIME_STATE_BYTES);
    let RuntimeResult::HistoryPage { items, .. } = result else {
        panic!()
    };
    assert_eq!(items.len(), 80);
    assert_eq!(items.last().unwrap().seq, 80);
}

#[tokio::test]
async fn runtime_multi_mib_history_is_bounded_before_and_after_quickjs() {
    let (inputs, sizes) = history_bounds_inputs();
    let provider = load_provider(&inputs.manifest, &inputs.declaration);
    let fixture = load_fixture(&inputs.dir.join("resume.json"));
    let context = fixture.context;
    let op = RuntimeOperation::ReadHistory {
        thread_id: context.thread_id.clone().unwrap(),
        cursor: None,
        order: None,
    };
    let plan = provider.runtime_plan(&context, &op).await.unwrap();
    let mut step = provider
        .runtime_response(
            &context,
            &op,
            &plan.state,
            &RpcReply::Success {
                value: json!({"data":[{"id":"turn","status":"inProgress","startedAt":1}]}),
            },
        )
        .await
        .unwrap();
    let mut data = vec![
        json!({"item":{"id":"image","type":"userMessage","content":[{"type":"image","url":format!("data:image/png;base64,{}","A".repeat(sizes["imageBytes"].as_u64().unwrap() as usize))}]}}),
        json!({"item":{"id":"tool","type":"commandExecution","command":"cat","aggregatedOutput":"x".repeat(sizes["toolBytes"].as_u64().unwrap() as usize),"status":"completed"}}),
    ];
    data.extend((0..98).map(|index| json!({"item":{"id":format!("item-{index}"),"type":"agentMessage","text":"\u{0001}雪🙂".repeat(2000)}})));
    let mut history = RuntimeHistory::default();
    let mut outputs = 0;
    loop {
        let RuntimeStep::Continue { plan, .. } = step else {
            panic!("expected history continuation")
        };
        let RuntimeAction::Request { call } = &plan.action else {
            panic!("expected request")
        };
        if call.method != "thread/items/list" {
            step = provider
                .runtime_response(
                    &context,
                    &op,
                    &plan.state,
                    &RpcReply::Error {
                        error: RpcFailure {
                            code: -32601,
                            message: "unsupported".into(),
                            data: None,
                        },
                    },
                )
                .await
                .unwrap();
            break;
        }
        outputs += 1;
        assert!(outputs <= 100);
        step = provider
            .runtime_response(
                &context,
                &op,
                &plan.state,
                &RpcReply::Success {
                    value: json!({"data":data}),
                },
            )
            .await
            .unwrap();
        let wire = serde_json::to_vec(&step).unwrap();
        assert!(wire.len() < sizes["chunkBytes"].as_u64().unwrap() as usize);
        validate_runtime_size(&step, MAX_RUNTIME_VALUE_BYTES).unwrap();
        assert!(!String::from_utf8(wire).unwrap().contains("data:image/"));
        if let RuntimeStep::Continue {
            history: Some(chunk),
            ..
        } = &step
        {
            history.append(chunk.clone());
        }
    }
    assert!(outputs > 1);
    let RuntimeStep::Complete { result, .. } = step else {
        panic!("expected completed history")
    };
    history.append(result);
    let RuntimeResult::HistoryPage {
        items, open_items, ..
    } = history.finish(context.thread_id.unwrap(), None)
    else {
        panic!("expected page")
    };
    assert_eq!(items.len(), 100);
    assert_eq!(open_items.len(), 99);
    assert_eq!(items.last().unwrap().seq, 100);
    let wire = serde_json::to_string(&items).unwrap();
    assert!(wire.contains("[image omitted: 6291478 bytes]"));
    assert!(wire.contains("[content truncated: 5242880 bytes total]"));
}
