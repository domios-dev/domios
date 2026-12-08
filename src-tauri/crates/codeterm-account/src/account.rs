use crate::sign_in_diagnostic::SignInAttempt;
use crate::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, RngCore};
use std::{
    sync::Arc,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tokio::sync::{oneshot, Mutex, Notify};

mod owners;
use owners::{CredentialOwner, ObserverOwner};

fn unix_time() -> Option<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|duration| duration.as_secs())
}

fn token_expired(expires_at: u64) -> bool {
    match unix_time() {
        Some(now) => expires_at <= now,
        None => true,
    }
}

fn browser_launch_failed(result: Result<()>) -> Result<bool> {
    match result {
        Ok(()) => Ok(false),
        Err(Error::Browser) => Ok(true),
        Err(error) => Err(error),
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, ts_rs::TS)]
#[ts(rename = "AccountStatus")]
pub struct Status {
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub server_stop_unconfirmed: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub session_revoked: bool,
    pub provider: String,
    pub identity: Option<Identity>,
    pub pending: bool,
    pub session_only: bool,
    pub last_sign_in_failure: Option<SignInFailure>,
    /// Signed out because the saved sign-in belongs to another account target; the credential is kept.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub target_mismatch: Option<crate::TargetMismatch>,
    /// The remote purchase switch; false unless the last fetch said exactly "true".
    pub purchases_enabled: bool,
}
#[derive(Default)]
struct State {
    session_revoked: bool,
    session_only: bool,
    session: Option<Session>,
    pending: Option<(LoginFlow, oneshot::Sender<Redemption>)>,
    generation: u64,
    publication_revision: u64,
    refresh_blocked: bool,
    refresh_revision: u64,
    last_refresh: Option<(u64, Result<()>)>,
    busy: bool,
    login_cancel: Option<oneshot::Sender<()>>,
    login_id: Option<String>,
    login_committing: bool,
    pending_url: Option<url::Url>,
    browser_failed: bool,
    last_sign_in_failure: Option<SignInFailure>,
    target_mismatch: Option<crate::TargetMismatch>,
}
pub type LoginCompletion = (Result<Status>, Option<SignInFailure>);

pub struct Account {
    provider: Arc<dyn IdentityProvider>,
    store: Arc<dyn CredentialStore>,
    state: Arc<Mutex<State>>,
    credentials: CredentialOwner,
    notifications: ObserverOwner,
    operation: Mutex<()>,
    refresh_cancel: Notify,
    deadline: Duration,
    observer: Option<Arc<dyn IdentityObserver>>,
    admission: Option<Arc<dyn SessionAdmission>>,
    browser_return_to_app: bool,
}
impl Account {
    pub fn new(
        provider: Arc<dyn IdentityProvider>,
        store: Arc<dyn CredentialStore>,
        deadline: Duration,
    ) -> Self {
        Self {
            provider,
            store,
            deadline,
            observer: None,
            admission: None,
            browser_return_to_app: false,
            state: Arc::new(Mutex::new(State::default())),
            credentials: CredentialOwner::new(),
            notifications: ObserverOwner::new(),
            operation: Mutex::new(()),
            refresh_cancel: Notify::new(),
        }
    }
    pub fn with_identity_observer(mut self, observer: Arc<dyn IdentityObserver>) -> Self {
        self.observer = Some(observer);
        self
    }
    pub fn with_session_admission(mut self, admission: Arc<dyn SessionAdmission>) -> Self {
        self.admission = Some(admission);
        self
    }
    pub fn with_browser_return_to_app(mut self, enabled: bool) -> Self {
        self.browser_return_to_app = enabled;
        self
    }
    pub async fn status(&self) -> Status {
        self.status_with_login().await.0
    }
    pub async fn status_with_login(&self) -> (Status, Option<String>) {
        let state = self.state.lock().await;
        (
            Status {
                server_stop_unconfirmed: false,
                session_revoked: state.session_revoked,
                provider: self.provider.id().into(),
                identity: state
                    .session
                    .as_ref()
                    .filter(|_| !state.refresh_blocked)
                    .map(|s| s.identity.clone()),
                pending: state.busy,
                session_only: state.session.is_some() && state.session_only,
                last_sign_in_failure: state.last_sign_in_failure,
                target_mismatch: state.target_mismatch.clone(),
                purchases_enabled: crate::remote_config::purchases_enabled(),
            },
            state.login_id.clone(),
        )
    }
    #[cfg(debug_assertions)]
    pub async fn pending_login_url(&self) -> Option<url::Url> {
        let state = self.state.lock().await;
        state.pending.as_ref()?;
        state.pending_url.clone()
    }
    pub async fn complete(&self, callback: Callback) -> Result<()> {
        self.prepare_callback(callback).await?.send()
    }
    pub async fn complete_login(&self, id: &str, callback: Callback) -> Result<()> {
        self.prepare_callback_for(Some(id), callback).await?.send()
    }
    pub(crate) async fn prepare_callback(&self, callback: Callback) -> Result<Completion> {
        self.prepare_callback_for(None, callback).await
    }
    async fn prepare_callback_for(
        &self,
        id: Option<&str>,
        callback: Callback,
    ) -> Result<Completion> {
        let mut state = self.state.lock().await;
        if id.is_some_and(|id| state.login_id.as_deref() != Some(id)) {
            return Err(Error::Consumed);
        }
        let (flow, _) = state.pending.as_mut().ok_or(Error::Consumed)?;
        let request = flow.complete(callback)?;
        let (_, sender) = state.pending.take().ok_or(Error::Consumed)?;
        state.pending_url = None;
        Ok(Completion { sender, request })
    }
    pub async fn login_details(&self, id: &str) -> Option<(Option<url::Url>, bool)> {
        let state = self.state.lock().await;
        if !state.busy || state.login_id.as_deref() != Some(id) {
            return None;
        }
        Some((state.pending_url.clone(), state.browser_failed))
    }
    pub async fn login(self: &Arc<Self>, browser: Arc<dyn Browser>) -> Result<Status> {
        self.login_with_hint(browser, LoginHint::default()).await
    }
    pub async fn login_with_hint(
        self: &Arc<Self>,
        browser: Arc<dyn Browser>,
        hint: LoginHint,
    ) -> Result<Status> {
        let (_, task) = self.start_login(browser, hint, |_, _| {}).await?;
        task.await.map_err(|_| Error::Cancelled)?.0
    }

    pub async fn start_login(
        self: &Arc<Self>,
        browser: Arc<dyn Browser>,
        hint: LoginHint,
        progress: impl Fn(&str, SignInStage) + Send + Sync + 'static,
    ) -> Result<(String, tokio::task::JoinHandle<LoginCompletion>)> {
        let mut random = [0; 16];
        OsRng.fill_bytes(&mut random);
        let id = URL_SAFE_NO_PAD.encode(random);
        let (cancel, cancelled) = oneshot::channel();
        let generation = {
            let mut state = self.state.lock().await;
            let _operation = self.operation.try_lock().map_err(|_| Error::Pending)?;
            if state.busy {
                return Err(Error::Pending);
            }
            state.generation += 1;
            state.busy = true;
            state.login_id = Some(id.clone());
            state.login_committing = false;
            state.login_cancel = Some(cancel);
            state.last_sign_in_failure = None;
            state.browser_failed = false;
            state.generation
        };
        let account = self.clone();
        let attempt = id.clone();
        let task = tokio::spawn(async move {
            account
                .run_login(
                    browser.as_ref(),
                    hint,
                    generation,
                    cancelled,
                    move |stage| {
                        progress(&attempt, stage);
                    },
                )
                .await
        });
        Ok((id, task))
    }

    pub async fn cancel_login(&self, id: &str) -> bool {
        let mut state = self.state.lock().await;
        if state.login_id.as_deref() != Some(id) || state.login_committing {
            return false;
        }
        state.pending = None;
        state.pending_url = None;
        state
            .login_cancel
            .take()
            .is_some_and(|cancel| cancel.send(()).is_ok())
    }

    async fn run_login(
        self: &Arc<Self>,
        browser: &dyn Browser,
        hint: LoginHint,
        generation: u64,
        mut cancelled: oneshot::Receiver<()>,
        progress: impl Fn(SignInStage) + Send + Sync + 'static,
    ) -> LoginCompletion {
        let mut attempt = SignInAttempt::with_progress(progress);
        log::info!(target: "codeterm_account::sign_in", "sign_in attempt outcome=started stage={} error_kind=none", SignInStage::Preparation.name());
        log::debug!(target: "codeterm_account::sign_in", "sign_in detail stage={} provider_hint_present={} mode_hint_present={}", SignInStage::Preparation.name(), hint.provider.is_some(), hint.mode.is_some());
        let result = tokio::select! {
            biased;
            _ = &mut cancelled => Err(Error::Cancelled),
            result = tokio::time::timeout(self.deadline, async {
                let loopback = attempt.run(SignInStage::Preparation, async {
                    if self.provider.needs_browser_callback() { Loopback::bind().await.map(Some) } else { Ok(None) }
                }).await?;
                let redirect = match &loopback { Some(listener) => listener.redirect()?, None => "domios://auth/callback".into() };
                let flow = LoginFlow::new(redirect).with_hint(hint);
                let start = attempt.run(SignInStage::Preparation, self.provider.start_login(&flow)).await?;
                let tokens = match start {
                    LoginStart::Immediate(tokens) => tokens,
                    LoginStart::Browser(url) => {
                        let loopback = loopback.ok_or(Error::Configuration)?;
                        let (sender, receiver) = oneshot::channel();
                        {
                            let mut state = self.state.lock().await;
                            if generation != state.generation || state.login_cancel.is_none() { return Err(Error::Cancelled); }
                            state.pending = Some((flow, sender));
                            state.pending_url = Some(url.clone());
                        }
                        if browser_launch_failed(attempt.run(SignInStage::Browser, browser.open(&url)).await)? {
                            let mut state = self.state.lock().await;
                            if generation != state.generation || state.login_cancel.is_none() { return Err(Error::Cancelled); }
                            state.browser_failed = true;
                            drop(state);
                            attempt.enter(SignInStage::Browser);
                        }
                        let request = {
                            let serve = loopback.serve(self.clone(), self.browser_return_to_app);
                            tokio::pin!(serve);
                            tokio::pin!(receiver);
                            attempt.run(SignInStage::Callback, async { tokio::select! {
                                result = &mut receiver => result.map_err(|_| Error::Cancelled),
                                result = &mut serve => { result?; receiver.await.map_err(|_| Error::Cancelled) }
                            } }).await?
                        };
                        attempt.run(SignInStage::Redemption, self.provider.redeem(request)).await?
                    }
                };
                {
                    let mut state = self.state.lock().await;
                    if generation != state.generation || state.login_cancel.is_none() {
                        return Err(Error::Cancelled);
                    }
                    state.login_committing = true;
                }
                self.commit(tokens, generation, &mut attempt).await
            }) => result.unwrap_or(Err(Error::Timeout)),
        };
        let failure = attempt.failure(result.as_ref().err().copied());
        let status = match self.finish_login(result, &attempt).await {
            Ok(()) => Ok(self.status().await),
            Err(error) => Err(error),
        };
        (status, failure)
    }
    async fn finish_login(&self, result: Result<()>, attempt: &SignInAttempt) -> Result<()> {
        let mut state = self.state.lock().await;
        state.pending = None;
        state.login_cancel = None;
        state.pending_url = None;
        state.busy = false;
        state.login_committing = false;
        if result.is_err() {
            let generation = state.generation;
            if let Some(session) = state.session.as_mut() {
                session.login_generation = generation;
            }
        }
        state.last_sign_in_failure = if state.refresh_blocked && result == Err(Error::Cancelled) {
            None
        } else {
            attempt.failure(result.as_ref().err().copied())
        };
        if let Some(failure) = state.last_sign_in_failure {
            log::info!(target: "codeterm_account::sign_in", "sign_in attempt outcome=failure stage={} error_kind={}", failure.stage.name(), crate::sign_in_diagnostic::error_kind(failure.error));
        } else {
            log::info!(target: "codeterm_account::sign_in", "sign_in attempt outcome=success stage={} error_kind=none", SignInStage::Publication.name());
        }
        result
    }
    async fn commit(
        &self,
        tokens: Tokens,
        generation: u64,
        attempt: &mut SignInAttempt,
    ) -> Result<()> {
        self.commit_tokens(tokens, generation, attempt, true).await
    }
    async fn commit_tokens(
        &self,
        mut tokens: Tokens,
        generation: u64,
        attempt: &mut SignInAttempt,
        announce_sign_in: bool,
    ) -> Result<()> {
        if let Some(admission) = &self.admission {
            attempt
                .run(SignInStage::Publication, admission.admit(&tokens.session))
                .await?;
        }
        if self.state.lock().await.generation != generation {
            attempt.enter(SignInStage::Publication);
            return Err(Error::Cancelled);
        }
        attempt
            .run(
                SignInStage::CredentialSave,
                self.credentials
                    .save(self, generation, tokens.refresh_token),
            )
            .await?;
        attempt.enter(SignInStage::Publication);
        let (revision, identity, announce_identity, refreshed) = {
            let mut state = self.state.lock().await;
            if state.generation != generation {
                return Err(Error::Cancelled);
            }
            tokens.session.login_generation = generation;
            let announce_identity = announce_sign_in
                || state.session.as_ref().map(|session| &session.identity)
                    != Some(&tokens.session.identity);
            state.session = Some(tokens.session);
            state.refresh_blocked = false;
            state.session_revoked = false;
            state.last_sign_in_failure = None;
            state.target_mismatch = None;
            state.publication_revision += 1;
            (
                state.publication_revision,
                state
                    .session
                    .as_ref()
                    .map(|session| session.identity.clone()),
                announce_identity,
                (!announce_sign_in).then(|| state.session.clone()).flatten(),
            )
        };
        self.notifications
            .notify(self, revision, identity, announce_identity, refreshed)
            .await?;
        Ok(())
    }
    pub async fn refresh(&self) -> Result<Status> {
        let (generation, revision) = {
            let state = self.state.lock().await;
            (state.generation, state.refresh_revision)
        };
        self.refresh_shared(generation, revision, true).await?;
        Ok(self.status().await)
    }
    async fn refresh_shared(&self, generation: u64, revision: u64, force: bool) -> Result<()> {
        if self.state.lock().await.busy {
            return Err(Error::Pending);
        }
        let _operation = self.operation.lock().await;
        {
            let state = self.state.lock().await;
            if state.busy {
                return Err(Error::Pending);
            }
            if state.refresh_blocked {
                return Err(Error::Cancelled);
            }
            if state.refresh_revision != revision {
                if let Some((owner, result)) = state.last_refresh {
                    if owner == generation {
                        return result;
                    }
                }
            }
            if state.generation != generation {
                return Err(Error::Cancelled);
            }
            if !force
                && !state
                    .session
                    .as_ref()
                    .is_some_and(|session| session.expires_at.is_some_and(token_expired))
            {
                return Ok(());
            }
        }
        let result = self.refresh_locked().await;
        let cleared = {
            let mut state = self.state.lock().await;
            state.refresh_revision += 1;
            state.last_refresh = Some((generation, result));
            let mismatch = result == Err(Error::TargetMismatch) && state.generation == generation;
            if mismatch {
                state.target_mismatch = Some(crate::TargetMismatch::refused(
                    crate::account_target::build_target(),
                ));
            }
            if (mismatch && state.session.is_some())
                || (result == Err(Error::Credentials)
                    && state.generation == generation
                    && state.session.as_ref().is_some_and(|session| {
                        force || session.expires_at.is_some_and(token_expired)
                    }))
            {
                state.generation += 1;
                state.session = None;
                state.publication_revision += 1;
                Some(state.publication_revision)
            } else {
                None
            }
        };
        if let Some(generation) = cleared {
            self.notifications
                .notify(self, generation, None, true, None)
                .await?;
        }
        result
    }
    async fn refresh_locked(&self) -> Result<()> {
        let cancelled = self.refresh_cancel.notified();
        tokio::pin!(cancelled);
        cancelled.as_mut().enable();
        let (generation, identity) = {
            let state = self.state.lock().await;
            if state.refresh_blocked {
                return Err(Error::Cancelled);
            }
            (
                state.generation,
                state.session.as_ref().map(|s| s.identity.clone()),
            )
        };
        tokio::time::timeout(self.deadline, async {
            let token = self
                .credentials
                .load(self)
                .await?
                .ok_or(Error::Credentials)?;
            let tokens = tokio::select! {
                biased;
                _ = &mut cancelled => return Err(Error::Cancelled),
                result = self.provider.refresh_with_identity(&token, identity.as_ref()) => result?,
            };
            self.commit_tokens(tokens, generation, &mut SignInAttempt::default(), false)
                .await
        })
        .await
        .map_err(|_| Error::Timeout)??;
        Ok(())
    }
    pub async fn logout(&self) -> Result<Status> {
        let (generation, revision) = {
            let mut state = self.state.lock().await;
            state.generation += 1;
            state.publication_revision += 1;
            state.refresh_blocked = true;
            state.session = None;
            if let Some(cancel) = state.login_cancel.take() {
                let _ = cancel.send(());
            }
            self.refresh_cancel.notify_waiters();
            state.pending = None;
            state.pending_url = None;
            state.session_revoked = false;
            state.last_sign_in_failure = None;
            state.target_mismatch = None;
            (state.generation, state.publication_revision)
        };
        let (deleted, notified) = tokio::join!(
            self.credentials.delete(self, generation),
            self.notifications.notify(self, revision, None, true, None)
        );
        deleted?;
        notified?;
        Ok(self.status().await)
    }
    pub async fn session_revoked(self: &Arc<Self>, expected: &Session) -> Result<bool> {
        let account = self.clone();
        let expected = expected.clone();
        // Mesh blocking can cancel the request that detected this revocation.
        tokio::spawn(async move { account.clear_revoked_session(&expected).await })
            .await
            .map_err(|_| Error::Credentials)?
    }

    async fn clear_revoked_session(&self, expected: &Session) -> Result<bool> {
        let (generation, revision) = {
            let mut state = self.state.lock().await;
            if state.generation != expected.login_generation
                || !state.session.as_ref().is_some_and(|current| {
                    current.login_generation == expected.login_generation
                        && current.identity.uid == expected.identity.uid
                })
            {
                return Ok(false);
            }
            state.generation += 1;
            state.refresh_blocked = true;
            state.session = None;
            state.session_revoked = true;
            state.last_sign_in_failure = None;
            state.target_mismatch = None;
            state.publication_revision += 1;
            (state.generation, state.publication_revision)
        };
        let (deleted, notified) = tokio::join!(
            self.credentials.delete(self, generation),
            self.notifications.notify(self, revision, None, true, None)
        );
        notified?;
        deleted?;
        Ok(true)
    }

    pub async fn session(&self) -> Option<Session> {
        self.state.lock().await.session.clone()
    }
    pub async fn current_session(&self) -> Result<Option<Session>> {
        self.session_with_refresh(false).await
    }
    pub async fn recover_session(&self, rejected: &Session) -> Result<Option<Session>> {
        let (generation, revision) = {
            let state = self.state.lock().await;
            let current = state.session.as_ref().ok_or(Error::Cancelled)?;
            if state.refresh_blocked
                || current.login_generation != rejected.login_generation
                || current.identity.uid != rejected.identity.uid
            {
                return Err(Error::Cancelled);
            }
            if current.id_token.expose() != rejected.id_token.expose() {
                return Ok(Some(current.clone()));
            }
            (state.generation, state.refresh_revision)
        };
        self.refresh_shared(generation, revision, true).await?;
        let state = self.state.lock().await;
        if state.refresh_blocked || state.generation != generation {
            return Err(Error::Cancelled);
        }
        Ok(state.session.clone().filter(|current| {
            current.identity.uid == rejected.identity.uid
                && current.login_generation == rejected.login_generation
        }))
    }

    pub async fn fresh_session(&self) -> Result<Option<Session>> {
        self.session_with_refresh(true).await
    }
    async fn session_with_refresh(&self, force: bool) -> Result<Option<Session>> {
        let (current, refresh_blocked, generation, revision) = {
            let state = self.state.lock().await;
            (
                state.session.clone(),
                state.refresh_blocked,
                state.generation,
                state.refresh_revision,
            )
        };
        let Some(current) = current else {
            return Ok(None);
        };
        if refresh_blocked {
            return Ok(None);
        }
        if !force && !current.expires_at.is_some_and(token_expired) {
            return Ok(Some(current));
        }

        self.refresh_shared(generation, revision, force).await?;
        let state = self.state.lock().await;
        if state.refresh_blocked || state.generation != generation {
            return Ok(None);
        }
        Ok(state
            .session
            .clone()
            .filter(|session| match session.expires_at {
                None => true,
                Some(expires_at) => unix_time().is_some_and(|now| expires_at > now),
            }))
    }
}

pub(crate) struct Completion {
    sender: oneshot::Sender<Redemption>,
    request: Redemption,
}
impl Completion {
    pub(crate) fn send(self) -> Result<()> {
        self.sender.send(self.request).map_err(|_| Error::Cancelled)
    }
}

#[cfg(test)]
#[path = "account/sign_in_tests.rs"]
mod sign_in_tests;

#[cfg(test)]
#[path = "account/listener_tests.rs"]
mod listener_tests;

#[cfg(test)]
#[path = "account/logout_tests.rs"]
mod logout_tests;
