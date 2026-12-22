use super::*;
use async_trait::async_trait;
use tokio::sync::{mpsc, oneshot};

#[cfg(test)]
pub struct Observer(mpsc::UnboundedSender<&'static str>);

#[derive(Default)]
pub struct Activity {
    registry_activation: AtomicBool,
}

pub struct ActivityGuard<'a>(&'a Activity);

impl Drop for ActivityGuard<'_> {
    fn drop(&mut self) {
        self.0.registry_activation.store(false, Ordering::Release);
    }
}

pub enum Operation {
    ConfirmReceiver(Box<ReceiverCommit>),
    StopLocal {
        expected_generation: u64,
    },
    Read {
        friendship_id: String,
        through_message_id: String,
        expected_generation: u64,
    },
    Files {
        command: super::files::Command,
        caller: Option<String>,
        nonce: Option<String>,
    },
    Command {
        command: NeighborRuntimeCommand,
        caller: Option<String>,
        nonce: Option<String>,
    },
    RegistryChanged,
    Refuse {
        friendship: String,
        message_id: String,
        listener_generation: u64,
    },
    #[cfg(not(any(test, feature = "test-support")))]
    Restore,
}

pub enum Outcome {
    Value(Value),
    ReceiverCommitted(Box<ReceiverCommit>),
}

pub struct Continuation {
    pub command: NeighborRuntimeCommand,
    pub caller: Option<String>,
    pub nonce: Option<String>,
}

pub struct ReceiverCommit {
    pub committed: receiver::selection::Committed,
    pub continuation: Option<Continuation>,
}

pub struct Request {
    port: Box<dyn OperationPort>,
    generation: u64,
    operation: Operation,
    reply: oneshot::Sender<Result<Outcome, String>>,
}

pub trait NeighborsExt {
    fn neighbor_registry_activation_active(&self) -> bool;
    #[cfg(test)]
    fn fixture_neighbor_registry_activation(&self) -> impl Drop + '_;
    fn confirm_neighbor_receiver(
        &self,
        phase: Box<ReceiverCommit>,
    ) -> impl std::future::Future<Output = Result<Value, String>> + Send;
    #[cfg(test)]
    fn observe_neighbor_owner_for_test(&self, sender: mpsc::UnboundedSender<&'static str>);
    #[cfg(test)]
    fn observe_neighbor_operation(&self, event: &'static str);
    fn require_neighbor_generation(&self, generation: u64) -> Result<(), String>;
    fn neighbor_operation(
        &self,
        operation: Operation,
    ) -> impl std::future::Future<Output = Result<Outcome, String>> + Send;
    fn try_enqueue_neighbor_operation(&self, operation: Operation) -> Result<(), String>;
    fn shutdown_neighbor_owner(&self);
    fn run_neighbor_operation(
        &self,
        generation: u64,
        operation: Operation,
    ) -> impl std::future::Future<Output = Result<Outcome, String>> + Send;
}

impl NeighborsExt for ServiceContext {
    fn neighbor_registry_activation_active(&self) -> bool {
        self.extensions
            .get_or_init(Activity::default)
            .registry_activation
            .load(Ordering::Acquire)
    }

    #[cfg(test)]
    fn fixture_neighbor_registry_activation(&self) -> impl Drop + '_ {
        let activity = self.extensions.get_or_init(Activity::default);
        activity.registry_activation.store(true, Ordering::Release);
        ActivityGuard(activity)
    }

    async fn confirm_neighbor_receiver(&self, phase: Box<ReceiverCommit>) -> Result<Value, String> {
        use super::super::projection::ReceiverConfirmation;
        #[cfg(test)]
        self.observe_neighbor_operation("confirmation_waiting");
        let observed = self
            .wait_neighbor_projection_receiver(
                &phase.committed.registry.uid,
                phase.committed.login_generation,
                &phase.committed.friendship,
                phase.committed.revision,
            )
            .await;
        let explicit = phase.continuation.is_none();
        let result = phase.committed.result.clone();
        if observed != Ok(ReceiverConfirmation::Observed) {
            log::debug!("[neighbors] receiver assignment committed; projection confirmation pending: {observed:?}");
            return if explicit {
                Ok(result)
            } else {
                Err(receiver_preparation_pending())
            };
        }
        let confirmation = self
            .neighbor_operation(Operation::ConfirmReceiver(phase))
            .await;
        match confirmation {
            Ok(Outcome::Value(value)) => Ok(value),
            Ok(Outcome::ReceiverCommitted(_)) => Err("Invalid Neighbor confirmation phase".into()),
            Err(error) if explicit => {
                log::debug!("[neighbors] receiver assignment committed; local reconciliation pending: {error}");
                Ok(result)
            }
            Err(error) => {
                log::debug!("[neighbors] receiver assignment committed; original action not resumed: {error}");
                Err(format!("Neighbor receiver assignment committed; local preparation unavailable: {error}"))
            }
        }
    }
    #[cfg(test)]
    fn observe_neighbor_owner_for_test(&self, sender: mpsc::UnboundedSender<&'static str>) {
        self.extensions.get_or_init(|| Observer(sender));
    }

    #[cfg(test)]
    fn observe_neighbor_operation(&self, event: &'static str) {
        if let Some(observer) = self.try_ext::<Observer>() {
            let _ = observer.0.send(event);
        }
    }
    fn require_neighbor_generation(&self, generation: u64) -> Result<(), String> {
        if self.neighbor_cell().generation.load(Ordering::Acquire) != generation {
            return Err("Neighbor account changed".into());
        }
        Ok(())
    }

    async fn neighbor_operation(&self, operation: Operation) -> Result<Outcome, String> {
        let response = enqueue_neighbor_operation(self, operation)?;
        response
            .await
            .map_err(|_| "Neighbor operation interrupted")?
    }

    fn try_enqueue_neighbor_operation(&self, operation: Operation) -> Result<(), String> {
        let _ = enqueue_neighbor_operation(self, operation)?;
        Ok(())
    }

    fn shutdown_neighbor_owner(&self) {
        let cell = self.neighbor_cell();
        cell.owner_closed.store(true, Ordering::Release);
        cell.owner.lock().take();
        if let Some(task) = cell.owner_task.lock().take() {
            task.abort();
        }
    }

    async fn run_neighbor_operation(
        &self,
        generation: u64,
        operation: Operation,
    ) -> Result<Outcome, String> {
        self.require_neighbor_generation(generation)?;
        let activity = self.extensions.get_or_init(Activity::default);
        activity.registry_activation.store(
            matches!(&operation, Operation::RegistryChanged),
            Ordering::Release,
        );
        let _activity = ActivityGuard(activity);
        match operation {
            Operation::ConfirmReceiver(phase) => {
                if let Some(next) = &phase.continuation {
                    self.authorize_neighbor_runtime(
                        &next.command,
                        next.caller.as_deref(),
                        next.nonce.as_deref(),
                    )
                    .await?;
                }
                let observed = self
                    .reconcile_committed_neighbor_receiver(
                        &phase.committed,
                        phase.continuation.is_some(),
                    )
                    .await;
                if observed != Ok(super::super::projection::ReceiverConfirmation::Observed) {
                    log::debug!("[neighbors] receiver assignment committed; owned confirmation pending: {observed:?}");
                    return if phase.continuation.is_none() {
                        Ok(Outcome::Value(phase.committed.result))
                    } else {
                        Err(receiver_preparation_pending())
                    };
                }
                if let Some(next) = phase.continuation {
                    self.require_neighbor_friend_receiver(&phase.committed.friendship, Some(phase.committed.revision))
                        .map_err(|error| format!("Neighbor receiver assignment committed; local preparation unavailable: {error}"))?;
                    self.neighbor_runtime_owned(
                        next.command,
                        next.caller.as_deref(),
                        next.nonce.as_deref(),
                        phase.committed.generation,
                        Some(&phase.committed),
                    )
                    .await
                } else {
                    Ok(Outcome::Value(phase.committed.result))
                }
            }
            Operation::StopLocal {
                expected_generation,
            } => {
                self.require_neighbor_generation(expected_generation)?;
                self.drain_neighbor_stop_local(generation).await?;
                Ok(Outcome::Value(Value::Null))
            }
            Operation::Read {
                friendship_id,
                through_message_id,
                expected_generation,
            } => {
                self.require_neighbor_generation(expected_generation)?;
                self.neighbor_read_owned(friendship_id, through_message_id, generation)
                    .await
                    .map(Outcome::Value)
            }
            Operation::Files {
                command,
                caller,
                nonce,
            } => self
                .neighbor_files_owned(command, caller.as_deref(), nonce.as_deref(), generation)
                .await
                .map(Outcome::Value),
            Operation::RegistryChanged => {
                #[cfg(test)]
                self.observe_neighbor_operation("activation_admitted");
                let (transport, registry, scope, metadata) = self.neighbor_ports().await?;
                self.start_neighbor_listeners(
                    transport.clone(),
                    registry,
                    scope,
                    metadata,
                    generation,
                )
                .await?;
                Ok(Outcome::Value(Value::Null))
            }
            Operation::Command {
                command,
                caller,
                nonce,
            } => {
                self.neighbor_runtime_owned(
                    command,
                    caller.as_deref(),
                    nonce.as_deref(),
                    generation,
                    None,
                )
                .await
            }
            Operation::Refuse {
                friendship,
                message_id,
                listener_generation,
            } => {
                if self
                    .neighbor_cell()
                    .listener_generation
                    .load(Ordering::Acquire)
                    != listener_generation
                {
                    return Err("Neighbor listener changed".into());
                }
                let (transport, registry, scope, metadata) = self.neighbor_ports().await?;
                self.require_neighbor_generation(generation)?;
                let lifecycle = InstallationKeys {
                    store: &self.neighbor_key_store().map_err(|e| e.to_string())?,
                    registry: registry.as_ref(),
                    scope,
                    uid: &transport.uid,
                };
                let author = self
                    .neighbor_author(
                        metadata
                            .settings()
                            .await
                            .map_err(|e| e.to_string())?
                            .bindings
                            .get(&friendship)
                            .map(String::as_str),
                    )
                    .map_err(|e| e.to_string())?;
                self.send_neighbor(
                    transport.as_ref(),
                    &lifecycle,
                    &metadata,
                    Outgoing {
                        message_id: None,
                        authority: authority::SendAuthority::FriendshipGrant,
                        friendship,
                        kind: Kind::Refusal,
                        body: OutboundBody::Refusal,
                        in_reply_to: Some(message_id),
                        author,
                    },
                )
                .await
                .map(Outcome::Value)
                .map_err(|e| e.to_string())
            }
            #[cfg(not(any(test, feature = "test-support")))]
            Operation::Restore => {
                let (transport, registry, scope, metadata) = self.neighbor_ports().await?;
                self.start_neighbor_listeners(transport, registry, scope, metadata, generation)
                    .await?;
                Ok(Outcome::Value(Value::Null))
            }
        }
    }
}

fn enqueue_neighbor_operation(
    service: &ServiceContext,
    operation: Operation,
) -> Result<oneshot::Receiver<Result<Outcome, String>>, String> {
    let cell = service.neighbor_cell();
    if cell.owner_closed.load(Ordering::Acquire) {
        return Err("Neighbor operation queue closed".into());
    }
    #[cfg(test)]
    let registry_changed = matches!(&operation, Operation::RegistryChanged);
    let (reply, response) = oneshot::channel();
    {
        let mut owner = cell.owner.lock();
        if cell.owner_closed.load(Ordering::Acquire) {
            return Err("Neighbor operation queue closed".into());
        }
        let sender = owner.get_or_insert_with(|| {
            let (sender, requests) = mpsc::channel::<Request>(32);
            let task = tokio::spawn(run(requests));
            *cell.owner_task.lock() = Some(task.abort_handle());
            sender
        });
        sender
            .try_send(Request {
                port: Box::new(service.clone()),
                generation: cell.generation.load(Ordering::Acquire),
                operation,
                reply,
            })
            .map_err(|_| "Neighbor operation queue unavailable")?;
    }
    #[cfg(test)]
    if registry_changed {
        service.observe_neighbor_operation("activation_queued");
    }
    Ok(response)
}

fn receiver_preparation_pending() -> String {
    "Neighbor receiver assignment committed; local preparation pending. Do not repeat receiver selection.".into()
}

#[async_trait]
trait OperationPort: Send + Sync {
    async fn execute(&self, generation: u64, operation: Operation) -> Result<Outcome, String>;
}
#[async_trait]
impl OperationPort for ServiceContext {
    async fn execute(&self, generation: u64, operation: Operation) -> Result<Outcome, String> {
        self.run_neighbor_operation(generation, operation).await
    }
}
async fn run(mut requests: mpsc::Receiver<Request>) {
    while let Some(request) = requests.recv().await {
        let result = request
            .port
            .execute(request.generation, request.operation)
            .await;
        if let Err(Err(error)) = request.reply.send(result) {
            log::debug!("[neighbors] queued operation unavailable: {error}");
        }
    }
}

#[cfg(test)]
pub mod tests;
