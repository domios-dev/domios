//! Background tasks: mesh health, update check, agent idle poll.

use codeterm_service_core::keepawake;
use codeterm_service_core::mesh;

use codeterm_service_core::startup::AppStates;

/// Start the persistence worker and background monitoring threads.
pub(crate) fn start_background_tasks(
    service: &codeterm_service_core::service::ServiceState,
    states: &AppStates,
    bundles: Option<std::sync::Arc<codeterm_frontend_bundle::FrontendBundles>>,
) {
    if let Err(error) = codeterm_service_core::service::session_persist::start_worker(service) {
        log::error!("[session-persist] worker startup failed: {error}");
    }
    keepawake::start_supervisor(states.keepawake.clone(), service.ui.clone());

    let service_for_retention = service.weak_self();
    codeterm_service_core::async_runtime::spawn(async move {
        let mut sweep = tokio::time::interval(std::time::Duration::from_secs(60 * 60));
        sweep.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            sweep.tick().await;
            let Some(service) = service_for_retention.upgrade() else {
                return;
            };
            let _ = codeterm_service_core::async_runtime::spawn_blocking(move || {
                let now = chrono::Utc::now().timestamp_millis().max(0) as u64;
                service.expire_notifications(now);
                // The immediate first tick is the start-up sweep.
                service.sweep_agent_pads();
            })
            .await;
        }
    });

    // Mesh health probes on a 15s cadence and wakes immediately on mesh re-enable or connectivity changes.
    {
        let mesh = states.mesh.clone();
        let cfg = states.config.clone();
        let ui = service.ui.clone();
        let events = service.events.clone();
        let roster = service.weak_self();
        codeterm_util::named_thread::spawn("mesh-health", move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("Failed to create mesh health runtime");
            rt.block_on(async {
                use std::time::Duration;
                const PROBE_INTERVAL: Duration = Duration::from_secs(15);
                let mut last_sync_secs: std::collections::HashMap<String, u64> =
                    std::collections::HashMap::new();
                let mut gate_changes = mesh.lock().gate_watch();
                let probe_notify = mesh.lock().probe_notifier();
                let mut last_enable_gen = mesh.lock().mesh_enable_generation();
                let mut network = events.subscribe();
                let probe_tick = tokio::time::sleep(PROBE_INTERVAL);
                tokio::pin!(probe_tick);
                enum ProbeTarget {
                    All,
                    OfflineOnly,
                    Specific(std::collections::HashSet<String>),
                }
                loop {
                    let target = tokio::select! {
                        changed = gate_changes.changed() => {
                            if changed.is_err() {
                                return;
                            }
                            gate_changes.borrow_and_update();
                            let enabled = cfg.lock().mesh.enabled;
                            if !enabled {
                                last_sync_secs.clear();
                                continue;
                            }
                            let enable_gen = mesh.lock().mesh_enable_generation();
                            if enable_gen == last_enable_gen {
                                continue;
                            }
                            last_enable_gen = enable_gen;
                            last_sync_secs.clear();
                            ProbeTarget::All
                        }
                        changed = mesh_connectivity_changed(&mut network) => {
                            if changed.is_err() {
                                return;
                            }
                            if !cfg.lock().mesh.enabled {
                                last_sync_secs.clear();
                                continue;
                            }
                            let has_offline = mesh.lock().paired_peers.values().any(|peer| !peer.online);
                            if !has_offline {
                                continue;
                            }
                            ProbeTarget::OfflineOnly
                        }
                        _ = probe_notify.notified() => {
                            let requested: std::collections::HashSet<String> =
                                mesh.lock().take_pending_probe_peers().into_iter().collect();
                            if !cfg.lock().mesh.enabled {
                                last_sync_secs.clear();
                                continue;
                            }
                            if requested.is_empty() {
                                continue;
                            }
                            ProbeTarget::Specific(requested)
                        }
                        _ = &mut probe_tick => {
                            if !cfg.lock().mesh.enabled {
                                last_sync_secs.clear();
                                probe_tick.as_mut().reset(tokio::time::Instant::now() + PROBE_INTERVAL);
                                continue;
                            }
                            last_enable_gen = mesh.lock().mesh_enable_generation();
                            ProbeTarget::All
                        }
                    };
                    let peers: Vec<_> = mesh
                        .lock()
                        .paired_peers
                        .values()
                        .map(|peer| (peer.instance_id.clone(), peer.online))
                        .collect();
                    let paired_ids: std::collections::HashSet<_> =
                        peers.iter().map(|(id, _)| id.clone()).collect();
                    let mut probes = tokio::task::JoinSet::new();
                    for (peer_id, was_online) in peers {
                        let include = match &target {
                            ProbeTarget::All => true,
                            ProbeTarget::OfflineOnly => !was_online,
                            ProbeTarget::Specific(ids) => ids.contains(&peer_id),
                        };
                        if !include {
                            continue;
                        }
                        let probe_mesh = mesh.clone();
                        let last_sync = last_sync_secs.get(&peer_id).copied();
                        probes.spawn(async move {
                            let now = probe_mesh.lock().now();
                            let outcome =
                                mesh::health::check_peer_detailed(&probe_mesh, &peer_id, last_sync)
                                    .await;
                            (peer_id, was_online, now, outcome)
                        });
                    }
                    while let Some(result) = probes.join_next().await {
                        let Ok((peer_id, was_online, now, Some(outcome))) = result else {
                            continue;
                        };
                        last_sync_secs.insert(peer_id.clone(), now);
                        if outcome.identity_changed {
                            ui.emit("mesh-identity-changed", serde_json::Value::Null);
                        }
                        if outcome.state_changed || was_online != outcome.online {
                            ui.emit("mesh-state-changed", serde_json::Value::Null);
                        }
                        let needs_announce = outcome.online
                            && !was_online
                            && mesh.lock().has_unacked_announce(&peer_id);
                        if needs_announce {
                            let _ = mesh::broadcast_announce(&mesh, Some(&peer_id)).await;
                        }
                    }
                    last_sync_secs.retain(|id, _| paired_ids.contains(id));
                    if !matches!(target, ProbeTarget::Specific(_)) {
                        // Backstop for tabs closed on a peer while no client was listing them.
                        if let Some(service) = roster.upgrade() {
                            service.refresh_all_remote_team_members().await;
                        }
                        probe_tick
                            .as_mut()
                            .reset(tokio::time::Instant::now() + PROBE_INTERVAL);
                    }
                }
            });
        });
    }

    // Keep address cache fresh: startup burst, then announce loop.
    {
        let mesh = states.mesh.clone();
        let cfg = states.config.clone();
        codeterm_util::named_thread::spawn("mesh-announce", move || {
            let rt = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .expect("Failed to create mesh announce runtime");
            rt.block_on(async {
                use std::time::Duration;
                use super::mesh_announce::Readiness;
                let mut gate_changes = mesh.lock().gate_watch();
                let mut readiness;
                // Startup burst runs only while mesh is enabled.
                let startup_enabled = cfg.lock().mesh.enabled;
                if startup_enabled {
                    let _ = mesh::refresh_local_addresses(&mesh).await;
                    readiness = {
                        let manager = mesh.lock();
                        gate_changes.borrow_and_update();
                        Readiness::snapshot(&manager, true)
                    };
                    let report = mesh::broadcast_announce(&mesh, None).await;
                    log::info!(
                        "[mesh/announce.startup] sent={} ok={} stale={} errors={}",
                        report.sent,
                        report.ok,
                        report.stale_peers.len(),
                        report.errors.len()
                    );
                } else {
                    readiness = Readiness::snapshot(&mesh.lock(), false);
                }

                let mut last_heartbeat = std::time::Instant::now();
                let refresh_tick = tokio::time::sleep(announce_refresh_delay());
                tokio::pin!(refresh_tick);
                loop {
                    let periodic = tokio::select! {
                        changed = gate_changes.changed() => {
                            if changed.is_err() {
                                return;
                            }
                            false
                        }
                        _ = &mut refresh_tick => {
                            refresh_tick.as_mut().reset(tokio::time::Instant::now() + announce_refresh_delay());
                            true
                        }
                    };
                    // Re-check mesh toggle each tick; offline skips refresh.
                    let enabled = cfg.lock().mesh.enabled;
                    if !enabled {
                        readiness.update(Readiness::snapshot(&mesh.lock(), false));
                        continue;
                    }
                    let changed = periodic && mesh::refresh_local_addresses(&mesh).await;
                    let became_ready = {
                        let manager = mesh.lock();
                        gate_changes.borrow_and_update();
                        readiness.update(Readiness::snapshot(&manager, true))
                    };
                    let heartbeat_due = periodic && last_heartbeat.elapsed() >= Duration::from_secs(90);
                    if !changed && !heartbeat_due && !became_ready {
                        continue;
                    }
                    let report = if changed && !became_ready && !heartbeat_due {
                        mesh::broadcast_address_change(&mesh).await
                    } else {
                        mesh::broadcast_announce(&mesh, None).await
                    };
                    last_heartbeat = std::time::Instant::now();
                    let kind = if became_ready {
                        "readiness"
                    } else if changed {
                        "addr-change"
                    } else {
                        "heartbeat"
                    };
                    if report.sent > 0 {
                        // Periodic heartbeat is debug; addr-change or any send error is INFO.
                        if changed || !report.errors.is_empty() {
                            log::info!(
                                "[mesh/announce.{}] sent={} ok={} stale={} errors={}",
                                kind,
                                report.sent,
                                report.ok,
                                report.stale_peers.len(),
                                report.errors.len()
                            );
                        } else {
                            log::debug!(
                                "[mesh/announce.{}] sent={} ok={} stale={} errors={}",
                                kind,
                                report.sent,
                                report.ok,
                                report.stale_peers.len(),
                                report.errors.len()
                            );
                        }
                    }
                }
            });
        });
    }

    {
        let update_st = states.update.clone();
        let update_ui = service.ui.clone();
        codeterm_service_core::async_runtime::spawn(async move {
            codeterm_commands::update::discovery::lifecycle::run(update_ui, update_st, bundles)
                .await;
        });
    }

    {
        let tracker = states.agent_tracker.clone();
        let mux = states.mux.clone();
        let idle_timeout = {
            let cfg = states.config.lock();
            std::time::Duration::from_secs(cfg.agent.idle_timeout_s as u64)
        };
        let poll_interval = {
            let cfg = states.config.lock();
            std::time::Duration::from_millis(cfg.agent.poll_interval_ms as u64)
        };
        let service = service.clone();
        codeterm_util::named_thread::spawn("agent-idle-poll", move || {
            loop {
                std::thread::sleep(poll_interval);
                // Hold tracker lock for collect, then unlock before mux updates.
                let changed = {
                    let mut t = tracker.lock();
                    let pty_ids = t.all_ids();
                    let mut changes = Vec::new();
                    for pty_id in pty_ids {
                        let prev = t.get_status(&pty_id);
                        t.check_idle(&pty_id, idle_timeout);
                        let now = t.get_status(&pty_id);
                        if now != prev {
                            changes.push((pty_id, prev, now));
                        }
                    }
                    changes
                }; // tracker lock released here

                for (pty_id, raw_prev, raw_now) in changed {
                    codeterm_service_core::service::pty_io::notify_submit_cycle_status_transition(
                        &pty_id, raw_prev, raw_now,
                    );
                    let tab_id = mux.write().tab_id_for_pty(&pty_id);
                    if let Some(pid) = tab_id {
                        log::info!(
                            "[idle-poll] {} {:?} (tab={})",
                            &pty_id[..pty_id.len().min(8)],
                            raw_now,
                            pid
                        );
                        {
                            let prev = service.reconciled_tab_status_for_id(&pid, raw_prev);
                            let now = service.reconciled_tab_status_for_id(&pid, raw_now);
                            service.emit_tab_status_if_changed(&pty_id, prev, now);
                        }

                        // Agent exits are handled in output.rs, not idle poll.
                    }
                }

                // Exit detection moved from idle-poll to output.rs.
            }
        });
    }

    // Runaway test-binary sweeper — kills orphan */target/*/deps/* processes.
    {
        let cfg = states.config.clone();
        codeterm_util::named_thread::spawn("runaway-sweeper", move || {
            // Initial delay: give the daemon a moment to settle before first sweep.
            std::thread::sleep(std::time::Duration::from_secs(60));
            loop {
                let runaway_cfg = cfg.lock().runaway.clone();
                if runaway_cfg.enabled {
                    codeterm_service_core::runaway_sweeper::sweep_once(&runaway_cfg);
                }
                std::thread::sleep(std::time::Duration::from_secs(60));
            }
        });
    }
}

async fn mesh_connectivity_changed(
    events: &mut tokio::sync::broadcast::Receiver<codeterm_events::SeqEvent>,
) -> Result<(), ()> {
    use codeterm_neighbors_service::service::account_mesh::reconcile::CONNECTIVITY_CHANGED;
    loop {
        match events.recv().await {
            Ok(event)
                if matches!(
                    event.event,
                    codeterm_events::SystemEvent::Generic { ref event_type, .. }
                        if event_type == CONNECTIVITY_CHANGED
                ) =>
            {
                return Ok(());
            }
            Ok(_) => {}
            Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => return Ok(()),
            Err(tokio::sync::broadcast::error::RecvError::Closed) => return Err(()),
        }
    }
}

fn announce_refresh_delay() -> std::time::Duration {
    let jitter = (std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .subsec_nanos()
        % 5) as u64;
    std::time::Duration::from_secs(15 + jitter)
}
