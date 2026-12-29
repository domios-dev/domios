use super::*;
use std::{
    future::Future,
    sync::atomic::{AtomicBool, AtomicU64, Ordering},
    time::Instant,
};
use tokio::sync::{watch, Semaphore};

const LIMIT: usize = 128;
const RETENTION: Duration = Duration::from_secs(15 * 60);
const ENDED: &str = "This sign-in has ended. Start again.";
static NEXT: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, PartialEq, Eq)]
struct Scope {
    provider: String,
    account: String,
}

struct Token {
    id: String,
    scope: Scope,
    serial: u64,
    ended: AtomicBool,
    changed: watch::Sender<bool>,
}
struct Entry {
    scope: Scope,
    token: Arc<Token>,
    gate: Option<Arc<Semaphore>>,
    until: Instant,
}
#[derive(Default)]
struct Starts(Mutex<HashMap<(String, String, String), Entry>>);

tokio::task_local! { static CURRENT: Arc<Token>; }

type LoginFuture<'a> = std::pin::Pin<Box<dyn Future<Output = Result<Value, String>> + Send + 'a>>;

#[inline(never)]
pub(super) fn operate_scoped<'a>(
    svc: &'a ServiceContext,
    tab: &'a str,
    request: LoginRequest,
    expected: Option<(&'a str, Option<&'a str>)>,
) -> LoginFuture<'a> {
    engine::stack_budget::record(tab, "login.construct");
    Box::pin(operate(svc, tab, request, expected))
}

fn scope(svc: &ServiceContext, tab: &str, requested: Option<&str>) -> Result<Scope, String> {
    let mux = svc.mux.read();
    let target = mux.get_tab(tab).ok_or(ENDED)?;
    let provider = target
        .agent_type
        .as_deref()
        .or(requested)
        .ok_or("Sign-in provider is unavailable")?;
    if requested.is_some_and(|id| id != provider) {
        return Err("The sign-in belongs to a different account".into());
    }
    Ok(Scope {
        provider: provider.into(),
        account: target
            .restorable_launch
            .account_id
            .clone()
            .unwrap_or_else(|| "default".into()),
    })
}

fn records(svc: &ServiceContext) -> &Starts {
    svc.ext_or_init(Starts::default)
}
fn key(scope: &Scope, id: &str) -> (String, String, String) {
    (scope.provider.clone(), scope.account.clone(), id.into())
}
fn prune(entries: &mut HashMap<(String, String, String), Entry>) {
    entries.retain(|_, entry| {
        if entry.until > Instant::now() {
            return true;
        }
        stop(entry);
        false
    });
}
fn stop(entry: &Entry) {
    entry.token.ended.store(true, Ordering::Release);
    entry.token.changed.send_replace(true);
    if let Some(gate) = &entry.gate {
        gate.close();
    }
}
fn token(scope: &Scope, id: &str, ended: bool) -> Arc<Token> {
    Arc::new(Token {
        id: id.into(),
        scope: scope.clone(),
        serial: NEXT.fetch_add(1, Ordering::Relaxed),
        ended: AtomicBool::new(ended),
        changed: watch::channel(ended).0,
    })
}
fn valid_id(id: &str) -> Result<(), String> {
    uuid::Uuid::parse_str(id)
        .map(|_| ())
        .map_err(|_| "Invalid sign-in start identity".into())
}
fn begin(svc: &ServiceContext, scope: &Scope, id: &str) -> Result<Arc<Token>, String> {
    valid_id(id)?;
    let mut entries = records(svc).0.lock();
    prune(&mut entries);
    if entries.contains_key(&key(scope, id)) {
        return Err(ENDED.into());
    }
    if entries.len() >= LIMIT {
        return Err("Sign-in could not start. Start again.".into());
    }
    let token = token(scope, id, false);
    entries.insert(
        key(scope, id),
        Entry {
            scope: scope.clone(),
            token: token.clone(),
            gate: None,
            until: Instant::now() + RETENTION,
        },
    );
    Ok(token)
}
fn end(svc: &ServiceContext, scope: &Scope, id: &str) -> Result<bool, String> {
    valid_id(id)?;
    let mut entries = records(svc).0.lock();
    prune(&mut entries);
    if let Some(entry) = entries.get(&key(scope, id)) {
        if entry.scope != *scope {
            return Err("The sign-in belongs to a different account".into());
        }
        stop(entry);
        return Ok(true);
    }
    if entries
        .values()
        .any(|entry| entry.token.id == id && entry.scope != *scope)
    {
        return Err("The sign-in belongs to a different account".into());
    }
    if entries.len() >= LIMIT {
        return Err("Sign-in could not end. Start again.".into());
    }
    entries.insert(
        key(scope, id),
        Entry {
            scope: scope.clone(),
            token: token(scope, id, true),
            gate: None,
            until: Instant::now() + RETENTION,
        },
    );
    Ok(false)
}

pub(super) fn current_id() -> Option<String> {
    CURRENT.try_with(|token| token.id.clone()).ok()
}

pub(super) fn bind_new_start(
    request: &mut LoginRequest,
    expected: &LoginBinding,
    pending: bool,
) -> Result<(), String> {
    if pending
        || !matches!(
            request.action.as_deref(),
            None | Some("start" | "replace" | "recover_send_login" | "api_key" | "terminal")
        )
    {
        return Ok(());
    }
    if let Some(binding) = request.binding.as_ref() {
        let mut viewer = expected.clone();
        viewer.epoch = binding.epoch;
        validate_binding_fields(&viewer, binding, false)?;
        request.binding = Some(expected.clone());
    }
    request.login_id = None;
    Ok(())
}
pub(super) fn validate() -> Result<(), String> {
    if CURRENT
        .try_with(|token| token.ended.load(Ordering::Acquire))
        .unwrap_or(false)
    {
        Err(ENDED.into())
    } else {
        Ok(())
    }
}
pub(super) fn active(
    svc: &ServiceContext,
    provider: &str,
    account: &str,
    id: Option<&str>,
) -> bool {
    id.is_none_or(|id| {
        records(svc)
            .0
            .lock()
            .get(&(provider.into(), account.into(), id.into()))
            .is_some_and(|entry| !entry.token.ended.load(Ordering::Acquire))
    })
}
pub(super) fn bind_gate(svc: &ServiceContext, gate: &Arc<Semaphore>) -> Result<(), String> {
    let Ok(token) = CURRENT.try_with(Arc::clone) else {
        return Ok(());
    };
    let mut entries = records(svc).0.lock();
    let entry = entries
        .get_mut(&key(&token.scope, &token.id))
        .ok_or(ENDED)?;
    if token.ended.load(Ordering::Acquire) || !Arc::ptr_eq(&token, &entry.token) {
        return Err(ENDED.into());
    }
    entry.gate = Some(gate.clone());
    for entry in entries.values_mut() {
        if !Arc::ptr_eq(&token, &entry.token)
            && entry
                .gate
                .as_ref()
                .is_some_and(|owned| Arc::ptr_eq(owned, gate))
        {
            entry.gate = None;
        }
    }
    Ok(())
}

fn end_older(svc: &ServiceContext, token: &Arc<Token>) -> Result<Vec<String>, String> {
    let entries = records(svc).0.lock();
    if token.ended.load(Ordering::Acquire) {
        return Err(ENDED.into());
    }
    Ok(entries
        .values()
        .filter(|entry| {
            entry.scope == token.scope
                && entry.token.serial < token.serial
                && !entry.token.ended.load(Ordering::Acquire)
        })
        .map(|entry| {
            stop(entry);
            entry.token.id.clone()
        })
        .collect())
}

async fn cancel_owned(
    svc: &ServiceContext,
    tab: &str,
    id: &str,
    login: Option<&str>,
) -> Result<(), String> {
    if cli::shared::cancel_start(svc, tab, id, login).await? {
        return Ok(());
    }
    account_pending::cancel_start(svc, tab, id, login).await
}
fn validate_login(
    svc: &ServiceContext,
    tab: &str,
    id: &str,
    login: Option<&str>,
) -> Result<(), String> {
    if let Some(expected) = cli::shared::start_login_id(svc, tab, id)
        .or_else(|| account_pending::start_login_id(svc, tab, id))
    {
        if login.is_some_and(|actual| actual != expected) {
            return Err(ENDED.into());
        }
    }
    Ok(())
}

async fn run<T>(
    token: Arc<Token>,
    operation: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    let mut ended = token.changed.subscribe();
    CURRENT
        .scope(token, async move {
            if *ended.borrow() {
                return Err(ENDED.into());
            }
            tokio::select! {
                biased;
                _ = ended.changed() => Err(ENDED.into()),
                result = operation => { validate()?; result }
            }
        })
        .await
}

pub(super) async fn operate(
    svc: &ServiceContext,
    tab: &str,
    mut request: LoginRequest,
    expected: Option<(&str, Option<&str>)>,
) -> Result<Value, String> {
    if let Some((account, profile)) = expected {
        if cli::tab_scope(svc, tab)? != (account.into(), profile.map(str::to_owned)) {
            return Err(
                "Target tab account or profile does not match owner-authorized scope".into(),
            );
        }
    }
    if request.action.as_deref() == Some("cancel") {
        if let Some(id) = request.start_id.as_deref() {
            let scope = scope(svc, tab, request.provider_id.as_deref())?;
            validate_login(svc, tab, id, request.login_id.as_deref())?;
            if !end(svc, &scope, id)? {
                return Err(json!({"outcome":"refused","endedStartId":id,"error":{"code":"login_start_unknown","message":"This sign-in has not started. Start again."}}).to_string());
            }
            super::failure::cancel(svc, &scope.provider, &scope.account, Some(id));
            Box::pin(cancel_owned(svc, tab, id, request.login_id.as_deref())).await?;
            let mut reply = super::show(svc, tab).unwrap_or_else(|_| json!({"login":null}));
            if reply["state"].is_object() {
                super::publication::publish(svc, tab, &reply["state"]);
            }
            reply["endedStartId"] = json!(id);
            return Ok(reply);
        }
    }
    let starting = matches!(
        request.action.as_deref(),
        None | Some("start" | "replace" | "recover_send_login" | "api_key" | "terminal")
    );
    if !starting {
        return Box::pin(super::operate_scoped_inner(svc, tab, request, expected)).await;
    }
    let scope = scope(svc, tab, request.provider_id.as_deref())?;
    let id = request
        .start_id
        .get_or_insert_with(|| uuid::Uuid::new_v4().to_string())
        .clone();
    let replacing = request.action.as_deref() == Some("replace");
    if (replacing || request.replaces_start_id.is_some())
        && (!replacing || !request.owner_confirmed)
    {
        return Err("Confirm Start again to replace the sign-in.".into());
    }
    let previous = request.replaces_start_id.clone();
    if let Some(previous) = &previous {
        validate_login(svc, tab, previous, request.login_id.as_deref())?;
        valid_id(previous)?;
        if previous == &id {
            return Err(ENDED.into());
        }
    }
    let token = begin(svc, &scope, &id)?;
    super::failure::begin(svc, tab, &scope.provider, &scope.account, &id)?;
    if let Some(previous) = &previous {
        end(svc, &scope, previous)?;
        Box::pin(cancel_owned(
            svc,
            tab,
            previous,
            request.login_id.as_deref(),
        ))
        .await?;
    }
    if replacing {
        for previous in end_older(svc, &token)? {
            Box::pin(cancel_owned(svc, tab, &previous, None)).await?;
        }
    }
    let result = run(token, async {
        #[cfg(any(test, feature = "test-support"))]
        engine::expected_launch_commit(svc, "login_start_registered");
        validate()?;
        Box::pin(super::operate_scoped_inner(svc, tab, request, expected)).await
    })
    .await;
    if let Err(reason) = &result {
        super::failure::refused(svc, tab, &id, reason);
    }
    if result
        .as_ref()
        .is_ok_and(|value| value["state"]["auth"] == "signedIn")
    {
        super::failure::success(svc, &scope.provider, &scope.account, Some(&id));
    }
    result
}

#[cfg(test)]
mod tests;
