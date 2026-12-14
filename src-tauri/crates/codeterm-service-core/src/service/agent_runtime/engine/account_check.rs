//! One account check per account at a time: tabs that start together wait for it and share its answer,
//! because many parallel checks on a slow computer time out without any account problem.

use super::{credential_stamp, Session};
use crate::service::{provider_accounts, ServiceContext};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

/// Checks of one account that may run side by side for different folders.
const PARALLEL_CHECKS: usize = 3;

/// `None` until the check ends.
type Answer = Option<Value>;

struct Account {
    slots: Arc<Semaphore>,
    failures: watch::Sender<u64>,
    running: HashMap<String, watch::Receiver<Answer>>,
}

impl Default for Account {
    fn default() -> Self {
        Self {
            slots: Arc::new(Semaphore::new(PARALLEL_CHECKS)),
            failures: watch::Sender::new(0),
            running: HashMap::new(),
        }
    }
}

#[derive(Clone, Default)]
struct Checks(Arc<Mutex<HashMap<String, Account>>>);

pub(super) enum Entry {
    /// Another tab just checked this account; a failed check is shared as a failed check.
    Shared(Value),
    /// This tab checks, and the others wait for [`Lead::finish`].
    Lead(Lead),
}

pub(super) struct Lead {
    checks: Checks,
    account: String,
    folder: String,
    answer: Option<watch::Sender<Answer>>,
    _slot: Option<OwnedSemaphorePermit>,
}

fn failed() -> Value {
    json!({ "failed": true })
}

impl Lead {
    pub(super) fn finish(mut self, authority: Option<&Value>) {
        let read = authority.filter(|authority| authority["cliAuth"] != "unknown");
        self.settle(read.cloned().unwrap_or_else(failed));
    }

    fn settle(&mut self, answer: Value) {
        let Some(sender) = self.answer.take() else {
            return;
        };
        let mut accounts = self.checks.0.lock();
        if let Some(account) = accounts.get_mut(&self.account) {
            account.running.remove(&self.folder);
            if answer["failed"] == true {
                account.failures.send_modify(|count| *count += 1);
            }
            if account.running.is_empty() {
                accounts.remove(&self.account);
            }
        }
        sender.send_replace(Some(answer));
    }
}

impl Drop for Lead {
    fn drop(&mut self) {
        self.settle(failed());
    }
}

/// `None` when this agent does not check an account through its runtime. Without `shared` the caller
/// needs a check that starts now, so it neither waits for another one nor lends its own.
pub(super) async fn enter(
    svc: &ServiceContext,
    session: &Arc<Session>,
    shared: bool,
) -> Option<Entry> {
    if !shared {
        return None;
    }
    let (account, folder) = key(svc, session).await?;
    let checks = svc.ext_or_init::<Checks>(Default::default).clone();
    Some(join(checks, account, folder).await)
}

async fn join(checks: Checks, account: String, folder: String) -> Entry {
    let (sender, receiver) = watch::channel(None);
    let (running, slots, mut failures) = {
        let mut accounts = checks.0.lock();
        let entry = accounts.entry(account.clone()).or_default();
        let running = entry.running.get(&folder).cloned();
        if running.is_none() {
            entry.running.insert(folder.clone(), receiver);
        }
        (running, entry.slots.clone(), entry.failures.subscribe())
    };
    if let Some(running) = running {
        return Entry::Shared(finished(running).await);
    }
    let mut lead = Lead {
        checks,
        account,
        folder,
        answer: Some(sender),
        _slot: None,
    };
    tokio::select! {
        biased;
        // The account could not be read for a tab ahead in the line, so waiting longer helps nobody.
        _ = failures.changed() => {
            lead.settle(failed());
            return Entry::Shared(failed());
        }
        slot = slots.acquire_owned() => lead._slot = slot.ok(),
    }
    Entry::Lead(lead)
}

async fn finished(mut running: watch::Receiver<Answer>) -> Value {
    let answer = running
        .wait_for(Option::is_some)
        .await
        .map(|answer| answer.clone());
    answer.ok().flatten().unwrap_or_else(failed)
}

/// The account with its credentials and billing answer, and the folder whose settings may differ.
async fn key(svc: &ServiceContext, session: &Arc<Session>) -> Option<(String, String)> {
    let checks_account = session
        .adapter
        .lock()
        .as_ref()
        .and_then(|adapter| adapter.agent_runtime())
        .is_some_and(|runtime| runtime.sdk_runtime.is_some());
    if !checks_account {
        return None;
    }
    let (tab, folder) = {
        let context = session.context.lock();
        (context.tab_id.clone(), context.cwd.clone())
    };
    let account = session.account.lock().clone();
    let profile = svc
        .mux
        .read()
        .get_tab(&tab)
        .and_then(super::super::launch_profile::of_tab);
    let answer = provider_accounts::selected_billing_answer(
        svc,
        &session.provider,
        &account,
        profile.as_deref(),
    );
    let (owner, provider) = (svc.clone(), session.provider.clone());
    let invocation = session.invocation.lock().clone();
    let stamp = codeterm_plugin::js_runtime::spawn_blocking(move || {
        credential_stamp::capture(&owner, &provider, invocation.as_deref())
    })
    .await
    .ok()
    .flatten();
    Some((
        format!(
            "{:?}",
            (&session.provider, &account, &profile, &answer, &stamp)
        ),
        folder,
    ))
}

#[cfg(test)]
mod tests;
