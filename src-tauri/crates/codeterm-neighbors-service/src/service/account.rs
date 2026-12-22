use crate::prelude::*;
use codeterm_service_core::service::ServiceContext;
pub mod deep_links;
pub mod startup;
#[cfg(test)]
pub mod tests;

use async_trait::async_trait;
use codeterm_account::{Account, Browser, Config, Error};
use std::{sync::Arc, time::Duration};

pub use codeterm_service_core::service::neighbor_account::AccountCell;

pub mod callable_admission;
pub mod credentials;
pub mod login_paste;
pub mod logout;
pub use credentials::AccountCredentialCell;
pub use credentials::AccountCredentials;
#[cfg(any(test, feature = "test-support"))]
pub use credentials::AccountDataRoot;
pub struct AccountRevocations(std::sync::Weak<tokio::sync::OnceCell<Arc<Account>>>);

#[async_trait]
impl codeterm_account::session_revocation::SessionRevocationObserver for AccountRevocations {
    async fn revoked(&self, session: &codeterm_account::Session) {
        let Some(owner) = self.0.upgrade() else {
            return;
        };
        if let Some(account) = owner.get() {
            if let Err(error) = account.session_revoked(session).await {
                log::error!("Revoked account credential cleanup failed: {error}");
            }
        }
    }
}

/// The newest sign-in settlement, which keeps writing account state after "settled" is published.
#[derive(Default)]
pub struct LoginSettlement(parking_lot::Mutex<Option<tokio::task::JoinHandle<()>>>);

impl LoginSettlement {
    #[cfg(test)]
    pub async fn join(&self) {
        let settlement = self.0.lock().take();
        if let Some(settlement) = settlement {
            settlement.await.expect("sign-in settlement task");
        }
    }

    pub(crate) fn abort(&self) {
        if let Some(settlement) = self.0.lock().take() {
            settlement.abort();
        }
    }
}

pub struct AnalyticsIdentity(codeterm_analytics::Worker);
pub struct AccountIdentity(std::sync::Weak<super::ServiceContext>, String);

#[async_trait]
impl codeterm_account::IdentityObserver for AccountIdentity {
    async fn session_refreshed(&self, session: &codeterm_account::Session) {
        if let Some(service) = self.0.upgrade() {
            service.account_mesh_credentials_refreshed(session);
        }
    }

    async fn changed(&self, identity: Option<&codeterm_account::Identity>) {
        if let Some(service) = self.0.upgrade() {
            service.mark_cloud_backend_sync_needed();
            *service
                .ext::<crate::mem_ops::author::OwnerMemoryAuthor>()
                .0
                .write() = identity.map(|i| i.uid.clone());
            if let Some(cached) = service.try_ext::<startup::StartupAccount>() {
                if identity.is_none_or(|identity| identity.uid != cached.identity.uid) {
                    cached.invalidate();
                }
            }
            if let Ok(root) = service.account_data_root() {
                let backend = self.1.clone();
                let persistent = match service.account_credentials().await {
                    Ok(credentials) => {
                        !codeterm_account::CredentialStore::session_only(
                            credentials.as_ref(),
                            &backend,
                        )
                        .await
                    }
                    Err(_) => false,
                };
                let identity = identity.filter(|_| persistent).cloned();
                if !persistent {
                    if let Some(cached) = service.try_ext::<startup::StartupAccount>() {
                        cached.invalidate();
                    }
                }
                let writer = service
                    .extensions
                    .get_or_init(startup::IdentityWriter::default);
                if writer.remember(root, backend, identity).await.is_err() {
                    log::debug!("Local account identity snapshot unavailable");
                }
            }
            service.retire_callable_waiters();
            service.neighbor_identity_changed();
            if identity.is_some() {
                service.restore_neighbor_updates_once();
            } else {
                service.settle_neighbor_restore_startup(
                    None,
                    Some(codeterm_neighbors::Error::SessionRevoked.to_string()),
                );
            }
            service.ui.emit("account-changed", serde_json::Value::Null);
        }
    }
}

#[async_trait]
impl codeterm_account::IdentityObserver for AnalyticsIdentity {
    async fn changed(&self, identity: Option<&codeterm_account::Identity>) {
        if self
            .0
            .set_user_id(identity.map(|value| value.uid.clone()))
            .await
            .is_err()
        {
            log::debug!("[analytics] identity unavailable");
            return;
        }
        if let Some(auth_provider) = identity
            .and_then(|value| codeterm_analytics::AuthProvider::from_catalog(&value.provider))
        {
            let _ = self
                .0
                .record(codeterm_analytics::Event::SignedIn { auth_provider })
                .await;
        }
    }
}
pub struct SystemBrowser;
#[async_trait]
impl Browser for SystemBrowser {
    async fn open(&self, url: &url::Url) -> codeterm_account::Result<()> {
        let url = url.to_string();
        tokio::task::spawn_blocking(move || codeterm_util::open_url::open_url(url))
            .await
            .map_err(|_| Error::Browser)?
            .map_err(|_| Error::Browser)
    }
}
pub trait NeighborsExt {
    fn session_revocations(
        &self,
    ) -> Arc<dyn codeterm_account::session_revocation::SessionRevocationObserver>;
    fn account(&self) -> impl std::future::Future<Output = Result<Arc<Account>, String>> + Send;
    fn account_logout(
        &self,
    ) -> impl std::future::Future<Output = Result<codeterm_account::Status, String>> + Send;
    fn account_logout_owned(
        &self,
    ) -> impl std::future::Future<Output = Result<codeterm_account::Status, String>> + Send;
    fn account_sign_out_owned(
        &self,
    ) -> impl std::future::Future<
        Output = Result<(codeterm_account::Status, logout::StopResult), String>,
    > + Send;
    fn account_login(
        &self,
        hint: codeterm_account::LoginHint,
    ) -> impl std::future::Future<Output = Result<String, String>> + Send;
    fn finish_account_login_with_browser(
        &self,
        hint: codeterm_account::LoginHint,
        browser: Arc<dyn Browser>,
    ) -> impl std::future::Future<Output = Result<codeterm_account::Status, String>> + Send;
}

impl NeighborsExt for ServiceContext {
    fn session_revocations(
        &self,
    ) -> Arc<dyn codeterm_account::session_revocation::SessionRevocationObserver> {
        Arc::new(AccountRevocations(Arc::downgrade(
            &self.ext::<AccountCell>().0,
        )))
    }

    async fn account(&self) -> Result<Arc<Account>, String> {
        let account = self
            .ext::<crate::service::account::AccountCell>()
            .0
            .get_or_try_init(|| async {
                let value = {
                    let config = self.ext::<crate::config::ConfigState>();
                    let value = config.lock().account.clone();
                    value
                };
                let config: Config = serde_json::from_value(value)
                    .map_err(|_| "Invalid account config".to_owned())?;
                if config.login_timeout_secs == 0 || config.login_timeout_secs > 600 {
                    return Err("Invalid account deadline".into());
                }
                let provider =
                    codeterm_account::adapters::configured(&config, self.installation_id().await?)
                        .map_err(|e| e.to_string())?;
                let mut observers: Vec<Arc<dyn codeterm_account::IdentityObserver>> =
                    vec![Arc::new(AccountIdentity(
                        self.weak_self(),
                        provider.id().to_owned(),
                    ))];
                if let Ok(worker) = self.analytics_worker().await {
                    observers.push(Arc::new(AnalyticsIdentity(worker.clone())));
                }
                // Mesh is optional: its unavailability never prevents the account from starting.
                if self.try_ext::<super::cloud_installation::CloudInstallation>().is_none() {
                    if let Ok(mesh) = self.account_mesh().await {
                        observers.insert(0, mesh.mesh.clone());
                    }
                }
                let credential_provider = provider.id().to_owned();
                let credentials = self.account_credentials().await?;
                let account = Arc::new(
                    Account::new(
                        provider,
                        credentials.clone(),
                        Duration::from_secs(config.login_timeout_secs),
                    )
                    .with_browser_return_to_app(
                        !crate::paths::is_dev_instance()
                            && std::env::var("CODETERM_DEV").ok().as_deref() != Some("1")
                            && std::env::var("CODETERM_INSTANCE")
                                .ok()
                                .is_none_or(|value| value.trim().is_empty())
                            && std::env::var("CODETERM_API_PORT")
                                .ok()
                                .is_none_or(|value| value == "7685"),
                    )
                    .with_identity_observer(Arc::new(
                        codeterm_account::account_mesh::IdentityObservers(observers),
                    ))
                    .with_session_admission(Arc::new(logout::SignInAdmission(self.weak_self()))),
                );
                let restored = account.refresh().await;
                if restored == Err(Error::TargetMismatch) {
                    // The saved credential and identity record stay; only the signed-in projection ends.
                    if let Some(cached) = self.try_ext::<startup::StartupAccount>() {
                        cached.invalidate();
                    }
                    log::warn!("Account target mismatch: saved sign-in does not belong to this build's account target; sign in again");
                }
                if restored == Err(Error::Credentials) {
                    if let Some(cached) = self.try_ext::<startup::StartupAccount>() {
                        cached.invalidate();
                    }
                    if let Ok(root) = self.account_data_root() {
                        let backend = credential_provider.clone();
                        let writer = self
                            .extensions
                            .get_or_init(startup::IdentityWriter::default);
                        let _ = writer.remember(root, backend, None).await;
                    }
                }
                #[cfg(not(any(test, feature = "test-support")))]
                credentials.start_migration(
                    self.secrets.clone(),
                    credential_provider,
                    account.clone(),
                );
                Ok::<_, String>(account)
            })
            .await?;
        if self
            .try_ext::<super::cloud_installation::CloudInstallation>()
            .is_none()
        {
            self.account_mesh_restored();
        }
        self.restore_neighbor_updates_once();
        #[cfg(not(any(test, feature = "test-support")))]
        self.restore_neighbors_once();
        Ok(account.clone())
    }
    async fn account_logout(&self) -> Result<codeterm_account::Status, String> {
        let service = self.clone();
        tokio::spawn(async move { service.account_logout_owned().await })
            .await
            .map_err(|_| Error::Cancelled.to_string())?
    }

    async fn account_logout_owned(&self) -> Result<codeterm_account::Status, String> {
        self.account_sign_out_owned()
            .await
            .map(|(status, _)| status)
    }

    async fn account_sign_out_owned(
        &self,
    ) -> Result<(codeterm_account::Status, logout::StopResult), String> {
        let account = self.account().await?;
        let cell = self
            .extensions
            .get_or_init::<logout::LogoutCell>(Default::default);
        let _guard = cell.0.lock().await;
        let session = account.session().await;
        let mesh = self.account_mesh().await.ok();
        self.neighbor_identity_changed();
        let block = async {
            match mesh.as_ref() {
                Some(mesh) => mesh.mesh.sign_out_local().await,
                None => self.sign_out_without_account_mesh().await,
            }
        };
        if let Err(error) = block.await {
            log::warn!("Account sign-out cleanup failed: stage=mesh_block error={error}");
        }
        if let Some(session) = session.as_ref().filter(|s| s.identity.provider != "local") {
            if let Err(error) = self.queue_server_stop(session).await {
                log::warn!(
                    "Account sign-out cleanup failed: stage=server_stop_queue error_kind={error:?}"
                );
            }
        }
        let status = account.logout().await;
        if let Some(session) = session.as_ref() {
            if let Err(error) = self.queue_neighbor_logout(session).await {
                log::warn!("Account sign-out cleanup failed: stage=neighbor_queue error={error}");
            }
        }
        if let Err(error) = self.clear_account_plan().await {
            log::warn!("Account sign-out cleanup failed: stage=plan_grant error={error}");
        }
        self.ui.emit("account-changed", serde_json::Value::Null);
        let result = self
            .revoke_signed_out_session(
                mesh,
                session.as_ref().filter(|s| s.identity.provider != "local"),
            )
            .await;
        let mut status = status.map_err(|e| e.to_string())?;
        status.server_stop_unconfirmed = result.is_err();
        Ok((status, result))
    }
    async fn account_login(&self, hint: codeterm_account::LoginHint) -> Result<String, String> {
        let account = self.account().await?;
        let progress = self.clone();
        let (id, task) = account
            .start_login(Arc::new(SystemBrowser), hint, move |id, stage| {
                progress.ui.emit(
                    "account-sign-in",
                    serde_json::json!({"attempt_id": id, "stage": stage}),
                );
            })
            .await
            .map_err(|error| error.to_string())?;
        let service = self.clone();
        let attempt = id.clone();
        let settlement = tokio::spawn(async move {
            let (result, failure) = task.await.unwrap_or((
                Err(Error::Cancelled),
                Some(codeterm_account::SignInFailure {
                    stage: codeterm_account::SignInStage::Publication,
                    error: Error::Cancelled,
                }),
            ));
            service.ui.emit(
                "account-sign-in",
                serde_json::json!({
                    "attempt_id": attempt, "settled": true,
                    "failure": failure,
                }),
            );
            if result.is_ok() {
                let (status, owner) = account.status_with_login().await;
                if status.identity.is_some() && owner.as_deref() == Some(attempt.as_str()) {
                    account_login_succeeded(&service).await;
                }
            }
        });
        if let Some(previous) = self
            .extensions
            .get_or_init(LoginSettlement::default)
            .0
            .lock()
            .replace(settlement)
        {
            previous.abort();
        }
        Ok(id)
    }
    async fn finish_account_login_with_browser(
        &self,
        hint: codeterm_account::LoginHint,
        browser: Arc<dyn Browser>,
    ) -> Result<codeterm_account::Status, String> {
        let status = self
            .account()
            .await?
            .login_with_hint(browser, hint)
            .await
            .map_err(|e| e.to_string());
        self.ui.emit("account-changed", serde_json::Value::Null);
        let status = status?;
        account_login_succeeded(self).await;
        Ok(status)
    }
}

async fn account_login_succeeded(service: &ServiceContext) {
    if let Ok(mesh) = service.account_mesh().await {
        mesh.mesh.enrollment_signed_in();
    }
    service.spawn_account_mesh_refresh(codeterm_account::account_mesh::EnrollTrigger::Automatic);
    let _ = service
        .refresh_billing(codeterm_billing::RefreshEvent::SignIn)
        .await;
}
