use super::*;
use std::path::PathBuf;
use std::sync::mpsc::{sync_channel, SyncSender};
use tokio::sync::oneshot;

pub struct Request {
    root: PathBuf,
    backend: String,
    identity: Option<Identity>,
    reply: oneshot::Sender<Result<(), String>>,
}

struct Worker {
    sender: Option<SyncSender<Request>>,
    thread: Option<std::thread::JoinHandle<()>>,
}

pub struct IdentityWriter(parking_lot::Mutex<Result<Worker, String>>);

impl Default for IdentityWriter {
    fn default() -> Self {
        let (sender, receiver) = sync_channel::<Request>(16);
        let started = std::thread::Builder::new()
            .name("account-identity-store".into())
            .spawn(move || {
                while let Ok(request) = receiver.recv() {
                    let result = remember(&request.root, &request.backend, request.identity);
                    let _ = request.reply.send(result);
                }
            });
        Self(parking_lot::Mutex::new(
            started
                .map(|thread| Worker {
                    sender: Some(sender),
                    thread: Some(thread),
                })
                .map_err(|error| error.to_string()),
        ))
    }
}

impl IdentityWriter {
    pub async fn remember(
        &self,
        root: PathBuf,
        backend: String,
        identity: Option<Identity>,
    ) -> Result<(), String> {
        let sender = {
            let state = self.0.lock();
            state
                .as_ref()
                .map_err(Clone::clone)?
                .sender
                .clone()
                .ok_or_else(|| "Account identity persistence stopped".to_owned())?
        };
        let (reply, result) = oneshot::channel();
        sender
            .try_send(Request {
                root,
                backend,
                identity,
                reply,
            })
            .map_err(|_| "Account identity persistence is unavailable".to_owned())?;
        result
            .await
            .map_err(|_| "Account identity persistence stopped".to_owned())?
    }

    pub fn shutdown(&self) {
        let thread = {
            let mut state = self.0.lock();
            let Ok(worker) = state.as_mut() else {
                return;
            };
            worker.sender.take();
            worker.thread.take()
        };
        if let Some(thread) = thread {
            let _ = thread.join();
        }
    }
}

impl Drop for IdentityWriter {
    fn drop(&mut self) {
        self.shutdown();
    }
}
