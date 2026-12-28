use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use axum::{body::Body, http::Request, response::Response, Router};
use parking_lot::Mutex;
use tower::ServiceExt;

use crate::routes::AppState;
use codeterm_service_core::agent::chat_types::{ChatMsg, StructuredChat};
use codeterm_service_core::agent::provider::{
    AgentLaunchParams, AgentProvider, ReadinessStrategy, TaskDelivery,
};
use codeterm_service_core::multiplexer::state::MultiplexerState;
use codeterm_service_core::service::test_fixture::ServiceFixture;

struct TranscriptProvider(Arc<Mutex<HashMap<String, Vec<ChatMsg>>>>);

impl AgentProvider for TranscriptProvider {
    fn id(&self) -> &str {
        "preview-fixture"
    }
    fn display_name(&self) -> &str {
        "Preview Fixture"
    }
    fn build_launch_command(&self, _: &AgentLaunchParams) -> String {
        String::new()
    }
    fn readiness_strategy(&self) -> ReadinessStrategy {
        ReadinessStrategy::FixedDelay {
            duration: std::time::Duration::ZERO,
        }
    }
    fn task_delivery(&self) -> TaskDelivery {
        TaskDelivery::PtyInput
    }
    fn detect_from_title(&self, _: &str) -> bool {
        false
    }
    fn detect_from_output(&self, _: &str) -> bool {
        false
    }
    fn session_file_path(&self, _: &str, _: &str) -> Option<PathBuf> {
        None
    }
    fn detect_session_id(
        &self,
        _: &str,
        _: &[String],
        _: Option<std::time::Duration>,
    ) -> Option<String> {
        None
    }
    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }
    fn uses_structured_chat(&self) -> bool {
        true
    }
    fn read_structured_chat(&self, _: &str, session: &str, _: Option<&str>) -> StructuredChat {
        StructuredChat {
            messages: self.0.lock().get(session).cloned().unwrap_or_default(),
            ..Default::default()
        }
    }
}

fn app_state(fixture: &ServiceFixture) -> AppState {
    let mut config = codeterm_service_core::config::schema::AppConfig::default();
    config.api.token = Some("preview-test-token".into());
    config.api.preview_secret_paths = vec![fixture
        .temp
        .path()
        .join("private")
        .to_string_lossy()
        .into_owned()];
    let config = Arc::new(parking_lot::Mutex::new(config));
    let mut mesh = codeterm_service_core::mesh::MeshManager::new("local-preview-test".into(), 0);
    mesh.disk_persist = false;
    AppState {
        frontend_dev_url: None,
        svc: Arc::new(fixture.service.clone()),
        cron: Arc::new(parking_lot::Mutex::new(
            codeterm_service_core::cron::store::CronStore::new_with_path(
                fixture.temp.path().join("crons.json"),
            ),
        )),
        cron_wake: Default::default(),
        api_port: 0,
        update_state: Arc::new(parking_lot::Mutex::new(codeterm_update::UpdateState {
            install_method: codeterm_update::InstallMethod::Unknown,
            last_check: None,
            last_check_time: None,
            channel: codeterm_update::Channel::default(),
            phase: codeterm_update::UpdatePhase::Idle,
            last_error: None,
            phase_changed_at: None,
            downloaded_bytes: 0,
            download_total_bytes: None,
        })),
        config,
        mesh: Arc::new(parking_lot::Mutex::new(mesh)),
        keepawake: Arc::new(parking_lot::Mutex::new(None)),
        resize_owner: Arc::new(parking_lot::Mutex::new(Default::default())),
        rest_api: Arc::new(codeterm_service_core::startup::RestApiControl::new()),
        test_clock: None,
        events: fixture.service.events.clone(),
        web_dist: None,
    }
}

pub(super) struct Fixture {
    pub app: Router,
    pub owner: String,
    pub sibling: String,
    pub root: PathBuf,
    rows: Arc<Mutex<HashMap<String, Vec<ChatMsg>>>>,
    pub(super) state: AppState,
    // Dropped last, in this order: the router and state above hold files open under pad_data.
    _service: ServiceFixture,
    pad_data: tempfile::TempDir,
}

impl Fixture {
    pub fn new() -> Self {
        let now = std::time::Instant::now();
        Self::with_clock(Arc::new(move || now))
    }

    pub fn with_clock(clock: Arc<dyn Fn() -> std::time::Instant + Send + Sync>) -> Self {
        let (mut mux, owner) = MultiplexerState::new();
        let workspace = mux.find_workspace_for_tab(&owner).unwrap();
        let sibling = mux.create_tab(&workspace).unwrap();
        for id in [&owner, &sibling] {
            let tab = mux.get_tab_mut(id).unwrap();
            tab.agent_type = Some("preview-fixture".into());
            tab.agent_session_id = Some(id.clone());
        }
        let pad_data = tempfile::tempdir().unwrap();
        let data = pad_data.path().join(".domios");
        std::fs::create_dir_all(&data).unwrap();
        let service = ServiceFixture::new_at(mux, &data.canonicalize().unwrap());
        let rows = Arc::new(Mutex::new(HashMap::new()));
        service
            .service
            .agent_registry
            .register_provider(Box::new(TranscriptProvider(rows.clone())));
        let root = codeterm_service_core::service::local_preview::html_preview::preview_test_root(
            service.temp.path(),
        );
        let state = app_state(&service);
        let app = crate::routes::create_router_with_preview_admission(
            state.clone(),
            None,
            Arc::new(super::Admission::with_clock(clock.clone())),
            Arc::new(super::Admission::with_clock(clock)),
        );
        Self {
            _service: service,
            pad_data,
            app,
            owner,
            sibling,
            root,
            rows,
            state,
        }
    }

    pub fn isolated_peer(&self) -> String {
        use codeterm_service_core::mesh::types::{AccessLevel, PairedPeer, RELAY_PROTOCOL_VERSION};
        let (private, public) = codeterm_service_core::mesh::crown::generate_peer_keypair();
        self.state.config.lock().mesh.enabled = true;
        self._service
            .service
            .mux
            .write()
            .get_tab_mut(&self.owner)
            .unwrap()
            .ownership = Some(codeterm_types::pty::RemoteOwnership {
            controller_title: "Preview".into(),
            controller_tab_id: None,
            peer_id: "preview-peer".into(),
            peer_name: "Preview".into(),
            team: None,
        });
        self.state
            .mesh
            .lock()
            .insert_account_peer_for_test(PairedPeer {
                instance_id: "preview-peer".into(),
                instance_name: "Preview".into(),
                addresses: Vec::new(),
                api_port: 0,
                public_key: public,
                paired_at: "now".into(),
                last_seen: None,
                online: true,
                is_primary: false,
                access_level: AccessLevel::AgentIsolated,
                domios_version: None,
                domios_build: None,
                web_ui: None,
                relay_protocol_version: RELAY_PROTOCOL_VERSION,
                consecutive_misses: 0,
                last_active_ms: None,
            });
        private
    }

    pub fn reference(&self, tab: &str, path: &Path) {
        self.rows
            .lock()
            .entry(tab.into())
            .or_default()
            .push(ChatMsg {
                kind: "assistant".into(),
                content: format!(
                    "<ds-document src=\"{}\" />",
                    path.to_string_lossy()
                        .replace('&', "&amp;")
                        .replace('"', "&quot;")
                        .replace('<', "&lt;")
                        .replace('>', "&gt;")
                ),
                ..Default::default()
            });
    }

    pub fn content(&self, session: &str, content: String) {
        self.rows.lock().insert(
            session.into(),
            vec![ChatMsg {
                kind: "assistant".into(),
                content,
                ..Default::default()
            }],
        );
    }

    pub fn user_content(&self, session: &str, content: String) {
        self.rows.lock().insert(
            session.into(),
            vec![ChatMsg {
                kind: "user".into(),
                content,
                ..Default::default()
            }],
        );
    }

    pub fn inbound_content(&self, session: &str, content: String, kind: &str, wire: &str) {
        let mut message = ChatMsg {
            kind: "user".into(),
            content,
            inbound_kind: Some(kind.into()),
            ..Default::default()
        };
        message.refresh_segments_from(wire);
        self.rows.lock().insert(session.into(), vec![message]);
    }

    pub fn bind_session(&self, tab: &str, session: &str) {
        self._service
            .service
            .mux
            .write()
            .get_tab_mut(tab)
            .unwrap()
            .agent_session_id = Some(session.into());
    }

    pub fn write(&self, name: &str, bytes: impl AsRef<[u8]>) -> PathBuf {
        let path = self.root.join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, bytes).unwrap();
        path
    }

    pub fn pad(&self, tab: &str) -> PathBuf {
        self.pad_data
            .path()
            .join(".domios")
            .join("runtime/agent-pads")
            .join(tab)
    }

    pub fn state_data_secret(&self) -> PathBuf {
        self.pad_data.path().join(".domios/secrets/store.json")
    }

    pub async fn post(
        &self,
        tab: &str,
        suffix: &str,
        body: serde_json::Value,
        auth: Option<&str>,
    ) -> Response {
        let mut request = Request::builder()
            .method("POST")
            .uri(format!("/api/tabs/{tab}/preview/{suffix}"))
            .header("content-type", "application/json");
        if let Some(auth) = auth {
            request = request.header("authorization", auth);
        }
        self.app
            .clone()
            .oneshot(request.body(Body::from(body.to_string())).unwrap())
            .await
            .unwrap()
    }

    pub async fn read(&self, tab: &str, path: &Path, kind: &str) -> Response {
        self.post(
            tab,
            "read",
            serde_json::json!({"path": path, "kind": kind}),
            Some("Bearer preview-test-token"),
        )
        .await
    }

    pub fn tab_auth(&self, tab: &str) -> String {
        self.state
            .svc
            .mux
            .write()
            .get_tab_mut(tab)
            .unwrap()
            .session_binding_nonce = Some("preview-nonce".into());
        format!(
            "Bearer {}",
            self.state
                .svc
                .mint_tab_credential(tab, "preview-nonce")
                .unwrap()
        )
    }

    pub async fn read_as_tab(&self, tab: &str, path: &Path, kind: &str) -> Response {
        self.post(
            tab,
            "read",
            serde_json::json!({"path":path,"kind":kind}),
            Some(&self.tab_auth(tab)),
        )
        .await
    }

    pub(super) async fn send(
        &self,
        sender: &str,
        recipient: &str,
        mut body: serde_json::Value,
    ) -> (Response, Vec<String>) {
        let writes =
            self._service
                .bind_recorded_agent_recipient(recipient, recipient, "share-nonce");
        body["source_tab"] = sender.into();
        let request = Request::post(format!("/api/tabs/{recipient}/send"))
            .header("content-type", "application/json")
            .header("authorization", "Bearer preview-test-token")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let delivered = writes.texts.lock().clone();
        (response, delivered)
    }
}

pub(super) fn directory_link(target: &Path, link: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    {
        let mut command = std::process::Command::new("cmd");
        codeterm_service_core::process_util::no_window_std(&mut command);
        let result = command
            .args(["/D", "/C", "mklink", "/J"])
            .arg(link.to_string_lossy().replace('/', "\\"))
            .arg(target.to_string_lossy().replace('/', "\\"))
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "junction fixture failed: {}",
            String::from_utf8_lossy(&result.stderr)
        );
    }
}
