//! One account check per account at a time: tabs that start together wait for it and share its answer,
//! because many parallel checks on a slow computer time out without any account problem.

use super::{credential_stamp, recovery, RuntimeFailure, Session};
use crate::service::{provider_accounts, ServiceContext};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    sync::{watch, OwnedSemaphorePermit, Semaphore, SemaphorePermit},
    time::Instant,
};

/// A check that takes longer than this is reported as "could not check", which retries by itself.
const LONGEST_WAIT: Duration = Duration::from_secs(45);
/// Checks of one account that may run side by side for different folders.
const PARALLEL_CHECKS: usize = 3;

/// `None` until the check ends.
type Answer = Option<Value>;

struct Account {
    slots: Arc<Semaphore>,
    failures: watch::Sender<u64>,
    /// The answer to come, by folder.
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
    _slot: OwnedSemaphorePermit,
    /// Whether this tab began to check. Before that, going away says nothing about the account.
    begun: bool,
}

fn failed() -> Value {
    json!({ "failed": true })
}

impl Lead {
    /// Shares what the agent of this tab just reported. An agent that lends nothing is no failure.
    pub(super) fn finish(self, session: &Session) {
        let (shared, read) = {
            let mut login = session.login.lock();
            let known = |check: &Value| check["cliAuth"] != "unknown";
            let read = login.auth_authority.as_ref().is_some_and(known);
            (login.shared_check.take().filter(known), read)
        };
        self.end(shared.or_else(|| (!read).then(failed)));
    }

    fn end(mut self, answer: Answer) {
        self.settle(answer);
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

/// The answer to take over, or the check this agent makes from now on.
pub(super) fn begin(session: &Session, entry: Option<Entry>) -> (Option<Value>, Option<Lead>) {
    session.login.lock().shared_check = None;
    match entry {
        Some(Entry::Shared(answer)) => (Some(answer), None),
        Some(Entry::Lead(lead)) => (None, Some(lead.begin())),
        None => (None, None),
    }
}

/// Whether an agent of this tab is about to start, which is when it reads its account.
fn starts(svc: &ServiceContext, session: &Arc<Session>) -> bool {
    !running(session) || super::super::login::billing_choice_changed(svc, session)
}

pub(super) fn running(session: &Session) -> bool {
    session.process.lock().as_ref().is_some_and(|process| {
        process.ended.borrow().is_none() && process.client.ended().borrow().is_none()
    })
}

/// Acquires this tab's own start gate without joining the shared account check.
pub(super) async fn gate(session: &Arc<Session>) -> Result<SemaphorePermit<'_>, RuntimeFailure> {
    session
        .recovery
        .within_opening(session.gate.acquire())
        .await?
        .map_err(|_| RuntimeFailure::Superseded)
}

async fn gate_until_stopped<'a>(
    session: &'a Arc<Session>,
    stopped: &mut watch::Receiver<bool>,
) -> Result<Option<SemaphorePermit<'a>>, RuntimeFailure> {
    tokio::select! {
        biased;
        _ = stopped.changed() => Ok(None),
        permit = gate(session) => permit.map(Some),
    }
}

/// The tab's turn to start, with the check its agent starts from. Waiting for another tab holds
/// nothing of this one, and only a tab whose turn it is makes the others wait. `stopped` also
/// knows a Stop from before this wait.
pub(super) async fn admit<'a>(
    svc: &ServiceContext,
    session: &'a Arc<Session>,
    mut stopped: watch::Receiver<bool>,
    start_gen: u64,
) -> Result<(SemaphorePermit<'a>, Option<Entry>), RuntimeFailure> {
    let deadline = Instant::now() + LONGEST_WAIT;
    let mut check = if starts(svc, session) {
        Check::of(svc, session).await
    } else {
        None
    };
    loop {
        let answer = match &check {
            Some(check) => match check.wait(deadline, &mut stopped).await {
                Some(answer) => answer,
                // With an agent running, Stop meant its turn, or the start that holds this tab's turn.
                None if *stopped.borrow() && !running(session) => {
                    return Err(recovery::stopped_while_waiting(svc, session, start_gen).await);
                }
                None => return Err(RuntimeFailure::Superseded),
            },
            None => None,
        };
        let Some(permit) = gate_until_stopped(session, &mut stopped).await? else {
            if *stopped.borrow() && !running(session) {
                return Err(recovery::stopped_while_waiting(svc, session, start_gen).await);
            }
            return Err(RuntimeFailure::Superseded);
        };
        if !starts(svc, session) {
            return Ok((permit, None));
        }
        let Some(now) = Check::of(svc, session).await else {
            return Ok((permit, None));
        };
        // An answer about an account that changed meanwhile says nothing about this one.
        if let Some(answer) = answer.filter(|_| check.as_ref() == Some(&now)) {
            return Ok((permit, Some(Entry::Shared(answer))));
        }
        if let Some(lead) = now.claim() {
            return Ok((permit, Some(Entry::Lead(lead))));
        }
        check = Some(now);
    }
}

/// For an agent that already runs, inside its own turn. `None` when it checks for itself.
pub(super) async fn enter(svc: &ServiceContext, session: &Arc<Session>) -> Option<Entry> {
    let mut stopped = session.recovery.observe();
    let deadline = Instant::now() + LONGEST_WAIT;
    let check = Check::of(svc, session).await?;
    loop {
        if let Some(answer) = check.wait(deadline, &mut stopped).await? {
            return Some(Entry::Shared(answer));
        }
        if let Some(lead) = check.claim() {
            return Some(Entry::Lead(lead));
        }
    }
}

/// The account with its credentials and billing answer, and the folder whose settings may differ.
struct Check {
    checks: Checks,
    account: String,
    folder: String,
}

impl PartialEq for Check {
    fn eq(&self, other: &Self) -> bool {
        self.account == other.account && self.folder == other.folder
    }
}

impl Check {
    /// Waits while another tab checks this, or until there is room to check. The outer `None` means
    /// that the tab is being stopped, the inner one that this tab may try to check now.
    async fn wait(&self, deadline: Instant, stopped: &mut watch::Receiver<bool>) -> Option<Answer> {
        tokio::select! {
            biased;
            _ = stopped.changed() => None,
            answer = tokio::time::timeout_at(deadline, self.turn()) => {
                Some(answer.unwrap_or_else(|_| Some(failed())))
            }
        }
    }

    async fn turn(&self) -> Answer {
        let (running, slots, mut failures) = {
            let accounts = self.checks.0.lock();
            let account = accounts.get(&self.account)?;
            (
                account.running.get(&self.folder).cloned(),
                account.slots.clone(),
                account.failures.subscribe(),
            )
        };
        if let Some(mut running) = running {
            let answer = running.wait_for(Option::is_some).await;
            return answer.ok().and_then(|answer| answer.clone());
        }
        tokio::select! {
            biased;
            // The account could not be read for a tab ahead in the line, so waiting longer helps nobody.
            Ok(()) = failures.changed() => Some(failed()),
            _ = slots.acquire() => None,
        }
    }

    /// Takes a place without waiting, for a tab that holds its own turn.
    fn claim(&self) -> Option<Lead> {
        let mut accounts = self.checks.0.lock();
        let account = accounts.entry(self.account.clone()).or_default();
        if account.running.contains_key(&self.folder) {
            return None;
        }
        let slot = account.slots.clone().try_acquire_owned().ok()?;
        let (sender, receiver) = watch::channel(None);
        account.running.insert(self.folder.clone(), receiver);
        Some(Lead {
            checks: self.checks.clone(),
            account: self.account.clone(),
            folder: self.folder.clone(),
            answer: Some(sender),
            _slot: slot,
            begun: false,
        })
    }

    async fn of(svc: &ServiceContext, session: &Arc<Session>) -> Option<Self> {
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
            credential_stamp::capture(&owner, &provider, invocation.as_deref(), None)
        })
        .await
        .ok()
        .flatten();
        Some(Self {
            checks: svc.ext_or_init::<Checks>(Default::default).clone(),
            account: format!(
                "{:?}",
                (&session.provider, &account, &profile, &answer, &stamp)
            ),
            folder,
        })
    }
}

#[cfg(test)]
mod tests;
