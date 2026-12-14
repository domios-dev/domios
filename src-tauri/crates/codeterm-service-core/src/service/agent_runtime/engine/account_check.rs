//! One account check per account at a time: tabs that start together wait for it and share its answer,
//! because many parallel checks on a slow computer time out without any account problem.

use super::{credential_stamp, Session};
use crate::service::{provider_accounts, ServiceContext};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::{watch, OwnedSemaphorePermit, Semaphore};

/// A check that takes longer than this is reported as "could not check", which retries by itself.
const LONGEST_WAIT: Duration = Duration::from_secs(45);
/// Checks of one account that may run side by side for different folders.
const PARALLEL_CHECKS: usize = 3;

/// `None` until the check ends.
type Answer = Option<Value>;

struct Account {
    slots: Arc<Semaphore>,
    failures: watch::Sender<u64>,
    /// By folder: the tab that checks, and its answer.
    running: HashMap<String, (String, watch::Receiver<Answer>)>,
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

pub(in crate::service::agent_runtime) enum Entry {
    /// Another tab just checked this account; a failed check is shared as a failed check.
    Shared(Value),
    /// This tab checks, and the others wait for [`Lead::finish`].
    Lead(Lead),
}

pub(in crate::service::agent_runtime) struct Lead {
    checks: Checks,
    account: String,
    folder: String,
    answer: Option<watch::Sender<Answer>>,
    _slot: Option<OwnedSemaphorePermit>,
    /// Whether this tab began to check. Before that, going away says nothing about the account.
    begun: bool,
}

fn failed() -> Value {
    json!({ "failed": true })
}

impl Lead {
    pub(super) fn finish(mut self, authority: Option<&Value>) {
        let read = authority.filter(|authority| authority["cliAuth"] != "unknown");
        self.settle(Some(read.cloned().unwrap_or_else(failed)));
    }

    fn begin(mut self) -> Self {
        self.begun = true;
        self
    }

    /// Without an answer the waiting tabs go on as if this one had never come.
    fn settle(&mut self, answer: Option<Value>) {
        let Some(sender) = self.answer.take() else {
            return;
        };
        let mut accounts = self.checks.0.lock();
        if let Some(account) = accounts.get_mut(&self.account) {
            account.running.remove(&self.folder);
            let failed = answer
                .as_ref()
                .is_some_and(|answer| answer["failed"] == true);
            if self.begun && failed {
                account.failures.send_modify(|count| *count += 1);
            }
            if account.running.is_empty() {
                accounts.remove(&self.account);
            }
        }
        drop(accounts);
        if answer.is_some() {
            sender.send_replace(answer);
        }
    }
}

impl Drop for Lead {
    fn drop(&mut self) {
        self.settle(self.begun.then(failed));
    }
}

/// Gives up what [`prepare`] got, however the start ends, so no other tab waits for it.
pub(super) struct Prepared(Arc<Session>);

impl Drop for Prepared {
    fn drop(&mut self) {
        let unused = self.0.account_check.lock().take();
        drop(unused);
    }
}

/// Waits for a place or an answer before this agent starts, so nothing of the tab is held meanwhile.
pub(super) async fn prepare(svc: &ServiceContext, session: &Arc<Session>) -> Option<Prepared> {
    let running = session.process.lock().as_ref().is_some_and(|process| {
        process.ended.borrow().is_none() && process.client.ended().borrow().is_none()
    });
    if running && !super::super::login::billing_choice_changed(svc, session) {
        return None;
    }
    let entry = enter(svc, session).await?;
    let unused = session.account_check.lock().replace(entry);
    drop(unused);
    Some(Prepared(session.clone()))
}

/// The answer to take over, or the check this agent makes from now on.
pub(super) fn begin(session: &Session, entry: Option<Entry>) -> (Option<Value>, Option<Lead>) {
    session.login.lock().shared_check = None;
    match entry {
        Some(Entry::Shared(answer)) => (Some(answer), None),
        Some(Entry::Lead(lead)) => (None, Some(lead.begin())),
        None => (None, None),
    }
}

/// `None` when this agent checks for itself: its runtime has no account, or the tab is being stopped.
pub(super) async fn enter(svc: &ServiceContext, session: &Arc<Session>) -> Option<Entry> {
    let mut stopped = session.recovery.observe();
    let wait = async {
        let (account, folder) = key(svc, session).await?;
        let tab = session.context.lock().tab_id.clone();
        let checks = svc.ext_or_init::<Checks>(Default::default).clone();
        join(checks, account, folder, tab).await
    };
    tokio::select! {
        biased;
        _ = stopped.changed() => None,
        entry = tokio::time::timeout(LONGEST_WAIT, wait) => {
            entry.unwrap_or_else(|_| Some(Entry::Shared(failed())))
        }
    }
}

async fn join(checks: Checks, account: String, folder: String, tab: String) -> Option<Entry> {
    loop {
        let (sender, receiver) = watch::channel(None);
        let (running, slots, mut failures) = {
            let mut accounts = checks.0.lock();
            let entry = accounts.entry(account.clone()).or_default();
            let running = entry.running.get(&folder).cloned();
            if running.is_none() {
                entry
                    .running
                    .insert(folder.clone(), (tab.clone(), receiver));
            }
            (running, entry.slots.clone(), entry.failures.subscribe())
        };
        if let Some((owner, running)) = running {
            // A tab never waits for itself.
            if owner == tab {
                return None;
            }
            match finished(running).await {
                Some(answer) => return Some(Entry::Shared(answer)),
                None => continue,
            }
        }
        let mut lead = Lead {
            checks,
            account,
            folder,
            answer: Some(sender),
            _slot: None,
            begun: false,
        };
        tokio::select! {
            biased;
            // The account could not be read for a tab ahead in the line, so waiting longer helps nobody.
            _ = failures.changed() => {
                lead.settle(Some(failed()));
                return Some(Entry::Shared(failed()));
            }
            slot = slots.acquire_owned() => lead._slot = slot.ok(),
        }
        return Some(Entry::Lead(lead));
    }
}

async fn finished(mut running: watch::Receiver<Answer>) -> Answer {
    let answer = running.wait_for(Option::is_some).await;
    answer.ok().and_then(|answer| answer.clone())
}

/// The account with its credentials and billing answer, and the folder whose settings may differ.
async fn key(svc: &ServiceContext, session: &Arc<Session>) -> Option<(String, String)> {
    let checks_account = svc
        .agent_registry
        .provider_arc(&session.provider)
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
