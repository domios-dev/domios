use super::*;
use crate::cdp::{CdpConnection, CdpError, EventStream};
use crate::cdp_wire::CdpEvent;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use tokio::sync::{mpsc, watch};

#[derive(Default)]
struct FakeState {
    next_target: usize,
    targets: HashSet<String>,
    beforeunload_targets: HashSet<String>,
    sessions: HashMap<String, String>,
    requests: Vec<(Option<String>, String, Value)>,
    subscribers: Vec<(EventFilter, mpsc::Sender<Arc<CdpEvent>>)>,
}

struct FakeConnection {
    state: Mutex<FakeState>,
    closed: watch::Sender<Option<String>>,
    fail_metrics: std::sync::atomic::AtomicBool,
    attach_to: Mutex<Option<String>>,
    version_reply: Mutex<Value>,
}

impl FakeConnection {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(FakeState::default()),
            closed: watch::channel(None).0,
            fail_metrics: std::sync::atomic::AtomicBool::new(false),
            attach_to: Mutex::new(None),
            version_reply: Mutex::new(json!({})),
        })
    }

    fn emit(&self, method: &str, session: Option<&str>, params: Value) {
        let event = Arc::new(CdpEvent {
            method: method.into(),
            session_id: session.map(str::to_string),
            params,
        });
        self.state.lock().subscribers.retain(|(filter, sender)| {
            if filter.matches(&event) {
                let _ = sender.try_send(event.clone());
            }
            !sender.is_closed()
        });
    }

    fn count(&self, method: &str) -> usize {
        self.state
            .lock()
            .requests
            .iter()
            .filter(|(_, sent, _)| sent == method)
            .count()
    }

    fn params(&self, method: &str) -> Vec<Value> {
        self.state
            .lock()
            .requests
            .iter()
            .filter(|(_, sent, _)| sent == method)
            .map(|(_, _, params)| params.clone())
            .collect()
    }
}

#[async_trait::async_trait]
impl CdpConnection for FakeConnection {
    fn endpoint(&self) -> &str {
        "ws://127.0.0.1:1/devtools/browser/injected"
    }
    fn closed(&self) -> watch::Receiver<Option<String>> {
        self.closed.subscribe()
    }
    fn close(&self, reason: &str) {
        self.closed.send_replace(Some(reason.into()));
        self.state.lock().subscribers.clear();
    }
    fn subscribe(&self, filter: EventFilter) -> EventStream {
        let (sender, receiver) = mpsc::channel(256);
        self.state.lock().subscribers.push((filter, sender));
        EventStream::from_receiver(receiver)
    }
    async fn send_to(
        &self,
        session: Option<&str>,
        method: &str,
        params: Value,
        _: Duration,
    ) -> Result<Value, CdpError> {
        if let Some(reason) = self.closed.borrow().clone() {
            return Err(CdpError::Closed(reason));
        }
        {
            let mut state = self.state.lock();
            state
                .requests
                .push((session.map(str::to_string), method.into(), params.clone()));
            if let Some(session) = session {
                let live = state
                    .sessions
                    .get(session)
                    .is_some_and(|target| state.targets.contains(target));
                if !live {
                    return Err(CdpError::Closed("target closed".into()));
                }
            }
        }
        match method {
            "Target.createTarget" => {
                let target = {
                    let mut state = self.state.lock();
                    state.next_target += 1;
                    let target = format!("T{}", state.next_target);
                    state.targets.insert(target.clone());
                    target
                };
                self.emit(
                    "Target.targetCreated",
                    None,
                    json!({ "targetInfo": { "targetId": target } }),
                );
                Ok(json!({ "targetId": target }))
            }
            "Target.attachToTarget" => {
                let target = params["targetId"].as_str().unwrap();
                let session = format!("S{target}");
                let attached = self
                    .attach_to
                    .lock()
                    .take()
                    .unwrap_or_else(|| target.into());
                self.state
                    .lock()
                    .sessions
                    .insert(session.clone(), attached.clone());
                self.emit(
                    "Target.attachedToTarget",
                    None,
                    json!({ "sessionId": session, "targetInfo": { "targetId": attached } }),
                );
                Ok(json!({ "sessionId": session }))
            }
            "Target.getTargets" => {
                let mut infos: Vec<Value> = self
                    .state
                    .lock()
                    .targets
                    .iter()
                    .map(|target| {
                        json!({
                            "targetId": target,
                            "type": "page",
                            "title": "",
                            "url": "about:blank",
                            "attached": false
                        })
                    })
                    .collect();
                infos.sort_by(|a, b| a["targetId"].as_str().cmp(&b["targetId"].as_str()));
                Ok(json!({ "targetInfos": infos }))
            }
            "Target.closeTarget" => {
                let target_id = params["targetId"].as_str().unwrap();
                let mut state = self.state.lock();
                if state.beforeunload_targets.contains(target_id) {
                    return Ok(json!({ "success": true }));
                }
                let removed = state.targets.remove(target_id);
                Ok(json!({ "success": removed }))
            }
            "Page.handleJavaScriptDialog" => {
                if params.get("accept").and_then(Value::as_bool) == Some(true) {
                    if let Some(session) = session {
                        let mut state = self.state.lock();
                        if let Some(target_id) = state.sessions.get(session).cloned() {
                            state.beforeunload_targets.remove(&target_id);
                        }
                    }
                }
                Ok(json!({}))
            }
            "Page.crash" => {
                if let Some(session) = session {
                    let mut state = self.state.lock();
                    if let Some(target_id) = state.sessions.get(session).cloned() {
                        state.beforeunload_targets.remove(&target_id);
                    }
                }
                Ok(json!({}))
            }
            "Page.getLayoutMetrics" if self.fail_metrics.load(Ordering::SeqCst) => {
                Err(CdpError::Malformed("injected metrics failure".into()))
            }
            "Page.getLayoutMetrics" => Ok(
                json!({"cssLayoutViewport":{"pageX":0,"pageY":0,"clientWidth":390,"clientHeight":844},"cssContentSize":{"x":0,"y":0,"width":400,"height":1000}}),
            ),
            "Browser.getVersion" => Ok(self.version_reply.lock().clone()),
            "Page.captureScreenshot" => {
                Ok(json!({ "data": if session == Some("ST1") { "QQ==" } else { "Qg==" } }))
            }
            _ => Ok(json!({})),
        }
    }
}

fn hub() -> Arc<FrameHub> {
    FrameHub::new(super::super::screencast::ScreencastParams::new(
        Viewport::default(),
    ))
}

async fn acquire(
    dir: PathBuf,
    connection: Arc<FakeConnection>,
    launches: Arc<AtomicUsize>,
) -> ProfileLease {
    let launch_dir = dir.clone();
    ProfileLease::acquire_with(dir, false, move || async move {
        launches.fetch_add(1, Ordering::SeqCst);
        let client = CdpClient::from_connection(connection);
        let startup_targets = collect_startup_page_targets(&client).await;
        Ok(SharedBrowser {
            client,
            process: None,
            binary: None,
            profile: ProfileKind::Named {
                name: "shared-test".into(),
            },
            dir: launch_dir,
            startup_targets: Mutex::new(startup_targets),
        })
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn two_surfaces_share_connection_with_distinct_targets_frames_and_input() {
    for reverse in [false, true] {
        let dir = PathBuf::from(format!("/fake-profile/{}", uuid::Uuid::new_v4()));
        let connection = FakeConnection::new();
        let launches = Arc::new(AtomicUsize::new(0));
        let first = acquire(dir.clone(), connection.clone(), launches.clone()).await;
        let second = acquire(dir.clone(), connection.clone(), launches.clone()).await;
        assert!(Arc::ptr_eq(&first.browser, &second.browser));
        assert_eq!(launches.load(Ordering::SeqCst), 1);
        let first_hub = hub();
        let second_hub = hub();
        let mut first_frames = first_hub.subscribe();
        let mut second_frames = second_hub.subscribe();
        let first = Arc::new(
            from_lease(first, Viewport::default(), first_hub)
                .await
                .unwrap(),
        );
        let second = Arc::new(
            from_lease(second, Viewport::default(), second_hub)
                .await
                .unwrap(),
        );
        assert_eq!(
            (first.page.target_id(), second.page.target_id()),
            ("T1", "T2")
        );
        assert_eq!(
            (first.page.session_id(), second.page.session_id()),
            ("ST1", "ST2")
        );
        let still_a = tokio::time::timeout(Duration::from_secs(1), first_frames.next())
            .await
            .unwrap()
            .unwrap();
        let still_b = tokio::time::timeout(Duration::from_secs(1), second_frames.next())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (&still_a.frame.jpeg, &still_b.frame.jpeg),
            (&vec![b'A'], &vec![b'B'])
        );
        connection.emit("Page.screencastFrame", Some(first.page.session_id()),
            json!({ "sessionId": 7, "data": "YQ==", "metadata": { "deviceWidth": 1600, "deviceHeight": 900 } }));
        let cast_a = tokio::time::timeout(Duration::from_secs(1), first_frames.next())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cast_a.frame.jpeg, vec![b'a']);
        assert_eq!(second_frames.latest().unwrap().jpeg, vec![b'B']);
        connection.emit("Page.screencastFrame", Some(second.page.session_id()),
            json!({ "sessionId": 8, "data": "Yg==", "metadata": { "deviceWidth": 1600, "deviceHeight": 900 } }));
        let cast_b = tokio::time::timeout(Duration::from_secs(1), second_frames.next())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(cast_b.frame.jpeg, vec![b'b']);
        assert_eq!(first_frames.latest().unwrap().jpeg, vec![b'a']);
        for (page, value) in [(&first.page, 11), (&second.page, 22)] {
            page.send("Input.dispatchMouseEvent", json!({ "x": value }))
                .await
                .unwrap();
        }
        let input: Vec<_> = connection
            .state
            .lock()
            .requests
            .iter()
            .filter(|(_, method, _)| method == "Input.dispatchMouseEvent")
            .cloned()
            .collect();
        assert_eq!(
            input,
            vec![
                (
                    Some("ST1".into()),
                    "Input.dispatchMouseEvent".into(),
                    json!({ "x": 11 })
                ),
                (
                    Some("ST2".into()),
                    "Input.dispatchMouseEvent".into(),
                    json!({ "x": 22 })
                )
            ]
        );
        let (early, survivor) = if reverse {
            (second, first)
        } else {
            (first, second)
        };
        let early_target = early.page.target_id().to_string();
        stop(early).await;
        assert!(!connection.state.lock().targets.contains(&early_target));
        assert_eq!(connection.count("Browser.close"), 0);
        assert!(survivor.is_alive());
        survivor
            .page
            .send("Page.navigate", json!({ "url": "https://survivor.test/" }))
            .await
            .unwrap();
        connection.emit("Page.screencastFrame", Some(survivor.page.session_id()),
            json!({ "sessionId": 9, "data": "Yw==", "metadata": { "deviceWidth": 1600, "deviceHeight": 900 } }));
        let survivor_frames = if reverse {
            &mut first_frames
        } else {
            &mut second_frames
        };
        let surviving_cast = tokio::time::timeout(Duration::from_secs(1), survivor_frames.next())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(surviving_cast.frame.jpeg, vec![b'c']);
        stop(survivor).await;
        assert!(connection.state.lock().targets.is_empty());
        assert_eq!(connection.count("Browser.close"), 1);
        assert!(connection.closed.borrow().is_some());
        assert!(!ProfileLease::leased_dirs().contains(&dir));
    }
}

#[tokio::test]
async fn mismatched_attachment_cannot_stream_another_surfaces_target() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("profile");
    let connection = FakeConnection::new();
    let launches = Arc::new(AtomicUsize::new(0));
    let first = acquire(dir.clone(), connection.clone(), launches.clone()).await;
    let first = Arc::new(from_lease(first, Viewport::default(), hub()).await.unwrap());
    let second = acquire(dir, connection.clone(), launches).await;
    *connection.attach_to.lock() = Some(first.page.target_id().to_string());
    let other_frames = hub();

    let refused = from_lease(second, Viewport::default(), other_frames.clone()).await;

    assert_eq!(
        refused.err().as_deref(),
        Some("CDP session was attached to a different target")
    );
    assert!(other_frames.latest().is_none());
    assert_eq!(
        connection.params("Target.closeTarget"),
        vec![json!({ "targetId": "T2" })]
    );
    first
        .page
        .send("Page.getNavigationHistory", json!({}))
        .await
        .unwrap();
    stop(first).await;
}

#[tokio::test]
async fn already_closed_target_does_not_stop_another_owners_browser() {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("profile");
    let connection = FakeConnection::new();
    let launches = Arc::new(AtomicUsize::new(0));
    let first = acquire(dir.clone(), connection.clone(), launches.clone()).await;
    let second = acquire(dir, connection.clone(), launches).await;
    let first = Arc::new(from_lease(first, Viewport::default(), hub()).await.unwrap());
    let second = Arc::new(
        from_lease(second, Viewport::default(), hub())
            .await
            .unwrap(),
    );
    assert!(connection
        .state
        .lock()
        .targets
        .remove(first.page.target_id()));
    stop(first).await;
    assert_eq!(connection.count("Browser.close"), 0);
    assert!(second.is_alive());
    stop(second).await;
    assert_eq!(connection.count("Browser.close"), 1);
}

#[tokio::test]
async fn browser_status_observes_connection_loss_with_its_reason() {
    let root = tempfile::tempdir().unwrap();
    let connection = FakeConnection::new();
    let lease = acquire(
        root.path().join("profile"),
        connection.clone(),
        Arc::new(AtomicUsize::new(0)),
    )
    .await;
    let host = crate::BrowserHost::new(crate::BrowserHostConfig::under_data_dir(root.path()));
    host.install(from_lease(lease, Viewport::default(), hub()).await.unwrap());
    assert_eq!(host.status(), crate::BrowserStatus::Running);
    connection.close("fixture Chromium connection ended");
    assert_eq!(
        host.status(),
        crate::BrowserStatus::Error("fixture Chromium connection ended".into())
    );
    host.close().await;
}

#[tokio::test]
async fn browser_reuse_skips_admission_but_dead_runtime_requires_it() {
    let root = tempfile::tempdir().unwrap();
    let connection = FakeConnection::new();
    let lease = acquire(
        root.path().join("profile"),
        connection.clone(),
        Arc::new(AtomicUsize::new(0)),
    )
    .await;
    let host = crate::BrowserHost::new(crate::BrowserHostConfig::under_data_dir(root.path()));
    host.install(from_lease(lease, Viewport::default(), hub()).await.unwrap());
    let calls = AtomicUsize::new(0);
    let options = crate::OpenOptions {
        profile: "shared-test".into(),
        width: 1280.0,
        height: 720.0,
        dpr: 1.0,
    };
    let opened = host
        .open_with_admission(options.clone(), false, || async {
            calls.fetch_add(1, Ordering::SeqCst);
            Err("browser_runtime_missing: install or recheck".to_string())
        })
        .await
        .unwrap();
    assert!(opened.reused);
    assert_eq!(calls.load(Ordering::SeqCst), 0);
    let unchanged = host
        .use_profile_with_admission("shared-test", || async {
            calls.fetch_add(1, Ordering::SeqCst);
            Err("browser_runtime_missing: install or recheck".to_string())
        })
        .await
        .unwrap();
    assert!(unchanged.reused);
    let refused = host
        .use_profile_with_admission("another-profile", || async {
            calls.fetch_add(1, Ordering::SeqCst);
            Err("browser_runtime_missing: install or recheck".to_string())
        })
        .await
        .unwrap_err();
    assert_eq!(refused, "browser_runtime_missing: install or recheck");
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(host.status(), crate::BrowserStatus::Running);
    connection.close("fixture crash");
    assert!(host.page().is_some());
    let error = host
        .open_with_admission(options, false, || async {
            calls.fetch_add(1, Ordering::SeqCst);
            Err("browser_runtime_missing: install or recheck".to_string())
        })
        .await
        .unwrap_err();
    assert_eq!(error, "browser_runtime_missing: install or recheck");
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    host.close().await;
}

#[tokio::test]
async fn crash_retires_all_old_leases_and_relaunch_survives_stale_close() {
    let dir = PathBuf::from(format!("/fake-profile/{}", uuid::Uuid::new_v4()));
    let dead = FakeConnection::new();
    let launches = Arc::new(AtomicUsize::new(0));
    let first = acquire(dir.clone(), dead.clone(), launches.clone()).await;
    let second = acquire(dir.clone(), dead.clone(), launches.clone()).await;
    let first = Arc::new(from_lease(first, Viewport::default(), hub()).await.unwrap());
    let second = Arc::new(
        from_lease(second, Viewport::default(), hub())
            .await
            .unwrap(),
    );
    let mut first_events = first.page.subscribe_session(&[]);
    let mut second_events = second.page.subscribe_session(&[]);
    dead.close("injected process crash");
    assert!(!first.is_alive());
    assert!(!second.is_alive());
    assert!(first_events.recv().await.is_none());
    assert!(second_events.recv().await.is_none());
    let replacement = FakeConnection::new();
    let next = acquire(dir, replacement.clone(), launches.clone()).await;
    assert_eq!(launches.load(Ordering::SeqCst), 2);
    stop(first).await;
    stop(second).await;
    assert!(next.browser.is_alive());
    assert_eq!(replacement.count("Browser.close"), 0);
    next.release(CLOSE_DEADLINE).await;
    assert_eq!(replacement.count("Browser.close"), 1);
}

#[tokio::test]
async fn ephemeral_instance_profiles_refuse_removal_until_last_lease_closes() {
    let root = tempfile::tempdir().unwrap();
    let layout = ProfileLayout::new(root.path().to_path_buf());
    layout
        .prepare_instance("qa", "http://localhost:7686", true)
        .unwrap();
    let dir = layout.profiles_dir().join("qa");
    let connection = FakeConnection::new();
    let launches = Arc::new(AtomicUsize::new(0));
    let first = acquire(dir.clone(), connection.clone(), launches.clone()).await;
    let second = acquire(dir.clone(), connection.clone(), launches).await;
    assert!(crate::profile::delete_named_profile(&layout, "qa")
        .await
        .unwrap_err()
        .contains("in use"));
    first.release(CLOSE_DEADLINE).await;
    assert!(dir.exists());
    second.release(CLOSE_DEADLINE).await;
    assert!(!dir.exists());
}

#[tokio::test]
async fn temporary_mobile_capture_restores_previous_metrics_after_success_and_failure() {
    for fail in [false, true] {
        let root = tempfile::tempdir().unwrap();
        let connection = FakeConnection::new();
        let lease = acquire(
            root.path().join("profile"),
            connection.clone(),
            Arc::new(AtomicUsize::new(0)),
        )
        .await;
        let host = crate::BrowserHost::new(crate::BrowserHostConfig::under_data_dir(root.path()));
        let runtime = from_lease(lease, Viewport::default(), hub()).await.unwrap();
        host.install(runtime);
        connection.fail_metrics.store(fail, Ordering::SeqCst);
        let result = host
            .capture_with_viewport(
                Viewport {
                    width: 390,
                    height: 844,
                    dpr: 2.0,
                    mobile: true,
                },
                false,
            )
            .await;
        assert_eq!(result.is_err(), fail);
        if let Ok(shot) = result {
            assert_eq!(shot["metrics"]["cssContentSize"]["width"], 400);
            assert_eq!(shot["metrics"]["devicePixelRatio"], 2.0);
            let requests = connection.state.lock().requests.clone();
            let capture = requests
                .iter()
                .rev()
                .find(|(_, method, _)| method == "Page.captureScreenshot")
                .unwrap();
            assert_eq!(
                capture.2["clip"],
                json!({"x":0.0,"y":0.0,"width":390.0,"height":844.0,"scale":1})
            );
        }
        let metrics: Vec<_> = connection
            .state
            .lock()
            .requests
            .iter()
            .filter(|(_, method, _)| method == "Emulation.setDeviceMetricsOverride")
            .map(|(_, _, params)| params.clone())
            .collect();
        assert_eq!(metrics[metrics.len() - 2]["mobile"], true);
        assert_eq!(
            metrics.last().unwrap(),
            &json!({"width":1600,"height":900,"deviceScaleFactor":1.0,"mobile":false,"screenWidth":1600,"screenHeight":900})
        );
        assert_eq!(host.viewport(), Viewport::default());
        assert_eq!(
            connection.params("Emulation.setEmitTouchEventsForMouse"),
            vec![
                json!({"enabled":false,"configuration":"mobile"}),
                json!({"enabled":true,"configuration":"mobile"}),
                json!({"enabled":false,"configuration":"mobile"}),
            ]
        );
        assert_eq!(
            connection.params("Emulation.setTouchEmulationEnabled"),
            vec![
                json!({"enabled":false}),
                json!({"enabled":true,"maxTouchPoints":5}),
                json!({"enabled":false}),
            ]
        );
        host.close().await;
    }
}

#[tokio::test]
async fn owned_viewport_touch_mode_tracks_changes_and_attached_targets_are_untouched() {
    let root = tempfile::tempdir().unwrap();
    let connection = FakeConnection::new();
    let lease = acquire(
        root.path().join("profile"),
        connection.clone(),
        Arc::new(AtomicUsize::new(0)),
    )
    .await;
    let host = crate::BrowserHost::new(crate::BrowserHostConfig::under_data_dir(root.path()));
    let runtime = from_lease(lease, Viewport::default(), hub()).await.unwrap();
    let client = runtime.client.clone();
    let page = runtime.page.clone();
    host.install(runtime);
    for mobile in [true, false] {
        host.set_device_viewport(
            crate::ViewportRequest {
                width: 380.0,
                height: 844.0,
                dpr: 2.0,
            },
            mobile,
        )
        .await
        .unwrap();
    }
    assert_eq!(
        connection.params("Emulation.setEmitTouchEventsForMouse"),
        vec![
            json!({"enabled":false,"configuration":"mobile"}),
            json!({"enabled":true,"configuration":"mobile"}),
            json!({"enabled":false,"configuration":"mobile"}),
        ]
    );
    assert_eq!(
        connection.params("Emulation.setTouchEmulationEnabled"),
        vec![
            json!({"enabled":false}),
            json!({"enabled":true,"maxTouchPoints":5}),
            json!({"enabled":false}),
        ]
    );
    connection.state.lock().requests.clear();
    prepare_target(&client, page.target_id(), None)
        .await
        .unwrap();
    assert!(!connection
        .state
        .lock()
        .requests
        .iter()
        .any(|(_, method, _)| method.starts_with("Emulation.")));
    host.close().await;
}

#[tokio::test]
async fn ordinary_owned_captures_resolve_css_bounds_but_attached_captures_pass_through() {
    let root = tempfile::tempdir().unwrap();
    let connection = FakeConnection::new();
    let lease = acquire(
        root.path().join("profile"),
        connection.clone(),
        Arc::new(AtomicUsize::new(0)),
    )
    .await;
    let host = crate::BrowserHost::new(crate::BrowserHostConfig::under_data_dir(root.path()));
    let runtime = from_lease(lease, Viewport::default(), hub()).await.unwrap();
    let page = runtime.page.clone();
    host.install(runtime);
    for owned in [true, false] {
        if !owned {
            *host.viewport.lock() = crate::viewport::ViewportModel::new(
                crate::viewport::ViewportMode::Attached,
                Viewport::default(),
            );
        }
        let start = connection.state.lock().requests.len();
        host.capture_screenshot(&page, json!({"format":"png","captureBeyondViewport":false}))
            .await
            .unwrap();
        let requests = connection.state.lock().requests[start..].to_vec();
        assert_eq!(
            requests
                .iter()
                .any(|(_, method, _)| method == "Page.getLayoutMetrics"),
            owned
        );
        let capture = requests
            .iter()
            .find(|(_, method, _)| method == "Page.captureScreenshot")
            .unwrap();
        assert_eq!(capture.2.get("clip").is_some(), owned);
        if owned {
            assert_eq!(
                capture.2["clip"],
                json!({"x":0.0,"y":0.0,"width":390.0,"height":844.0,"scale":1})
            );
        } else {
            assert_eq!(
                capture.2,
                json!({"format":"png","captureBeyondViewport":false})
            );
        }
    }
    host.close().await;
}

#[tokio::test]
async fn owned_hidpi_emulation_follows_scroll_and_keeps_frames_in_css_coordinates() {
    let root = tempfile::tempdir().unwrap();
    let connection = FakeConnection::new();
    let lease = acquire(
        root.path().join("profile"),
        connection.clone(),
        Arc::new(AtomicUsize::new(0)),
    )
    .await;
    let host = crate::BrowserHost::new(crate::BrowserHostConfig::under_data_dir(root.path()));
    let mut viewport = Viewport {
        width: 1320,
        height: 996,
        dpr: 1.25,
        mobile: false,
    };
    host.set_viewport(crate::ViewportRequest {
        width: 1320.0,
        height: 996.0,
        dpr: viewport.dpr,
    })
    .await
    .unwrap();
    let mut viewer = host.subscribe_screencast();
    let runtime = from_lease(lease, viewport, host.frames.clone())
        .await
        .unwrap();
    let page = runtime.page.clone();
    host.install(runtime);
    for dpr in [1.25, 1.5, 2.0] {
        if viewport.dpr != dpr {
            viewport.dpr = dpr;
            host.set_viewport(crate::ViewportRequest {
                width: 1320.0,
                height: 996.0,
                dpr,
            })
            .await
            .unwrap();
        }
        let still = tokio::time::timeout(Duration::from_secs(1), viewer.next())
            .await
            .unwrap()
            .unwrap();
        assert!(still.frame.still);
        assert_eq!(
            (
                still.frame.metadata.device_width,
                still.frame.metadata.device_height
            ),
            (1320.0, 996.0)
        );
        // Chrome 157 reports CSS-pixel metadata at any emulated density once the viewport is unpinned.
        for ack in 1..=3 {
            connection.emit("Page.screencastFrame", Some(page.session_id()), json!({
                "sessionId": ack, "data": "TA==",
                "metadata": { "deviceWidth": 1320.0, "deviceHeight": 996.0, "scrollOffsetY": 4000.0 }
            }));
            let live = tokio::time::timeout(Duration::from_secs(1), viewer.next())
                .await
                .unwrap()
                .unwrap();
            assert!(!live.frame.still);
            assert_eq!(live.frame.jpeg, vec![b'L']);
            assert_eq!(
                (
                    live.frame.metadata.device_width,
                    live.frame.metadata.device_height
                ),
                (1320.0, 996.0)
            );
            assert_eq!(live.frame.metadata.scroll_offset_y, 4000.0);
        }
        let requests = connection.state.lock().requests.clone();
        let metrics = requests
            .iter()
            .rev()
            .find(|(_, method, _)| method == "Emulation.setDeviceMetricsOverride")
            .unwrap();
        assert_eq!(metrics.2["deviceScaleFactor"], dpr);
        assert!(
            metrics.2.get("viewport").is_none(),
            "a pinned viewport rect blanks the page past one scroll height"
        );
        let start = requests
            .iter()
            .rev()
            .find(|(_, method, _)| method == "Page.startScreencast")
            .unwrap();
        let (width, height) = viewport.device_size();
        assert_eq!(start.2["maxWidth"], width);
        assert_eq!(start.2["maxHeight"], height);
    }
    host.close().await;
}

#[tokio::test]
async fn startup_blank_target_is_closed_on_first_bind_and_last_close_stops_browser() {
    let dir = PathBuf::from(format!("/fake-profile/{}", uuid::Uuid::new_v4()));
    let connection = FakeConnection::new();
    connection.state.lock().targets.insert("T0".into());
    let launches = Arc::new(AtomicUsize::new(0));

    let first = acquire(dir.clone(), connection.clone(), launches.clone()).await;
    let second = acquire(dir.clone(), connection.clone(), launches.clone()).await;
    assert_eq!(launches.load(Ordering::SeqCst), 1);

    let first = Arc::new(from_lease(first, Viewport::default(), hub()).await.unwrap());
    let second = Arc::new(
        from_lease(second, Viewport::default(), hub())
            .await
            .unwrap(),
    );

    let live_targets: HashSet<String> = connection.state.lock().targets.clone();
    assert_eq!(
        live_targets,
        HashSet::from(["T1".to_string(), "T2".to_string()]),
        "unowned startup about:blank target must be closed once an owned page target binds"
    );

    stop(first).await;
    assert_eq!(
        connection.state.lock().targets,
        HashSet::from(["T2".to_string()])
    );
    assert_eq!(connection.count("Browser.close"), 0);
    assert!(second.is_alive());

    stop(second).await;
    assert!(connection.state.lock().targets.is_empty());
    assert_eq!(connection.count("Browser.close"), 1);
    assert!(connection.closed.borrow().is_some());
    assert!(!ProfileLease::leased_dirs().contains(&dir));
}

#[tokio::test]
async fn closing_beforeunload_target_accepts_dialog_and_preserves_sibling() {
    let dir = PathBuf::from(format!("/fake-profile/{}", uuid::Uuid::new_v4()));
    let connection = FakeConnection::new();
    let launches = Arc::new(AtomicUsize::new(0));

    let first = acquire(dir.clone(), connection.clone(), launches.clone()).await;
    let second = acquire(dir.clone(), connection.clone(), launches).await;
    let first = Arc::new(from_lease(first, Viewport::default(), hub()).await.unwrap());
    let second = Arc::new(
        from_lease(second, Viewport::default(), hub())
            .await
            .unwrap(),
    );

    connection
        .state
        .lock()
        .beforeunload_targets
        .insert(first.page.target_id().to_string());

    stop(first).await;
    assert_eq!(
        connection.state.lock().targets,
        HashSet::from(["T2".to_string()]),
        "beforeunload-guarded target must close after dismissing its dialog"
    );
    assert_eq!(connection.count("Page.handleJavaScriptDialog"), 1);
    assert_eq!(connection.count("Browser.close"), 0);
    assert!(second.is_alive());

    stop(second).await;
    assert!(connection.state.lock().targets.is_empty());
    assert_eq!(connection.count("Browser.close"), 1);
    assert!(!ProfileLease::leased_dirs().contains(&dir));
}

#[tokio::test]
async fn discarding_beforeunload_target_tears_down_without_answering_dialog() {
    let dir = PathBuf::from(format!("/fake-profile/{}", uuid::Uuid::new_v4()));
    let connection = FakeConnection::new();
    let launches = Arc::new(AtomicUsize::new(0));

    let only = acquire(dir.clone(), connection.clone(), launches).await;
    let only = Arc::new(from_lease(only, Viewport::default(), hub()).await.unwrap());
    connection
        .state
        .lock()
        .beforeunload_targets
        .insert(only.page.target_id().to_string());

    stop_discard(&only).await.unwrap();
    assert_eq!(connection.count("Page.handleJavaScriptDialog"), 0);
    assert_eq!(connection.count("Page.crash"), 1);
    assert_eq!(connection.count("Target.closeTarget"), 2);
    assert_eq!(connection.count("Browser.close"), 1);
    assert!(connection.state.lock().targets.is_empty());
    assert!(connection.closed.borrow().is_some());
    assert!(!ProfileLease::leased_dirs().contains(&dir));
}

#[tokio::test]
async fn discarding_shared_beforeunload_target_refuses_without_crashing_sibling_or_dropping_lease()
{
    let dir = PathBuf::from(format!("/fake-profile/{}", uuid::Uuid::new_v4()));
    let connection = FakeConnection::new();
    let launches = Arc::new(AtomicUsize::new(0));

    let first = acquire(dir.clone(), connection.clone(), launches.clone()).await;
    let second = acquire(dir.clone(), connection.clone(), launches).await;
    let first = Arc::new(from_lease(first, Viewport::default(), hub()).await.unwrap());
    let second = Arc::new(
        from_lease(second, Viewport::default(), hub())
            .await
            .unwrap(),
    );

    connection
        .state
        .lock()
        .beforeunload_targets
        .insert(first.page.target_id().to_string());

    let error = stop_discard(&first).await.unwrap_err();
    assert!(error.contains("shared browser profile"), "{error}");
    assert_eq!(connection.count("Page.handleJavaScriptDialog"), 0);
    assert_eq!(connection.count("Page.crash"), 0);
    assert_eq!(
        connection.state.lock().targets,
        HashSet::from(["T1".to_string(), "T2".to_string()])
    );
    assert!(first.is_alive());
    assert!(second.is_alive());
    assert!(ProfileLease::leased_dirs().contains(&dir));

    stop(second).await;
    assert_eq!(
        connection.state.lock().targets,
        HashSet::from(["T1".to_string()])
    );
    // Once siblings close, the remaining sole lease can discard cleanly via Page.crash + Browser.close.
    stop_discard(&first).await.unwrap();
    assert_eq!(connection.count("Page.handleJavaScriptDialog"), 0);
    assert_eq!(connection.count("Page.crash"), 1);
    assert_eq!(connection.count("Browser.close"), 1);
    assert!(connection.state.lock().targets.is_empty());
    assert!(!ProfileLease::leased_dirs().contains(&dir));
}

#[tokio::test]
async fn discarding_target_that_stays_open_keeps_lease_and_returns_error() {
    let dir = PathBuf::from(format!("/fake-profile/{}", uuid::Uuid::new_v4()));
    let connection = FakeConnection::new();
    let launches = Arc::new(AtomicUsize::new(0));

    let only = acquire(dir.clone(), connection.clone(), launches).await;
    let only = Arc::new(from_lease(only, Viewport::default(), hub()).await.unwrap());
    connection
        .state
        .lock()
        .beforeunload_targets
        .insert(only.page.target_id().to_string());
    // Dropping the lease's session_id simulates a target that cannot be crashed.
    only.lease.lock().as_mut().unwrap().session_id = None;

    let error = stop_discard(&only).await.unwrap_err();
    assert!(error.contains("discard_failed"), "{error}");
    assert_eq!(connection.count("Page.handleJavaScriptDialog"), 0);
    assert_eq!(connection.count("Browser.close"), 0);
    assert!(only.lease.lock().is_some());
    assert!(ProfileLease::leased_dirs().contains(&dir));

    // Clean teardown restores everything.
    stop(only).await;
    assert!(!ProfileLease::leased_dirs().contains(&dir));
}

#[tokio::test]
async fn owned_target_applies_chrome_identity_and_metadata_without_touching_attached() {
    let dir = PathBuf::from(format!("/fake-profile/{}", uuid::Uuid::new_v4()));
    let connection = FakeConnection::new();
    *connection.version_reply.lock() = json!({
        "product": "HeadlessChrome/158.0.8127.89",
        "userAgent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/158.0.0.0 Safari/537.36"
    });
    let lease = acquire(dir, connection.clone(), Arc::new(AtomicUsize::new(0))).await;
    let runtime = Arc::new(from_lease(lease, Viewport::default(), hub()).await.unwrap());
    let overrides = connection.params("Emulation.setUserAgentOverride");
    assert_eq!(overrides.len(), 1);
    assert_eq!(connection.count("Network.setUserAgentOverride"), 0);
    assert_eq!(
        overrides[0]["userAgent"],
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
    );
    assert!(overrides[0].get("acceptLanguage").is_none());
    let metadata = &overrides[0]["userAgentMetadata"];
    assert_eq!(metadata["fullVersion"], "158.0.8127.89");
    assert_eq!(metadata["mobile"], false);
    assert_eq!(metadata["wow64"], false);
    assert!(metadata["brands"]
        .as_array()
        .is_some_and(|brands| brands.iter().any(|entry| entry["brand"] == "Google Chrome")));
    assert!(metadata["fullVersionList"]
        .as_array()
        .is_some_and(|brands| brands
            .iter()
            .any(|entry| entry["version"] == "158.0.8127.89")));

    connection.state.lock().requests.clear();
    prepare_target(&runtime.client, runtime.page.target_id(), None)
        .await
        .unwrap();
    assert_eq!(connection.count("Emulation.setUserAgentOverride"), 0);
    stop(runtime).await;
}
