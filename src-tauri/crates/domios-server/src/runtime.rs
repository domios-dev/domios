use crate::{
    bootstrap::{
        channel, process,
        protocol::{ServerReady, BOOTSTRAP_PROTOCOL},
    },
    launch::LaunchOptions,
};
use codeterm_paths::instance_identity::ownership_registry;
use codeterm_service_core::{
    ports::host::{NoShell, ProcessPaths, ProcessShell, UiEvents},
    PathOwnership, ResolvedInstancePaths,
};
use codeterm_types::native_update::{NativeUpdateRequest, NativeUpdateResult};
use std::{io, sync::Arc};

type NativeEndpoint =
    crate::native_host::NativeHostEndpoint<NativeUpdateRequest, NativeUpdateResult>;
type NativeServer = crate::native_host::NativeHostServer<NativeUpdateRequest, NativeUpdateResult>;
type NativeEventPort = Arc<parking_lot::RwLock<Option<NativeEndpoint>>>;

struct ServerEvents {
    events: codeterm_events::EventBroadcasterState,
    native: NativeEventPort,
}
impl UiEvents for ServerEvents {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        self.events.publish_generic(
            event,
            codeterm_events::web_safe_event_payload(event, payload),
        );
    }
    fn emit_native(&self, event: &str, payload: serde_json::Value) {
        let endpoint = self.native.read().clone();
        if let Some(endpoint) = endpoint {
            endpoint.emit_native(event, payload);
        }
    }
    fn emit_to(&self, target: &str, event: &str, payload: serde_json::Value) {
        let endpoint = self.native.read().clone();
        if let Some(endpoint) = endpoint {
            endpoint.emit_to(target, event, payload);
        }
    }
}

fn ownership_registry_for(
    options: &LaunchOptions,
    identity: &ResolvedInstancePaths,
) -> io::Result<std::path::PathBuf> {
    if matches!(
        &options.instance,
        codeterm_types::server_bootstrap::InstanceSelector::IsolatedVerification { .. }
    ) {
        Ok(identity.data().join(".instance-ownership"))
    } else {
        ownership_registry()
    }
}

pub fn run(
    options: LaunchOptions,
    acknowledge: impl FnOnce(&ServerReady, Option<&str>) -> io::Result<()>,
) -> io::Result<()> {
    let boot_started = std::time::Instant::now();
    options.validate(cfg!(debug_assertions))?;
    let development_owner =
        crate::launch_ownership::watch_owner(options.development_owner.as_ref())?;
    let job = if matches!(
        &options.instance,
        codeterm_types::server_bootstrap::InstanceSelector::IsolatedVerification { .. }
    ) {
        None
    } else {
        Some(crate::launch::ensure_detached()?)
    };
    #[cfg(windows)]
    codeterm_service_core::pty::manager::configure_windows_pty_child_launcher(
        std::env::current_exe()?,
    )
    .map_err(io::Error::other)?;
    crate::launch::install_selectors(&options)?;
    let identity = crate::launch::verify_identity(&options, ResolvedInstancePaths::current()?)?;
    let ownership_registry = ownership_registry_for(&options, &identity)?;
    let owner = PathOwnership::try_acquire(identity.clone(), &ownership_registry)?;
    let owner = Box::leak(Box::new(owner));
    crate::boot_log::progress("data ownership acquired");
    let process = process::own()?;
    let provenance = process.provenance()?;
    let resources = options.resources.canonicalize()?;
    let native_inventory = crate::native_inventory::load(&resources)?;
    crate::boot_log::progress("component inventory loaded");
    let shell = Arc::new(ProcessShell {
        paths: ProcessPaths {
            executable: provenance.executable.clone(),
            config: identity
                .config()
                .parent()
                .ok_or_else(|| io::Error::other("Config directory missing"))?
                .into(),
            resources: resources.clone(),
        },
        native: Arc::new(NoShell),
    });
    let (frontend_dev_url, frontend_identifier) = development_frontend_configuration(
        cfg!(debug_assertions),
        matches!(
            &options.instance,
            codeterm_types::server_bootstrap::InstanceSelector::Development { .. }
        ),
        &std::env::var("CODETERM_VITE_PORT").unwrap_or_default(),
        &std::env::var("CODETERM_DEV_IDENTIFIER").unwrap_or_default(),
    )?;
    codeterm_build_info::install(env!("BUILD_SHA"), env!("BUILD_HASH"));
    codeterm_build_info::install_version(env!("DOMIOS_VERSION"));
    crate::headless_update::register_if_managed();
    crate::bundle::install();
    crate::core_apps_bundle::install();
    codeterm_orchestration::register_orchestration();
    codeterm_agent_lifecycle::register_agent_lifecycle();
    codeterm_neighbors_service::register_neighbors();
    codeterm_api::register_api_extensions();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    codeterm_service_core::async_runtime::install(runtime.handle().clone());
    let cloud_guest = crate::startup::cloud_start::enabled();
    let staged_worker = cloud_guest.then(|| {
        let shell = shell.clone();
        runtime.spawn_blocking(move || {
            crate::resources::stage_worker_cli(shell.as_ref(), env!("SERVER_CLI_SHA256"), true)
        })
    });
    let headless_component_check = native_inventory
        .as_ref()
        .filter(|manifest| {
            cloud_guest
                && matches!(
                    manifest.client_identity,
                    codeterm_types::server_bootstrap::ClientIdentity::None
                )
        })
        .map(|manifest| {
            let manifest = manifest.clone();
            let resources = resources.clone();
            let executable = provenance.executable.clone();
            runtime.spawn_blocking(move || {
                crate::native_host::verify_process_component(
                    &manifest,
                    codeterm_build_info::sha(),
                    &executable,
                    &resources,
                )
            })
        });
    let wire_identity = codeterm_types::server_bootstrap::ServerIdentity {
        data: identity.data().into(),
        config: identity.config().into(),
    };
    let listener = runtime.block_on(async { channel::bind(&wire_identity) })?;
    let mut audit = audit_sink(&options, &identity)?;
    note(&mut audit, "mesh")?;
    let _lifetime = if matches!(
        &options.instance,
        codeterm_types::server_bootstrap::InstanceSelector::IsolatedVerification { .. }
    ) {
        None
    } else {
        Some(Box::leak(Box::new(
            codeterm_service_core::acquire_instance_lifetime()?,
        )))
    };
    codeterm_service_core::crash::install();
    crate::startup::setup_logging();
    if job == Some(crate::launch::JobMembership::SurvivesLauncher) {
        log::info!("[bootstrap] server runs inside a job object that survives its launcher");
    }
    note(&mut audit, "crash")?;
    codeterm_service_core::crash::record_startup();
    note(&mut audit, "config-credential-hook-state")?;
    crate::boot_log::progress("startup state recorded");
    let native_events: NativeEventPort = Arc::new(parking_lot::RwLock::new(None));
    let diagnostics_native = native_events.clone();
    let diagnostics_port =
        codeterm_api::health_routes::NativeDiagnosticsPort(Arc::new(move || {
            diagnostics_native.read().as_ref()?.cdp_port()
        }));
    let frontend_native = native_events.clone();
    let frontend_identity = codeterm_api::health_routes::NativeFrontendIdentity {
        port: Arc::new(move || frontend_native.read().as_ref()?.frontend_port()),
        identifier: frontend_identifier,
    };
    let runtime_context = runtime.enter();
    let mut prepared = crate::startup::early_api::PreparedStartup::new(
        frontend_dev_url.as_ref(),
        diagnostics_port.clone(),
        frontend_identity.clone(),
    )
    .map_err(io::Error::other)?;
    drop(runtime_context);
    let address = runtime
        .block_on(prepared.listening())
        .map_err(io::Error::other)?;
    crate::boot_log::progress("API listener ready");
    log::debug!(
        "[boot-operation] API listener health-proven since_process_entry_ms={}",
        boot_started.elapsed().as_millis()
    );
    let (exact_quit, mut headless_quit) = crate::exact_quit::ExactQuitCoordinator::new();
    let ready = ServerReady {
        protocol: BOOTSTRAP_PROTOCOL,
        api_version: codeterm_service_core::frontend_bundle_api_version::API_VERSION,
        build: codeterm_build_info::sha().into(),
        instance_id: codeterm_service_core::paths::codeterm_instance_id().into(),
        identity: wire_identity.clone(),
        epoch: codeterm_service_core::crash::lifecycle::current_start_epoch()
            .ok_or_else(|| io::Error::other("Server epoch unavailable"))?
            .into(),
        process: provenance,
        api_address: address,
        socket_address: codeterm_service_core::paths::socket_display_path(),
        bootstrap_address: channel::address(&wire_identity)?,
        resources: resources.clone(),
    };
    log::debug!("[bootstrap] native listener binding started");
    let native_server = match native_inventory {
        Some(manifest)
            if matches!(
                manifest.client_identity,
                codeterm_types::server_bootstrap::ClientIdentity::None
            ) =>
        {
            let result = match headless_component_check {
                Some(check) => runtime
                    .block_on(check)
                    .map_err(io::Error::other)
                    .and_then(|result| result),
                None => crate::native_host::verify_component(&manifest, &ready, &ready.resources),
            };
            result
                .map(|_| None)
                .map_err(crate::native_host::NativeHostBindError::InventoryRejected)
        }
        Some(manifest) => {
            let origins = codeterm_service_core::startup::frontend_shell_declared_frontend_origins(
                &prepared.config.lock().api,
                frontend_dev_url.as_ref(),
            )
            .into_iter()
            .collect();
            runtime
                .block_on(async { NativeServer::bind(ready.clone(), manifest, origins) })
                .map(Some)
        }
        None => Ok(None),
    };
    let native_server = match optional_native_listener(native_server) {
        Ok(server) => server,
        Err(error) => {
            prepared.api.fail("integrity");
            let _ = runtime.block_on(prepared.control.shutdown_and_wait());
            runtime.shutdown_timeout(std::time::Duration::from_secs(6));
            return Err(error);
        }
    };
    log::debug!("[bootstrap] native listener binding completed");
    let attached_once = native_server.as_ref().map(NativeServer::attached_once);
    let staged_worker = match staged_worker {
        Some(check) => runtime
            .block_on(check)
            .map_err(io::Error::other)
            .and_then(|result| result),
        None => {
            crate::resources::stage_worker_cli(shell.as_ref(), env!("SERVER_CLI_SHA256"), false)
        }
    };
    let worker_cli = match staged_worker {
        Ok(worker_cli) => worker_cli,
        Err(error) => {
            prepared.api.fail("integrity");
            let _ = runtime.block_on(prepared.control.shutdown_and_wait());
            runtime.shutdown_timeout(std::time::Duration::from_secs(6));
            return Err(error);
        }
    };
    worker_cli.publish();
    crate::boot_log::progress("worker CLI staged");
    prepared.api.complete("integrity");
    if let Some(server) = &native_server {
        *native_events.write() = Some(server.endpoint());
    }
    exact_quit.install(
        ready.clone(),
        native_server.as_ref().map(|server| server.endpoint()),
    );
    let token = prepared.config.lock().api.token.clone();
    log::debug!("[bootstrap] inherited ready acknowledgement started");
    let acknowledgement = acknowledge(&ready, token.as_deref());
    log::debug!(
        "[bootstrap] inherited ready acknowledgement completed: {}",
        acknowledgement.is_ok()
    );
    if job.is_some() {
        if let Err(error) = crate::launch::release_launch_stderr() {
            log::warn!("[bootstrap] launcher stderr release failed: {error}");
        }
    }
    let startup_api = prepared.api.clone();
    let startup_control = prepared.control.clone();
    let service_native = native_events.clone();
    let service_quit = exact_quit.clone();
    let probe_workers = audit.is_some();
    let worker_data = identity.data().to_path_buf();
    let initialization_api = startup_api.clone();
    let mut initializing = runtime.spawn_blocking(move || {
        codeterm_util::sensitive_state::tighten_existing(&worker_data);
        if let Ok(config) = codeterm_service_core::paths::config_path() {
            if config.parent() != Some(worker_data.as_path()) {
                codeterm_util::sensitive_state::tighten_config_recovery(&config);
            }
        }
        let result = (|| {
            let worker_observer = if probe_workers {
                Some(
                    crate::worker_observer::start(&worker_data, worker_cli.path.clone())
                        .map_err(|error| error.to_string())?,
                )
            } else {
                None
            };
            let running = crate::composition::compose_observed(
                |events| {
                    Arc::new(ServerEvents {
                        events,
                        native: service_native.clone(),
                    })
                },
                shell,
                frontend_dev_url,
                Some(resources),
                worker_observer,
                Some(codeterm_api::app_quit_routes::AppQuitPortHandle(
                    service_quit,
                )),
                prepared,
            )?;
            if let Some(endpoint) = service_native.read().as_ref() {
                endpoint.install_output_service(running.service.clone());
            }
            running
                .service
                .register_host_extension(Arc::new(diagnostics_port))
                .map_err(|_| "native diagnostics port already registered".to_string())?;
            running
                .service
                .register_host_extension(Arc::new(frontend_identity))
                .map_err(|_| "native frontend identity already registered".to_string())?;
            running
                .service
                .register_host_extension(Arc::new(
                    codeterm_commands::application_host::ApplicationHostState(Arc::new(
                        crate::native_application_host::NativeApplicationHost {
                            native: service_native,
                            service: running.service.clone(),
                            update_state: running.states.update.clone(),
                        },
                    )),
                ))
                .map_err(|_| "native application host already registered".to_string())?;
            initialization_api.activate(
                running
                    .service
                    .ext::<codeterm_service_core::ports::rest::LocalApiRouter>()
                    .0
                    .clone(),
            )?;
            log::debug!(
                "[boot-operation] API ready since_process_entry_ms={}",
                boot_started.elapsed().as_millis()
            );
            Ok::<_, String>((running, worker_cli))
        })();
        if let Err(error) = &result {
            initialization_api.fail_with_error("initialization", Some(error.clone()));
        }
        result
    });
    let mut running = None;
    let control_result = continue_after_ack(acknowledgement, || {
        runtime.block_on(async {
            let (rebind_tx, rebind_rx) = if native_server.is_some() {
                let (tx, rx) = tokio::sync::mpsc::channel(8);
                (Some(tx), Some(rx))
            } else {
                (None, None)
            };
            let control = channel::serve_with_inspect_hook(listener, ready, token, rebind_tx);
            tokio::pin!(control);
            let native = serve_native(native_server, native_events, rebind_rx);
            tokio::pin!(native);
            let orphaned = async {
                if let Some(owner) = development_owner {
                    owner.await.map_err(io::Error::other)??;
                    let attached = attached_once.as_ref().is_some_and(|value| {
                        value.load(std::sync::atomic::Ordering::Acquire)
                    });
                    if crate::launch_ownership::retire_unattached(true, attached) {
                        return Ok::<(), io::Error>(());
                    }
                }
                std::future::pending::<io::Result<()>>().await
            };
            tokio::pin!(orphaned);
            loop { tokio::select! {
                result = &mut initializing, if running.is_none() => {
                    running = Some(result.map_err(io::Error::other).and_then(|result| result.map_err(io::Error::other)));
                    if let Some(Err(error)) = &running {
                        startup_api.fail_with_error("initialization", Some(error.to_string()));
                    }
                }
                result = &mut control => return result.map(|completion| Some(QuitControl::Bootstrap(completion))),
                _ = async {
                    while let Some(expected) = headless_quit.recv().await {
                        if exact_quit.admit_headless(&expected) { return; }
                    }
                    std::future::pending::<()>().await;
                } => return Ok(Some(QuitControl::Headless)),
                result = shutdown_signal() => return result.map(|_| None),
                result = &mut orphaned => return result.map(|_| None),
                result = &mut native => return result.map(|_| None),
            } }
        })
    });
    let (running, _worker_cli) = match running.unwrap_or_else(|| {
        runtime
            .block_on(initializing)
            .map_err(io::Error::other)
            .and_then(|result| result.map_err(io::Error::other))
    }) {
        Ok(running) => running,
        Err(error) => {
            log::error!("[startup] service initialization failed: {error}");
            let result = finish_server_control(
                control_result,
                || match runtime.block_on(startup_control.shutdown_and_wait()) {
                    Ok(()) => Vec::new(),
                    Err(error) => vec![error],
                },
                |completion, leftovers| {
                    let result = match completion {
                        QuitControl::Bootstrap(completion) => {
                            runtime.block_on(completion.complete(leftovers))
                        }
                        QuitControl::Headless => {
                            log_shutdown_leftovers(&leftovers);
                            Ok(())
                        }
                    };
                    exact_quit.complete(&result);
                    result
                },
            );
            runtime.shutdown_timeout(
                codeterm_types::server_bootstrap::shutdown_deadlines::SERVER_POST_REPLY_RUNTIME_DRAIN,
            );
            return result;
        }
    };
    let rest_api_active_for_exact_quit = exact_quit.has_pending();
    let result = finish_server_control(
        control_result,
        || shutdown(&running, &runtime, rest_api_active_for_exact_quit),
        |completion, leftovers| {
            let result = match completion {
                QuitControl::Bootstrap(completion) => {
                    runtime.block_on(completion.complete(leftovers))
                }
                QuitControl::Headless => {
                    log_shutdown_leftovers(&leftovers);
                    Ok(())
                }
            };
            exact_quit.complete(&result);
            result
        },
    );
    if exact_quit.completion_sent() {
        if let Err(error) = runtime.block_on(running.states.rest_api.shutdown_and_wait()) {
            log::debug!("[exact-quit] HTTP response drain failed: {error}");
        }
    }
    runtime.shutdown_timeout(
        codeterm_types::server_bootstrap::shutdown_deadlines::SERVER_POST_REPLY_RUNTIME_DRAIN,
    );
    drop(process);
    let _ = owner;
    result
}

enum QuitControl {
    Bootstrap(channel::ShutdownCompletion),
    Headless,
}

fn finish_server_control<T>(
    control: io::Result<Option<T>>,
    cleanup: impl FnOnce() -> Vec<String>,
    complete: impl FnOnce(T, Vec<String>) -> io::Result<()>,
) -> io::Result<()> {
    let leftovers = cleanup();
    match control {
        Ok(Some(completion)) => complete(completion, leftovers),
        Ok(None) => {
            log_shutdown_leftovers(&leftovers);
            Ok(())
        }
        Err(error) => {
            log_shutdown_leftovers(&leftovers);
            Err(error)
        }
    }
}

fn log_shutdown_leftovers(leftovers: &[String]) {
    for leftover in leftovers {
        log::warn!("[shutdown] cleanup leftover: {leftover}");
    }
}

fn development_frontend_configuration(
    debug: bool,
    development: bool,
    port: &str,
    identifier: &str,
) -> io::Result<(Option<url::Url>, String)> {
    match codeterm_frontend_shell::development_runtime_frontend(
        debug,
        development,
        port,
        identifier,
    )
    .map_err(io::Error::other)?
    {
        Some(frontend) => Ok((Some(frontend.origin), frontend.identifier)),
        None => Ok((None, String::new())),
    }
}

#[cfg(test)]
fn development_frontend_origin(
    debug: bool,
    development: bool,
    origin: &str,
) -> io::Result<Option<url::Url>> {
    if !debug || !development || origin.is_empty() {
        return Ok(None);
    }
    let url = url::Url::parse(origin).map_err(io::Error::other)?;
    codeterm_frontend_shell::development_frontend(true, Some(&url)).map_err(io::Error::other)
}

fn optional_native_listener<T>(
    result: Result<Option<T>, crate::native_host::NativeHostBindError>,
) -> io::Result<Option<T>> {
    match result {
        Ok(server) => Ok(server),
        Err(crate::native_host::NativeHostBindError::InventoryRejected(error)) => Err(error),
        Err(crate::native_host::NativeHostBindError::ListenerUnavailable(error)) => {
            log::debug!("[native-host] listener unavailable; headless service retained: {error}");
            Ok(None)
        }
    }
}

fn continue_after_ack<T>(
    acknowledgement: io::Result<()>,
    serve: impl FnOnce() -> io::Result<T>,
) -> io::Result<T> {
    if let Err(error) = acknowledgement {
        if !matches!(
            error.kind(),
            io::ErrorKind::BrokenPipe
                | io::ErrorKind::ConnectionReset
                | io::ErrorKind::NotConnected
        ) {
            return Err(error);
        }
        log::debug!("[bootstrap] launch observer disconnected after service readiness");
    }
    serve()
}

async fn serve_native(
    server: Option<NativeServer>,
    events: NativeEventPort,
    rebind_checks: Option<tokio::sync::mpsc::Receiver<tokio::sync::oneshot::Sender<()>>>,
) -> io::Result<()> {
    if let Some(server) = server {
        if let Err(error) = server.serve_with_rebind(rebind_checks).await {
            log::warn!("[native-host] listener unavailable; headless service retained: {error}");
        }
        *events.write() = None;
    }
    std::future::pending().await
}

async fn shutdown_signal() -> io::Result<()> {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
        tokio::select! { result = tokio::signal::ctrl_c() => result, _ = term.recv() => Ok(()) }
    }
    #[cfg(windows)]
    {
        tokio::signal::ctrl_c().await
    }
}

struct CleanupBudget {
    deadline: std::time::Instant,
}

impl CleanupBudget {
    fn new(total: std::time::Duration) -> Self {
        Self {
            deadline: std::time::Instant::now() + total,
        }
    }

    fn step_budget(&self, cap: std::time::Duration) -> std::time::Duration {
        step_budget_at(std::time::Instant::now(), self.deadline, cap)
    }

    fn credit_separate_phase(&mut self, elapsed: std::time::Duration, cap: std::time::Duration) {
        self.deadline += elapsed.min(cap);
    }
}

fn step_budget_at(
    now: std::time::Instant,
    deadline: std::time::Instant,
    cap: std::time::Duration,
) -> std::time::Duration {
    deadline.saturating_duration_since(now).min(cap)
}

fn kill_all_items<R, A, K>(items: Vec<(String, R)>, kill: K) -> (Vec<(String, A)>, Vec<String>)
where
    K: Fn(R) -> Result<A, String>,
{
    let mut active = Vec::with_capacity(items.len());
    let mut errors = Vec::new();
    for (label, item) in items {
        match kill(item) {
            Ok(started) => active.push((label, started)),
            Err(error) => errors.push(error),
        }
    }
    (active, errors)
}

fn run_parallel_bounded<T, F>(
    items: Vec<(String, T)>,
    deadline: std::time::Instant,
    work: F,
) -> Vec<String>
where
    T: Send + 'static,
    F: Fn(T, std::time::Duration) -> Result<(), String> + Send + Sync + 'static,
{
    if items.is_empty() {
        return Vec::new();
    }
    let work = Arc::new(work);
    let (tx, rx) = std::sync::mpsc::channel::<(usize, Result<(), String>)>();
    let mut pending = std::collections::BTreeMap::new();
    let mut errors = Vec::new();
    for (index, (label, item)) in items.into_iter().enumerate() {
        let work = Arc::clone(&work);
        let tx = tx.clone();
        let spawn_result = std::thread::Builder::new()
            .name("pty-shutdown-reap".into())
            .spawn(move || {
                let remaining = deadline.saturating_duration_since(std::time::Instant::now());
                let _ = tx.send((index, work(item, remaining)));
            });
        match spawn_result {
            Ok(_) => {
                pending.insert(index, label);
            }
            Err(spawn_error) => {
                errors.push(format!(
                    "PTY {label} reap thread spawn failed: {spawn_error}"
                ));
            }
        }
    }
    drop(tx);
    while !pending.is_empty() {
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        if remaining.is_zero() {
            while let Ok((index, result)) = rx.try_recv() {
                pending.remove(&index);
                if let Err(error) = result {
                    errors.push(error);
                }
            }
            break;
        }
        match rx.recv_timeout(remaining) {
            Ok((index, result)) => {
                pending.remove(&index);
                if let Err(error) = result {
                    errors.push(error);
                }
            }
            Err(_) => break,
        }
    }
    for (_, label) in pending {
        errors.push(format!(
            "PTY {label} reap timed out before shared shutdown deadline"
        ));
    }
    errors
}

fn shutdown(
    running: &crate::ComposedService,
    runtime: &tokio::runtime::Runtime,
    rest_api_active_for_exact_quit: bool,
) -> Vec<String> {
    // Shutdown order:
    // 1. Refuse external mutations with 503 (hooks get quiet 200, quit may finish); listener stays open.
    // 2. Polite stop all agents in parallel (4 s shared cap): interrupt/close, drain output, archive transcripts.
    // 3. Kill every still-live agent and PTY tree (all SESSIONS unfiltered), then revoke access.
    // 4. Close listener, fence writers, write final snapshot (holding step 2 archives), flush storage and WAL.
    // 5. Wait bounded for kills, clean up policies/surfaces/children, and return any leftovers.
    use codeterm_service_core::{crash, service::session_persist, startup};
    use codeterm_types::server_bootstrap::shutdown_deadlines;

    // Step 1: arm shutdown gate so external mutations get 503 while hooks get 200 and quit finishes.
    crash::shutdown::mark_shutting_down_for(crash::shutdown::ShutdownReason::Signal);
    codeterm_service_core::service::restore_admission::notify_changed();
    let mut teardown_budget = CleanupBudget::new(shutdown_deadlines::SERVER_TEARDOWN_BOUND);
    let spawn_gate = running.states.pty.lock().spawn_gate();
    spawn_gate.quiesce();
    running.service.mem.begin_shutdown();
    let surfaces =
        codeterm_service_core::service::surface::begin_surface_shutdown(&running.service);
    let mut leftovers = Vec::new();
    if let Some(curator) = running
        .service
        .try_ext::<codeterm_service_core::service::curator_runtime::CuratorEventShutdown>(
    ) {
        let curator_wait = teardown_budget.step_budget(std::time::Duration::from_secs(2));
        if !curator.stop(curator_wait) {
            let message = "Curator event loop did not stop before shutdown deadline".to_string();
            log::warn!("[shutdown] {message}");
            leftovers.push(message);
        }
    }
    let spawn_wait = teardown_budget.step_budget(shutdown_deadlines::SPAWN_GATE_WAIT);
    if let Err(error) = spawn_gate.wait_for_idle(std::time::Instant::now() + spawn_wait) {
        log::warn!("[shutdown] spawn gate wait failed: {error}");
        leftovers.push(error);
    }

    // Step 2: polite stop all agents in parallel (shared 4 s cap) so output drains and transcripts archive.
    let polite_sessions =
        codeterm_service_core::service::agent_runtime::engine::polite_stop_all_for_server_exit(
            &running.service,
            teardown_budget.step_budget(shutdown_deadlines::AGENT_POLITE_STOP),
        );
    running.service.capture_shutdown_shells();

    // Step 3: kill every still-live agent and PTY tree (unfiltered SESSIONS), then revoke access.
    #[cfg(windows)]
    let owned_tree = codeterm_util::process_tree::OwnedProcessTree::capture_current_server()
        .map_err(|error| io::Error::other(format!("Owned process tree capture failed: {error}")));
    let pending_agents =
        codeterm_service_core::service::agent_runtime::engine::kill_all_for_server_exit(
            &running.service,
            polite_sessions,
        );
    let reapers = running.states.pty.lock().begin_shutdown();
    let active_reapers = match reapers {
        Ok(reapers) => {
            let items = reapers
                .into_iter()
                .map(|reaper| (reaper.pty_id().to_string(), reaper))
                .collect();
            let (active, kill_errors) = kill_all_items(items, |reaper| reaper.start_teardown());
            for error in kill_errors {
                log::warn!("[shutdown] PTY kill_tree failed: {error}");
                leftovers.push(error);
            }
            active
        }
        Err(error) => {
            let message = error.to_string();
            log::warn!("[shutdown] PTY begin_shutdown failed: {message}");
            leftovers.push(message);
            Vec::new()
        }
    };
    pending_agents.revoke_access();
    running.service.revoke_all_tab_credentials();

    // Step 4: close listener, fence writers, write final snapshot, flush storage, checkpoint & fence WAL.
    if !rest_api_active_for_exact_quit {
        if let Err(error) = runtime.block_on(running.states.rest_api.shutdown_and_wait_bounded(
            teardown_budget.step_budget(shutdown_deadlines::REST_API_SHUTDOWN),
        )) {
            log::warn!("[shutdown] REST API stop failed: {error}");
            leftovers.push(error);
        }
    }
    match session_persist::commit_final_snapshot_and_stop_bounded(
        &running.service,
        &running.service.mux,
        teardown_budget.step_budget(shutdown_deadlines::SESSION_PERSIST_STOP),
    ) {
        Ok(codeterm_service_core::session::store::SaveOutcome::Saved) => {}
        Ok(outcome) => {
            let message = format!("Shutdown snapshot refused: {outcome:?}");
            log::warn!("[shutdown] {message}");
            leftovers.push(message);
        }
        Err(error) => {
            log::warn!("[shutdown] session snapshot/stop failed: {error}");
            leftovers.push(error);
        }
    }
    // Dedicated durability budgets: earlier teardown overruns cannot starve storage or WAL checkpoint,
    // and durability elapsed time (capped at SERVER_DURABILITY_BOUND) does not starve Step 5 kill waits.
    let durability_started = std::time::Instant::now();
    if let Err(error) = startup::shutdown_bounded_with_timeout(
        &running.states.storage,
        shutdown_deadlines::STORAGE_SHUTDOWN,
    ) {
        let message = error.to_string();
        log::warn!("[shutdown] storage shutdown failed: {message}");
        leftovers.push(message);
    }
    if let Err(error) = running
        .service
        .mem
        .checkpoint_and_close_bounded(shutdown_deadlines::MEM_CHECKPOINT)
    {
        log::warn!("[shutdown] memory checkpoint failed: {error}");
        leftovers.push(error);
    }
    teardown_budget.credit_separate_phase(
        durability_started.elapsed(),
        shutdown_deadlines::SERVER_DURABILITY_BOUND,
    );

    // Step 5: wait bounded for kills, clean up policies/surfaces/children, return leftovers.
    for error in pending_agents
        .wait_bounded(teardown_budget.step_budget(shutdown_deadlines::AGENT_KILL_WAIT))
    {
        log::warn!("[shutdown] {error}");
        leftovers.push(error);
    }
    #[cfg(windows)]
    if let Err(error) = owned_tree.and_then(|tree| {
        tree.terminate_remaining(
            teardown_budget.step_budget(shutdown_deadlines::PROCESS_TREE_TERMINATE),
        )
        .map_err(|error| io::Error::other(format!("Owned process tree exit failed: {error}")))
    }) {
        let message = error.to_string();
        log::warn!("[shutdown] {message}");
        leftovers.push(message);
    }
    let pty_deadline =
        std::time::Instant::now() + teardown_budget.step_budget(shutdown_deadlines::PTY_REAP_TOTAL);
    for error in run_parallel_bounded(active_reapers, pty_deadline, |active, timeout| {
        active.wait_bounded(timeout)
    }) {
        log::warn!("[shutdown] {error}");
        leftovers.push(error);
    }
    surfaces.wait_bounded(teardown_budget.step_budget(shutdown_deadlines::SURFACES_WAIT));
    let stopped_plugin_execs = codeterm_service_core::plugin::shutdown_plugin_execs();
    if stopped_plugin_execs > 0 {
        log::info!("[shutdown] stopped {stopped_plugin_execs} plugin exec process tree(s)");
    }
    let stopped_git = codeterm_plugins::stop_live_git_children();
    if stopped_git > 0 {
        log::info!(
            "[shutdown] stopped {stopped_git} plugin git child(ren) still writing the data dir"
        );
    }
    codeterm_service_core::keepawake::cleanup_active_children_for_exit_with_state(
        &running.states.keepawake,
    );
    leftovers
}

fn audit_sink(
    options: &LaunchOptions,
    identity: &ResolvedInstancePaths,
) -> io::Result<Option<std::fs::File>> {
    let Some(_) = &options.probe_sink else {
        return Ok(None);
    };
    std::fs::create_dir_all(identity.data())?;
    let mut options = std::fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(identity.data().join("process-init.jsonl"))
        .map(Some)
}

fn note(sink: &mut Option<std::fs::File>, phase: &str) -> io::Result<()> {
    use std::io::Write;
    if let Some(file) = sink {
        writeln!(
            file,
            "{}",
            serde_json::json!({ "pid": std::process::id(), "phase": phase })
        )?;
        file.sync_all()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests;
