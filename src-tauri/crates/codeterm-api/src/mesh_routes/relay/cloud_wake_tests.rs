use std::collections::{BTreeMap, VecDeque};
use std::net::{Ipv4Addr, SocketAddrV4};
use std::sync::{
    atomic::{AtomicBool, AtomicUsize, Ordering},
    Arc,
};
use std::time::Duration;

use async_trait::async_trait;
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use codeterm_mesh::{account_mesh::BoxFuture, cloud_ingress::CloudRoute};
use codeterm_service_core::{
    mesh::{
        crown::{self, AuthenticatedAgent, AuthenticatedOrigin},
        types::{AccessLevel, PairedPeer, RelayCommand, RelayResponse, RELAY_PROTOCOL_VERSION},
    },
    multiplexer::state::MultiplexerState,
    service::{
        chat_send_transaction::ChatSendState,
        cloud_machines::{
            CloudEndpoint, CloudError, CloudLifecycleState, CloudMachineController,
            CloudMachineRecord, CloudMachineStore, CloudOwnershipReceipt, CloudProvisioningPort,
            CloudRate, CloudSleepMode, CloudUsageSummary, ProvisionedLease, ProvisionedMachine,
            ProvisioningCreateRequest, SystemClock,
        },
        test_fixture::ServiceFixture,
    },
};
use parking_lot::Mutex;
use serde_json::{json, Value};
use tokio::sync::Notify;
use tower::ServiceExt;

use crate::{
    cloud_routes::{
        wake_machine_for_use, CloudEndpointPublisherOverride, CloudProvisioningOverride,
        MeshPeerControlAdapter,
    },
    mesh_routes::relay::{
        CloudIngressConnector, CloudIngressConnectorOverride, CloudIngressSendError,
    },
    routes::{self, AppState},
};

#[derive(Clone)]
struct RecordedCall {
    command: RelayCommand,
    signed_token: String,
}

type ReplyFn =
    Box<dyn Fn(&RelayCommand) -> Result<RelayResponse, CloudIngressSendError> + Send + Sync>;

struct FakeCloudChannel {
    calls: Mutex<Vec<RecordedCall>>,
    replies: Mutex<VecDeque<ReplyFn>>,
    calls_notify: Arc<Notify>,
}

impl FakeCloudChannel {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            calls: Mutex::new(Vec::new()),
            replies: Mutex::new(VecDeque::new()),
            calls_notify: Arc::new(Notify::new()),
        })
    }

    fn push_reply<F>(&self, reply: F)
    where
        F: Fn(&RelayCommand) -> Result<RelayResponse, CloudIngressSendError>
            + Send
            + Sync
            + 'static,
    {
        self.replies.lock().push_back(Box::new(reply));
    }

    fn recorded(&self) -> Vec<RecordedCall> {
        self.calls.lock().clone()
    }

    async fn wait_for_calls(&self, expected: usize) {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let notified = self.calls_notify.notified();
                tokio::pin!(notified);
                notified.as_mut().enable();
                if self.calls.lock().len() >= expected {
                    return;
                }
                notified.await;
            }
        })
        .await
        .expect("timed out waiting for fake cloud channel call");
    }
}

impl CloudIngressConnector for FakeCloudChannel {
    fn send_relay(
        &self,
        _mesh: codeterm_mesh::MeshState,
        _route: CloudRoute,
        _installation_id: String,
        command: RelayCommand,
        signed_token: String,
    ) -> BoxFuture<'_, Result<RelayResponse, CloudIngressSendError>> {
        self.calls.lock().push(RecordedCall {
            command: command.clone(),
            signed_token,
        });
        let reply = self.replies.lock().pop_front().map(|f| f(&command));
        let notify = Arc::clone(&self.calls_notify);
        Box::pin(async move {
            notify.notify_waiters();
            reply.unwrap_or_else(|| {
                Ok(RelayResponse {
                    ok: true,
                    status: 200,
                    data: Some(json!({ "ok": true, "delivery": "sent" })),
                    error: None,
                })
            })
        })
    }
}

struct FakeWakeProvisioning {
    endpoint: CloudEndpoint,
    wakes: AtomicUsize,
    usage_calls: AtomicUsize,
    usage: Mutex<Result<CloudUsageSummary, CloudError>>,
    allow_wake: AtomicBool,
    wake_gate: Notify,
    ingress_ready_at: Mutex<Option<u64>>,
}

impl FakeWakeProvisioning {
    fn new(endpoint: CloudEndpoint) -> Arc<Self> {
        Arc::new(Self {
            endpoint,
            wakes: AtomicUsize::new(0),
            usage_calls: AtomicUsize::new(0),
            usage: Mutex::new(Ok(CloudUsageSummary::default())),
            allow_wake: AtomicBool::new(false),
            wake_gate: Notify::new(),
            ingress_ready_at: Mutex::new(None),
        })
    }

    fn release_wake(&self) {
        self.allow_wake.store(true, Ordering::SeqCst);
        self.wake_gate.notify_waiters();
    }
}

#[async_trait]
impl CloudProvisioningPort for FakeWakeProvisioning {
    async fn create(
        &self,
        _: &ProvisioningCreateRequest,
    ) -> Result<ProvisionedMachine, CloudError> {
        Err(CloudError::Internal("unused in wake test".into()))
    }

    async fn wake(
        &self,
        machine_id: &str,
        _request_id: &str,
    ) -> Result<ProvisionedMachine, CloudError> {
        loop {
            let notified = self.wake_gate.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if self.allow_wake.load(Ordering::SeqCst) {
                break;
            }
            notified.await;
        }
        self.wakes.fetch_add(1, Ordering::SeqCst);
        Ok(ProvisionedMachine {
            ingress_ready_at: *self.ingress_ready_at.lock(),
            machine_id: machine_id.to_owned(),
            provider: "managed".into(),
            endpoint: self.endpoint.clone(),
            size: "small".into(),
            rate: CloudRate {
                amount: 0.05,
                currency: "USD".into(),
                credits_per_hour: Some(0.05),
            },
            sleep_mode: CloudSleepMode::Stop,
            lease_id: "lease-wake-1".into(),
            lease_expires_at_ms: 9_999_999_999_000,
        })
    }

    async fn sleep(&self, _: &str, _: &str) -> Result<CloudSleepMode, CloudError> {
        Ok(CloudSleepMode::Stop)
    }

    async fn delete(&self, _: &str, _: &str) -> Result<(), CloudError> {
        Ok(())
    }

    async fn renew_lease(
        &self,
        machine_id: &str,
        lease_id: &str,
        _: &str,
    ) -> Result<ProvisionedLease, CloudError> {
        Ok(ProvisionedLease {
            machine_id: machine_id.to_owned(),
            lease_id: lease_id.to_owned(),
            lease_expires_at_ms: 9_999_999_999_000,
        })
    }

    async fn usage(&self) -> Result<CloudUsageSummary, CloudError> {
        self.usage_calls.fetch_add(1, Ordering::SeqCst);
        self.usage.lock().clone()
    }
}

fn setup_cloud_peer(
    fixture: &ServiceFixture,
    instance_id: &str,
    endpoint: CloudEndpoint,
    initial_state: CloudLifecycleState,
) -> (
    AppState,
    String,
    tempfile::TempDir,
    Arc<CloudMachineController>,
    Arc<FakeWakeProvisioning>,
    Arc<FakeCloudChannel>,
) {
    setup_cloud_peer_with_seed(fixture, instance_id, endpoint, initial_state, true, None)
}

fn setup_cloud_peer_with_seed(
    fixture: &ServiceFixture,
    instance_id: &str,
    endpoint: CloudEndpoint,
    initial_state: CloudLifecycleState,
    seed_endpoint_record: bool,
    stored_endpoint: Option<CloudEndpoint>,
) -> (
    AppState,
    String,
    tempfile::TempDir,
    Arc<CloudMachineController>,
    Arc<FakeWakeProvisioning>,
    Arc<FakeCloudChannel>,
) {
    let state = crate::test_support::app_state(fixture);
    state.config.lock().api.token = Some("owner-secret".into());
    state.config.lock().mesh.enabled = true;
    let (key, public) = crown::generate_peer_keypair();
    let (_, cloud_pub) = crown::generate_peer_keypair();
    {
        let mut mesh = state.mesh.lock();
        mesh.paired_peers.clear();
        mesh.ident.identity.instance_id = instance_id.into();
        mesh.ident.identity.private_key = Some(key);
        mesh.ident.identity.public_key = Some(public.clone());
        mesh.insert_account_peer_with_installation_for_test(
            "cloud-inst-wake".into(),
            PairedPeer {
                instance_id: "cloud-peer-wake".into(),
                instance_name: "cloud-sleeper".into(),
                addresses: Vec::new(),
                api_port: 0,
                public_key: cloud_pub,
                paired_at: "now".into(),
                last_seen: None,
                online: false,
                is_primary: false,
                access_level: AccessLevel::Full,
                domios_version: None,
                domios_build: None,
                web_ui: None,
                relay_protocol_version: RELAY_PROTOCOL_VERSION,
                consecutive_misses: 0,
                last_active_ms: None,
            },
        );
        if seed_endpoint_record {
            mesh.insert_cloud_endpoint_for_test("cloud-inst-wake".into(), endpoint.clone());
        }
    }

    let store_dir = tempfile::tempdir().unwrap();
    let store = CloudMachineStore::new(store_dir.path().join("cloud_machines.json"));
    store
        .save(&[CloudMachineRecord {
            machine_id: "cloud-sleeper-1".into(),
            name: "cloud-sleeper".into(),
            provider: "managed".into(),
            size: "small".into(),
            state: initial_state,
            sleep_mode: CloudSleepMode::Stop,
            installation_id: Some("cloud-inst-wake".into()),
            peer_instance_id: Some("cloud-peer-wake".into()),
            endpoint: stored_endpoint,
            rate_per_hour: None,
            created_at_ms: 1_000,
            last_awake_at_ms: None,
            last_owner_interaction_at_ms: None,
            accumulated_awake_secs: 0,
            period_start_ms: 1_000,
            lease_id: None,
            lease_expires_at_ms: None,
            exhaustion_pending: false,
            idle_since_ms: None,
            apply_unconfirmed: false,
            pending_request: None,
            last_error: None,
            ownership: CloudOwnershipReceipt {
                provider_machine_id: "prov-1".into(),
                floating_ip_id: None,
                auxiliary_resource_ids: BTreeMap::new(),
                controller_id: instance_id.into(),
                labels: BTreeMap::new(),
            },
        }])
        .unwrap();
    let controller = Arc::new(CloudMachineController::new(
        store,
        instance_id.into(),
        Arc::new(SystemClock),
    ));
    state
        .svc
        .install_cloud_machines_for_test(controller.clone());

    let provisioning = FakeWakeProvisioning::new(endpoint);
    assert!(state
        .svc
        .set_ext(CloudProvisioningOverride(provisioning.clone()))
        .is_ok());

    let channel = FakeCloudChannel::new();
    assert!(state
        .svc
        .set_ext(CloudIngressConnectorOverride(channel.clone()))
        .is_ok());

    (state, public, store_dir, controller, provisioning, channel)
}

async fn post_relay_to(app: axum::Router, token: &str, payload: &Value) -> (StatusCode, Value) {
    let request = Request::builder()
        .method("POST")
        .uri("/api/mesh/relay-to")
        .header("authorization", format!("Bearer {token}"))
        .header("content-type", "application/json")
        .body(Body::from(payload.to_string()))
        .unwrap();
    let response = app.oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned())),
    )
}

#[tokio::test]
async fn cloud_wake_positive_usage_restores_exhausted_machine() {
    crate::register_api_extensions();
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let address = SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 33), 7687);
    let (home, _, dir, controller, provisioning, _) = setup_cloud_peer(
        &fixture,
        "home-credit-refresh",
        CloudEndpoint::Direct(address),
        CloudLifecycleState::Asleep,
    );
    let machine = "cloud-sleeper-1";
    controller.set_out_of_credits(machine).unwrap();
    *provisioning.usage.lock() = Ok(CloudUsageSummary {
        remaining: 25.0,
        ..Default::default()
    });

    let app = routes::create_router_with_frontend(home.clone(), None);
    let usage = app
        .oneshot(
            Request::builder()
                .uri("/api/mesh/cloud/usage")
                .header("authorization", "Bearer owner-secret")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(usage.status(), StatusCode::OK);
    let persisted = CloudMachineStore::new(dir.path().join("cloud_machines.json")).load();
    assert_eq!(persisted[0].machine_id, machine);
    assert_eq!(persisted[0].state, CloudLifecycleState::Asleep);

    provisioning.release_wake();
    home.mesh
        .lock()
        .attach_reverse_stream_for_test("cloud-inst-wake".into(), [13u8; 32]);
    let woken = tokio::time::timeout(Duration::from_secs(1), wake_machine_for_use(&home, machine))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(woken.state, CloudLifecycleState::Awake);
    assert_eq!(provisioning.usage_calls.load(Ordering::SeqCst), 1);
    assert_eq!(provisioning.wakes.load(Ordering::SeqCst), 1);
}

#[tokio::test]
async fn a_window_presence_report_neither_wakes_a_machine_nor_counts_as_using_it() {
    crate::register_api_extensions();
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let address = SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 35), 7687);
    let (home, _, _dir, controller, provisioning, channel) = setup_cloud_peer(
        &fixture,
        "home-presence",
        CloudEndpoint::Direct(address),
        CloudLifecycleState::Asleep,
    );
    let (status, reply) = post_relay_to(
        routes::create_router_with_frontend(home, None),
        "owner-secret",
        &json!({
            "target_peer_id": "cloud-sleeper",
            "method": "POST",
            "path": "/api/presence",
            "body": {
                "window": "6f0c3a52-8f0e-4c58-9a44-0d9f7c1b2a10",
                "sequence": 1,
                "tabs": ["cloud-tab-1"],
            },
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(reply["data"]["error"]["code"], "machine_sleeping");
    assert!(channel.recorded().is_empty());
    assert_eq!(provisioning.wakes.load(Ordering::SeqCst), 0);
    let machine = controller.find_by_peer("cloud-sleeper-1").unwrap();
    assert_eq!(machine.state, CloudLifecycleState::Asleep);
    assert!(machine.last_owner_interaction_at_ms.is_none());
}

#[tokio::test]
async fn cloud_wake_relay_preserves_backend_credit_refusal_without_admitting_send() {
    crate::register_api_extensions();
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let address = SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 34), 7687);
    let (home, _, _dir, controller, provisioning, channel) = setup_cloud_peer(
        &fixture,
        "home-credit-refusal",
        CloudEndpoint::Direct(address),
        CloudLifecycleState::Asleep,
    );
    let machine = "cloud-sleeper-1";
    controller.set_out_of_credits(machine).unwrap();
    *provisioning.usage.lock() = Err(CloudError::LeaseRequired);

    let app = routes::create_router_with_frontend(home, None);
    let (status, reply) = post_relay_to(
        app,
        "owner-secret",
        &json!({
            "target_peer_id": "cloud-sleeper",
            "method": "POST",
            "path": "/api/tabs/cloud-tab-1/send",
            "body": { "text": "credit-refused-payload" },
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{reply}");
    assert_eq!(reply["status"], 402, "{reply}");
    assert_eq!(reply["data"]["error"]["code"], "lease_required");
    assert_eq!(reply["data"]["error"]["bytes_written"], false);
    assert!(reply["data"]["send_id"].is_null());
    assert_eq!(controller.held_send_count(), 0);
    assert!(channel.recorded().is_empty());
    assert_eq!(provisioning.wakes.load(Ordering::SeqCst), 0);
    assert_eq!(provisioning.usage_calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        controller.find_by_peer(machine).unwrap().state,
        CloudLifecycleState::OutOfCredits
    );
}

#[tokio::test]
async fn agent_held_send_preserves_agent_origin_and_refuses_spoofed_source_tab_before_holding() {
    crate::register_api_extensions();
    let (mux, agent_tab) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let cloud_addr = SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 30), 7687);
    let (home, home_pub, _dir, controller, provisioning, channel) = setup_cloud_peer(
        &fixture,
        "home-agent-wake",
        CloudEndpoint::Direct(cloud_addr),
        CloudLifecycleState::Asleep,
    );
    controller.set_out_of_credits("cloud-sleeper-1").unwrap();
    *provisioning.usage.lock() = Ok(CloudUsageSummary {
        remaining: 25.0,
        ..Default::default()
    });

    let agent_token = home
        .svc
        .frontend_pty_env(Some(&agent_tab))
        .unwrap()
        .remove("CODETERM_API_TOKEN")
        .unwrap();
    let app = routes::create_router_with_frontend(home.clone(), None);

    // Spoofed source_tab from an agent tab must be refused BEFORE holding or waking.
    let (spoof_status, _) = post_relay_to(
        app.clone(),
        &agent_token,
        &json!({
            "target_peer_id": "cloud-sleeper",
            "method": "POST",
            "path": "/api/tabs/cloud-tab-1/send",
            "body": { "text": "spoofed", "source_tab": "other-tab-id" },
        }),
    )
    .await;
    assert_eq!(spoof_status, StatusCode::FORBIDDEN);
    assert_eq!(controller.held_send_count(), 0);
    assert_eq!(provisioning.usage_calls.load(Ordering::SeqCst), 0);
    assert_eq!(provisioning.wakes.load(Ordering::SeqCst), 0);
    assert!(channel.recorded().is_empty());

    // Legitimate agent send is held, wakes, and flushes signed as that Agent, never as Mesh/Owner.
    let (status, held_resp) = post_relay_to(
        app,
        &agent_token,
        &json!({
            "target_peer_id": "cloud-sleeper",
            "method": "POST",
            "path": "/api/tabs/cloud-tab-1/send",
            "body": { "text": "agent-opaque-wake" },
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{held_resp}");
    assert_eq!(held_resp["status"], 202, "{held_resp}");
    assert_eq!(held_resp["data"]["held"], true);
    assert_eq!(held_resp["data"]["bytes_written"], false);
    assert_eq!(provisioning.usage_calls.load(Ordering::SeqCst), 1);
    assert!(channel.recorded().is_empty());

    provisioning.release_wake();
    // Persisted endpoint alone must NOT trigger delivery before the guest actually links.
    tokio::task::yield_now().await;
    assert!(channel.recorded().is_empty());

    home.mesh
        .lock()
        .attach_reverse_stream_for_test("cloud-inst-wake".into(), [7u8; 32]);
    channel.wait_for_calls(1).await;

    let delivered = channel.recorded();
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].command.body["source_tab"], agent_tab);

    let keys = [("home-agent-wake".to_owned(), home_pub)].into();
    let claims = crown::verify_request_claims(&delivered[0].signed_token, &keys)
        .expect("valid signed claims on flushed send");
    assert_eq!(
        claims.origin,
        AuthenticatedOrigin::Agent,
        "held agent send must arrive as Agent, never escalated to Mesh or Owner"
    );
    assert_eq!(
        claims.agent,
        Some(AuthenticatedAgent {
            instance_id: "home-agent-wake".into(),
            tab_id: agent_tab,
            can_spawn: true,
        })
    );
}

#[tokio::test]
async fn transient_connect_unavailable_keeps_held_send_pending_and_publish_failure_blocks_release()
{
    crate::register_api_extensions();
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let cloud_addr = SocketAddrV4::new(Ipv4Addr::new(203, 0, 113, 31), 7687);
    let (home, _home_pub, _dir, controller, provisioning, channel) = setup_cloud_peer(
        &fixture,
        "home-transient-wake",
        CloudEndpoint::Direct(cloud_addr),
        CloudLifecycleState::Asleep,
    );

    // Override endpoint publication to fail once, then succeed and record the published endpoint.
    let published = Arc::new(Mutex::new(Vec::<(CloudEndpoint, String)>::new()));
    let fail_once = Arc::new(AtomicBool::new(true));
    let published_clone = Arc::clone(&published);
    let fail_once_clone = Arc::clone(&fail_once);
    assert!(home
        .svc
        .set_ext(CloudEndpointPublisherOverride(Arc::new(move |addr, id| {
            let published = Arc::clone(&published_clone);
            let fail_once = Arc::clone(&fail_once_clone);
            Box::pin(async move {
                if fail_once.swap(false, Ordering::SeqCst) {
                    return Err("publish_direct_endpoint refused".into());
                }
                published.lock().push((addr, id));
                Ok(())
            })
        })))
        .is_ok());

    let held = controller
        .hold_send_for_wake(
            "cloud-sleeper-1",
            "cloud-tab-1",
            "deliv-transient-1".into(),
            "POST".into(),
            "/api/tabs/cloud-tab-1/send".into(),
            json!({ "text": "retry-after-connect-unavailable" }),
            AuthenticatedOrigin::Owner,
            None,
            60_000,
        )
        .unwrap();

    // First wake fails during publish_direct_endpoint: machine stays not ready and releases 0 sends.
    provisioning.release_wake();
    let err = wake_machine_for_use(&home, "cloud-sleeper-1")
        .await
        .unwrap_err();
    assert_eq!(err.code(), "provider_unavailable");
    assert!(channel.recorded().is_empty());
    assert_eq!(
        controller.inspect_held_send(&held.send_id).unwrap().state,
        ChatSendState::Pending
    );

    // Second wake publishes the endpoint, links the guest, then encounters transient ConnectUnavailable during flush.
    channel.push_reply(|_| {
        Err(CloudIngressSendError::ConnectUnavailable(
            "ingress listener still booting".into(),
        ))
    });
    home.mesh
        .lock()
        .attach_reverse_stream_for_test("cloud-inst-wake".into(), [8u8; 32]);
    wake_machine_for_use(&home, "cloud-sleeper-1")
        .await
        .unwrap();
    assert_eq!(
        published.lock().as_slice(),
        &[(
            CloudEndpoint::Direct(cloud_addr),
            "cloud-inst-wake".to_owned()
        )]
    );
    assert_eq!(channel.recorded().len(), 1);
    assert_eq!(
        controller.inspect_held_send(&held.send_id).unwrap().state,
        ChatSendState::Pending,
        "transient ConnectUnavailable must keep send Held, not Failed"
    );

    // Subsequent flush succeeds and delivers the held send once.
    let peer_ctrl = MeshPeerControlAdapter::new(home.clone());
    controller
        .flush_held_sends("cloud-sleeper-1", &peer_ctrl)
        .await;
    assert_eq!(channel.recorded().len(), 2);
    assert_eq!(
        controller.inspect_held_send(&held.send_id).unwrap().state,
        ChatSendState::Sent
    );
}

#[tokio::test]
async fn persisted_endpoint_is_not_ready_and_watcher_flushes_once_when_guest_links() {
    crate::register_api_extensions();
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let endpoint = CloudEndpoint::ProviderProxy {
        host: "cloud-link-watch.fly.dev".into(),
    };
    let (home, _home_pub, _dir, controller, provisioning, channel) = setup_cloud_peer(
        &fixture,
        "home-link-watch",
        endpoint.clone(),
        CloudLifecycleState::Asleep,
    );
    let machine_id = "cloud-sleeper-1";
    let installation_id = "cloud-inst-wake";
    let first_binding = [10u8; 32];
    provisioning.release_wake();
    home.mesh
        .lock()
        .attach_reverse_stream_for_test(installation_id.into(), first_binding);
    let woken = tokio::time::timeout(
        Duration::from_secs(5),
        wake_machine_for_use(&home, machine_id),
    )
    .await
    .expect("timed out waking the cloud fixture")
    .unwrap();
    assert_eq!(woken.state, CloudLifecycleState::Awake);
    home.mesh
        .lock()
        .detach_reverse_stream_for_test(installation_id, &first_binding);

    let record = controller.find_by_peer(machine_id).unwrap();
    assert_eq!(record.endpoint, Some(endpoint));
    let peer_ctrl = MeshPeerControlAdapter::new(home.clone());
    assert!(
        !peer_ctrl.peer_is_online(&record),
        "persisted cloud ingress endpoint alone must not count as guest readiness"
    );

    let held = controller
        .hold_send_for_wake(
            machine_id,
            "cloud-tab-1",
            "deliv-watch-1".into(),
            "POST".into(),
            "/api/tabs/cloud-tab-1/send".into(),
            json!({ "text": "flush-on-real-link" }),
            AuthenticatedOrigin::Owner,
            None,
            60_000,
        )
        .unwrap();

    // Expiration acknowledges the watcher ran while the guest was still unlinked.
    let expired = controller
        .hold_send_for_wake(
            machine_id,
            "cloud-tab-1",
            "deliv-expired-before-link".into(),
            "POST".into(),
            "/api/tabs/cloud-tab-1/send".into(),
            json!({ "text": "expired-before-link" }),
            AuthenticatedOrigin::Owner,
            None,
            0,
        )
        .unwrap();
    let mut queue = controller.subscribe_wake_queue();
    let watcher = crate::cloud_routes::spawn_wake_delivery_watcher(home.clone());
    tokio::time::timeout(Duration::from_secs(5), queue.changed())
        .await
        .expect("timed out waiting for the watcher's first pass")
        .unwrap();
    assert_eq!(
        controller
            .inspect_held_send(&expired.send_id)
            .unwrap()
            .state,
        ChatSendState::Failed
    );
    assert!(channel.recorded().is_empty());
    assert_eq!(
        controller.inspect_held_send(&held.send_id).unwrap().state,
        ChatSendState::Pending
    );

    home.mesh
        .lock()
        .attach_reverse_stream_for_test(installation_id.into(), [11u8; 32]);
    tokio::time::timeout(Duration::from_secs(5), queue.changed())
        .await
        .expect("timed out waiting for the watcher to settle the send")
        .unwrap();
    assert_eq!(
        controller.inspect_held_send(&held.send_id).unwrap().state,
        ChatSendState::Sent
    );
    let calls = channel.recorded();
    assert_eq!(calls.len(), 1);
    assert_eq!(
        calls[0].command.delivery_id.as_deref(),
        Some("deliv-watch-1")
    );
    watcher.abort();
}

#[tokio::test]
async fn confirmed_hot_wake_reattaches_finished_route_and_flushes_held_send_once() {
    crate::register_api_extensions();
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let endpoint = CloudEndpoint::ProviderProxy {
        host: "cloud-rearm.fly.dev".into(),
    };
    let (home, _, _dir, controller, provisioning, channel) = setup_cloud_peer(
        &fixture,
        "home-route-wake",
        endpoint.clone(),
        CloudLifecycleState::Failed,
    );
    *provisioning.ingress_ready_at.lock() = Some(1_795_797_122);
    let machine_id = "cloud-sleeper-1";
    let installation_id = "cloud-inst-wake";
    let held = controller
        .hold_send_for_wake(
            machine_id,
            "cloud-tab-1",
            "deliv-wake-route".into(),
            "POST".into(),
            "/api/tabs/cloud-tab-1/send".into(),
            json!({ "text": "held through ingress startup" }),
            AuthenticatedOrigin::Owner,
            None,
            60_000,
        )
        .unwrap();

    let (guest_ready, readiness) = tokio::sync::watch::channel(false);
    let (dialed, mut attempts) = tokio::sync::mpsc::unbounded_channel();
    let dials = Arc::new(AtomicUsize::new(0));
    let route_runtime = crate::cloud_mesh_runtime::start_routes(&home.svc, home.mesh.clone(), {
        let mesh = home.mesh.clone();
        let dials = Arc::clone(&dials);
        move |id, route, deadline| {
            let mut readiness = readiness.clone();
            let mesh = mesh.clone();
            let attempt = dials.fetch_add(1, Ordering::SeqCst);
            let dialed = dialed.clone();
            async move {
                dialed.send((id.clone(), route, deadline)).unwrap();
                if attempt < 3 {
                    return false;
                }
                readiness.wait_for(|ready| *ready).await.unwrap();
                mesh.lock().attach_reverse_stream_for_test(id, [12; 32]);
                std::future::pending::<bool>().await
            }
        }
    });
    let watcher = crate::cloud_routes::spawn_wake_delivery_watcher(home.clone());

    tokio::time::timeout(Duration::from_secs(5), async {
        let first = attempts.recv().await.unwrap();
        assert_eq!(first.0, installation_id);
        assert_eq!(first.1, endpoint);
        assert_eq!(first.2, Duration::from_secs(30));
        assert_eq!(attempts.recv().await.unwrap(), first);
        assert!(!home
            .mesh
            .lock()
            .attached_reverse_streams()
            .contains(installation_id));

        let wake = tokio::spawn({
            let home = home.clone();
            async move { wake_machine_for_use(&home, machine_id).await }
        });
        provisioning.release_wake();
        let confirmed = attempts.recv().await.unwrap();
        assert_eq!(confirmed.0, installation_id);
        assert_eq!(confirmed.1, endpoint);
        assert!(confirmed.2 > Duration::from_secs(30));
        let redial = attempts.recv().await.unwrap();
        assert_eq!(redial.0, installation_id);
        assert_eq!(redial.1, endpoint);
        assert!(redial.2 <= confirmed.2);
        assert!(channel.recorded().is_empty());
        assert_eq!(
            controller.inspect_held_send(&held.send_id).unwrap().state,
            ChatSendState::Pending
        );

        guest_ready.send(true).unwrap();
        assert_eq!(
            wake.await.unwrap().unwrap().state,
            CloudLifecycleState::Awake
        );
        assert!(home
            .mesh
            .lock()
            .attached_reverse_streams()
            .contains(installation_id));
        assert_eq!(
            controller.inspect_held_send(&held.send_id).unwrap().state,
            ChatSendState::Sent
        );
        let calls = channel.recorded();
        assert_eq!(calls.len(), 1);
        assert_eq!(
            calls[0].command.delivery_id.as_deref(),
            Some("deliv-wake-route")
        );
        assert_eq!(dials.load(Ordering::SeqCst), 4);
    })
    .await
    .expect("hot wake should attach and settle within the fixture deadline");
    route_runtime.abort();
    watcher.abort();
}

#[tokio::test]
async fn hot_wake_dials_managed_provider_proxy_without_cached_endpoint_record() {
    crate::register_api_extensions();
    let fixture = ServiceFixture::new(MultiplexerState::new().0);
    let endpoint = CloudEndpoint::ProviderProxy {
        host: "cloud-restart.fly.dev".into(),
    };
    let (home, _, _dir, _controller, provisioning, _channel) = setup_cloud_peer_with_seed(
        &fixture,
        "home-restart-wake",
        endpoint.clone(),
        CloudLifecycleState::Asleep,
        false,
        Some(endpoint.clone()),
    );
    assert!(home.mesh.lock().endpoint_records().is_empty());
    *provisioning.ingress_ready_at.lock() = Some(1_795_797_555);
    let machine_id = "cloud-sleeper-1";
    let installation_id = "cloud-inst-wake";

    let (dialed, mut attempts) = tokio::sync::mpsc::unbounded_channel();
    let route_runtime = crate::cloud_mesh_runtime::start_routes(&home.svc, home.mesh.clone(), {
        let mesh = home.mesh.clone();
        move |id, route, deadline| {
            let mesh = mesh.clone();
            let dialed = dialed.clone();
            async move {
                dialed.send((id.clone(), route, deadline)).unwrap();
                mesh.lock().attach_reverse_stream_for_test(id, [19; 32]);
                std::future::pending::<bool>().await
            }
        }
    });

    tokio::time::timeout(Duration::from_secs(5), async {
        let wake = tokio::spawn({
            let home = home.clone();
            async move { wake_machine_for_use(&home, machine_id).await }
        });
        provisioning.release_wake();
        let confirmed = attempts.recv().await.unwrap();
        assert_eq!(confirmed.0, installation_id);
        assert_eq!(confirmed.1, endpoint);
        assert!(confirmed.2 > Duration::from_secs(30));
        assert_eq!(
            wake.await.unwrap().unwrap().state,
            CloudLifecycleState::Awake
        );
        assert!(home
            .mesh
            .lock()
            .attached_reverse_streams()
            .contains(installation_id));
    })
    .await
    .expect("hot wake without cached endpoint_records should dial managed provider_proxy");
    route_runtime.abort();
}
