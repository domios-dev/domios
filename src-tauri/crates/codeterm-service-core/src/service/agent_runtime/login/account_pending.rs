use super::*;
use tokio::sync::Semaphore;

type Scope = (String, String);
type Retirement = tokio::sync::watch::Receiver<Option<Result<(), String>>>;

pub(in crate::service::agent_runtime) fn begin_declared_login(
    session: &Arc<Session>,
    tab: &str,
    method: &str,
) -> Result<(), String> {
    claim(session, tab)?;
    let mut state = session.login.lock();
    state.selected_method = Some(method.into());
    state.login = Some(RuntimeLoginState {
        status: RuntimeLoginStatus::Pending,
        method: Some(RuntimeLoginMethod::Browser),
        login_id: None,
        url: None,
        user_code: None,
        instructions: None,
        code_input: None,
        expires_at_ms: Some(now_ms() + 15 * 60 * 1000),
        error: None,
    });
    Ok(())
}

pub(in crate::service::agent_runtime) fn end_declared_login(
    session: &Arc<Session>,
    failed: Option<&str>,
) {
    let mut state = session.login.lock();
    if let Some(login) = state.login.as_mut() {
        login.status = if failed.is_some() {
            RuntimeLoginStatus::Failed
        } else {
            RuntimeLoginStatus::Completed
        };
        login.error = failed.map(str::to_owned);
        login.instructions = None;
    }
    drop(state);
    forget(session);
}
#[derive(Default)]
struct Accounts {
    sources: Mutex<HashMap<Scope, Source>>,
    gates: Mutex<HashMap<Scope, Arc<Semaphore>>>,
    published: Mutex<HashMap<Scope, Value>>,
    retirements: Mutex<HashMap<usize, Retirement>>,
}

struct Source {
    tab: String,
    session: Weak<Session>,
}
impl Source {
    fn upgrade(&self) -> Option<Arc<Session>> {
        self.session.upgrade()
    }
}

fn accounts(svc: &ServiceContext) -> &Accounts {
    svc.ext_or_init(Accounts::default)
}

pub(super) fn account_gate(
    svc: &ServiceContext,
    provider: &str,
    account: &str,
    replace: bool,
) -> Arc<Semaphore> {
    let key = (provider.into(), account.into());
    let mut gates = accounts(svc).gates.lock();
    if replace || gates.get(&key).is_some_and(|gate| gate.is_closed()) {
        gates.insert(key.clone(), Arc::new(Semaphore::new(1)));
    }
    gates
        .entry(key)
        .or_insert_with(|| Arc::new(Semaphore::new(1)))
        .clone()
}

pub(super) fn gate_is_current(
    svc: &ServiceContext,
    provider: &str,
    account: &str,
    gate: &Arc<Semaphore>,
) -> bool {
    accounts(svc)
        .gates
        .lock()
        .get(&(provider.into(), account.into()))
        .is_some_and(|current| !gate.is_closed() && Arc::ptr_eq(current, gate))
}

fn scope(svc: &ServiceContext, tab: &str) -> Option<Scope> {
    let mux = svc.mux.read();
    let target = mux.get_tab(tab)?;
    Some((
        target.agent_type.clone()?,
        target
            .restorable_launch
            .account_id
            .clone()
            .unwrap_or_else(|| "default".into()),
    ))
}

fn source(svc: &ServiceContext, tab: &str) -> Option<Arc<Session>> {
    let key = scope(svc, tab)?;
    let saved = accounts(svc)
        .sources
        .lock()
        .get(&key)
        .and_then(Source::upgrade);
    saved.filter(|session| current_runtime(svc, session) && same_namespace(svc, tab, session))
}

fn same_namespace(svc: &ServiceContext, tab: &str, session: &Session) -> bool {
    let owner = session.context.lock().tab_id.clone();
    let mux = svc.mux.read();
    mux.get_tab(tab)
        .zip(mux.get_tab(&owner))
        .is_some_and(|(viewer, source)| {
            viewer.restorable_launch.account_namespace == source.restorable_launch.account_namespace
        })
}

fn current_runtime(svc: &ServiceContext, session: &Arc<Session>) -> bool {
    let tab = session.context.lock().tab_id.clone();
    engine::for_tab(&tab).is_some_and(|current| Arc::ptr_eq(&current, session))
        && engine::validate_binding(svc, session).is_ok()
}

pub(super) fn observe(svc: &ServiceContext, session: &Arc<Session>) {
    let key = (session.provider.clone(), session.account.lock().clone());
    let tab = session.context.lock().tab_id.clone();
    let mut sources = accounts(svc).sources.lock();
    let current = sources.get(&key).and_then(Source::upgrade);
    if current.as_ref().is_none_or(|current| {
        Arc::ptr_eq(current, session) || !current_runtime(svc, current) || !pending(svc, current)
    }) {
        sources.insert(
            key,
            Source {
                tab,
                session: Arc::downgrade(session),
            },
        );
    }
}

fn payload(svc: &ServiceContext, tab: &str, session: &Session) -> Option<Value> {
    let (provider, account) = scope(svc, tab)?;
    let live_account = session.account.lock().clone();
    if session.provider != provider || live_account != account || !same_namespace(svc, tab, session)
    {
        return None;
    }
    let sources = accounts(svc).sources.lock();
    if sources
        .get(&(provider, account))
        .and_then(Source::upgrade)
        .is_some_and(|current| {
            current_runtime(svc, &current) && !std::ptr::eq(current.as_ref(), session)
        })
        || session.gate.is_closed()
        || engine::validate_binding(svc, session).is_err()
    {
        return None;
    }
    let binding = view_binding(svc, tab, session)?;
    let own = session.context.lock().tab_id == tab;
    let auth = if own {
        session.auth.lock().clone()
    } else {
        RuntimeAuthState::Unknown
    };
    let ended = process_ended(session);
    let state = session.login.lock();
    let (mut login, mut submission) = (
        project_login(state.login.as_ref()),
        state.code_submission.clone(),
    );
    if !super::starts::active(
        svc,
        &session.provider,
        &live_account,
        state.start_id.as_deref(),
    ) {
        if let Some(login) = login.as_mut() {
            login.status = RuntimeLoginStatus::Canceled;
        }
        login = project_login(login.as_ref());
    }
    let open = login
        .as_ref()
        .is_some_and(|login| login.status == RuntimeLoginStatus::Pending)
        && !ended;
    if !open {
        login = None;
        submission = None;
    }
    let start_id = open.then(|| state.start_id.clone()).flatten();
    let mut value =
        json!({"login":login,"codeSubmission":submission,"auth":auth,"startId":start_id});
    if value["login"].is_object() {
        if let Some(method) = state
            .selected_method
            .as_deref()
            .or_else(|| state.declared.as_ref().map(|claim| claim.method_id()))
        {
            value["login"]["choice"] = json!(method);
        }
    }
    drop(state);
    drop(sources);
    super::failure::project(
        svc,
        tab,
        &format!("runtime:{}:{}", binding.nonce, binding.epoch),
        &binding,
        &mut value,
    );
    Some(value)
}

fn view_binding(svc: &ServiceContext, tab: &str, session: &Session) -> Option<LoginBinding> {
    let account = session.account.lock().clone();
    super::view::binding(svc, tab, &session.provider, &account).ok()
}

fn project_login(login: Option<&RuntimeLoginState>) -> Option<RuntimeLoginState> {
    super::project(login, now_ms())
}

pub(super) fn project(svc: &ServiceContext, tab: &str, state: &mut Value) {
    if state["login"].is_object() {
        super::failure::observe(svc, tab);
    }
    if cli::supported(svc, tab, None) || cli::shared::owner(svc, tab, None).is_some() {
        cli::shared::overlay(svc, tab, state);
        return;
    }
    if state["login"].is_null()
        && scope(svc, tab).is_none_or(|key| !accounts(svc).sources.lock().contains_key(&key))
    {
        return;
    }
    let value = source(svc, tab)
        .or_else(|| engine::for_tab(tab))
        .and_then(|session| payload(svc, tab, &session));
    let value = value.unwrap_or_else(|| empty(svc, tab));
    for field in [
        "login",
        "loginBinding",
        "loginIdentity",
        "codeSubmission",
        "startId",
    ] {
        state[field] = value[field].clone();
    }
    if source(svc, tab).is_some_and(|session| session.context.lock().tab_id == tab)
        && !value["auth"].is_null()
    {
        state["auth"] = value["auth"].clone();
    }
}

pub(super) fn show(svc: &ServiceContext, tab: &str) -> Option<Value> {
    let (provider, account) = scope(svc, tab)?;
    super::failure::observe(svc, tab);
    let session = source(svc, tab).or_else(|| engine::for_tab(tab));
    let mut value = session
        .as_ref()
        .and_then(|session| payload(svc, tab, session))
        .unwrap_or_else(|| empty(svc, tab));
    let (mut state, namespace) = {
        let mux = svc.mux.read();
        let target = mux.get_tab(tab)?;
        (
            target
                .agent_runtime_state
                .clone()
                .unwrap_or_else(|| json!({"state":"unloaded","epoch":0})),
            target.restorable_launch.account_namespace.clone(),
        )
    };
    let previous = state.clone();
    for field in [
        "login",
        "loginBinding",
        "loginIdentity",
        "codeSubmission",
        "startId",
    ] {
        state[field] = value[field].clone();
    }
    if session
        .as_ref()
        .is_some_and(|session| session.context.lock().tab_id == tab)
    {
        state["auth"] = value["auth"].clone();
    }
    if value["login"]["status"] == "pending" {
        state["state"] = json!("loginPending");
    }
    value["failure"] = if value["login"].is_null() {
        super::failure::view(svc, tab)
    } else {
        Value::Null
    };
    let mut observed = false;
    if let Some(session) = engine::for_tab(tab).filter(|session| {
        let same_account = *session.account.lock() == account;
        session.provider == provider
            && same_account
            && engine::validate_binding(svc, session).is_ok()
    }) {
        state["authentication"] = json!(session.maps.lock().authentication);
        observed = true;
        value["apiKeyMethods"] =
            json!(super::super::auth_env::selected_profile(svc, tab, &session)
                .map(|profile| super::super::auth_env::api_key_methods(&profile))
                .unwrap_or_default());
    }
    crate::multiplexer::types::retain_runtime_signin_requirement(
        Some(&previous),
        &mut state,
        &provider,
        &account,
        namespace.as_deref(),
        observed,
    );
    value["authentication"] = state["authentication"].clone();
    value["state"] = state;
    Some(value)
}

fn empty(svc: &ServiceContext, tab: &str) -> Value {
    let Some((provider, account)) = scope(svc, tab) else {
        return Value::Null;
    };
    let Ok(binding) = super::view::binding(svc, tab, &provider, &account) else {
        return Value::Null;
    };
    let mut value = json!({"login":null,"codeSubmission":null,"startId":null});
    super::failure::project(svc, tab, "none", &binding, &mut value);
    value
}

pub(in crate::service::agent_runtime) fn publish_views(svc: &ServiceContext, owner: &str) {
    let Some(key) = scope(svc, owner) else {
        return;
    };
    let Some(session) = engine::for_tab(owner) else {
        return;
    };
    let known_positive = *session.auth.lock() == RuntimeAuthState::SignedIn;
    let mut signature = {
        let state = session.login.lock();
        if state.login.is_none() && !known_positive {
            return;
        }
        json!({"login":super::project(state.login.as_ref(), now_ms()),"codeSubmission":state.code_submission})
    };
    #[cfg(any(test, feature = "test-support"))]
    engine::expected_launch_commit(svc, "login_view_after_login");
    signature["auth"] = json!(session.auth.lock().clone());
    {
        let mut sources = accounts(svc).sources.lock();
        if let Some(current) = sources.get(&key).and_then(Source::upgrade) {
            if current_runtime(svc, &current) && !Arc::ptr_eq(&current, &session) {
                return;
            }
        }
        sources.insert(
            key.clone(),
            Source {
                tab: owner.into(),
                session: Arc::downgrade(&session),
            },
        );
    }
    {
        let mut published = accounts(svc).published.lock();
        if published.get(&key) == Some(&signature) {
            return;
        }
        published.insert(key.clone(), signature);
    }
    let tabs = {
        let mux = svc.mux.read();
        let Some(owner_tab) = mux.get_tab(owner) else {
            return;
        };
        let namespace = &owner_tab.restorable_launch.account_namespace;
        mux.all_tabs()
            .filter(|target| {
                target.id != owner
                    && &target.restorable_launch.account_namespace == namespace
                    && target.agent_type.as_deref() == Some(key.0.as_str())
                    && target
                        .restorable_launch
                        .account_id
                        .as_deref()
                        .unwrap_or("default")
                        == key.1
            })
            .map(|target| target.id.clone())
            .collect::<Vec<_>>()
    };
    for tab in tabs {
        let Some(reply) = show(svc, &tab) else {
            continue;
        };
        super::publication::publish(svc, &tab, &reply["state"]);
    }
}

fn same_method(session: &Session, request: &LoginRequest) -> bool {
    let state = session.login.lock();
    if let Some(method) = request.method_id.as_deref() {
        return state
            .declared
            .as_ref()
            .map(|claim| claim.method_id())
            .or(state.selected_method.as_deref())
            == Some(method);
    }
    request.method.as_ref().is_none_or(|method| {
        state.login.as_ref().and_then(|login| login.method.as_ref()) == Some(method)
    })
}

fn pending(svc: &ServiceContext, session: &Session) -> bool {
    if session.gate.is_closed() || process_ended(session) {
        return false;
    }
    let id = session.login.lock().start_id.clone();
    let account = session.account.lock().clone();
    has_live_pending(session)
        && super::starts::active(svc, &session.provider, &account, id.as_deref())
}

pub(super) fn process_ended(session: &Session) -> bool {
    session
        .process
        .lock()
        .as_ref()
        .is_some_and(|process| process.ended.borrow().is_some())
}

pub(super) fn start_login_id(svc: &ServiceContext, tab: &str, id: &str) -> Option<String> {
    let session = source(svc, tab)?;
    let state = session.login.lock();
    (state.start_id.as_deref() == Some(id))
        .then(|| {
            state
                .login
                .as_ref()
                .and_then(|login| login.login_id.clone())
        })
        .flatten()
}

pub(super) async fn cancel_start(
    svc: &ServiceContext,
    tab: &str,
    id: &str,
    login: Option<&str>,
) -> Result<(), String> {
    let Some(session) = source(svc, tab) else {
        return Ok(());
    };
    {
        let state = session.login.lock();
        if state.start_id.as_deref() != Some(id) {
            return Ok(());
        }
        if login.is_some_and(|id| {
            state
                .login
                .as_ref()
                .and_then(|login| login.login_id.as_deref())
                .is_some_and(|current| current != id)
        }) {
            return Err("This sign-in has ended. Start again.".into());
        }
        if state
            .login
            .as_ref()
            .is_none_or(|login| login.status != RuntimeLoginStatus::Pending)
        {
            return Ok(());
        }
    }
    retire(svc, &session).await
}

fn prepare_retirement(
    svc: &ServiceContext,
    session: &Arc<Session>,
) -> Result<crate::multiplexer::types::Tab, String> {
    if !current_runtime(svc, session) {
        return Err("This sign-in has ended. Start again.".into());
    }
    let permit = session.gate.try_acquire().ok();
    let expected = session.context.lock().clone();
    let tab = expected.tab_id.clone();
    if session.state.lock().active_turn_started_at_ms.is_some()
        || !session.prompts.lock().is_empty()
        || super::super::turn_requests::waiting(session, expected.epoch)
    {
        return Err(
            "The agent is answering. Stop its answer before starting sign-in again.".into(),
        );
    }
    let target = {
        let mux = svc.mux.read();
        let target = mux
            .get_tab(&tab)
            .ok_or("This sign-in has ended. Start again.")?;
        let context = session.context.lock().clone();
        let account = session.account.lock().clone();
        let auth = session.auth.lock();
        if target.agent_type.as_deref() != Some(session.provider.as_str())
            || target
                .restorable_launch
                .account_id
                .as_deref()
                .unwrap_or("default")
                != account.as_str()
            || target.session_binding_nonce.as_deref() != Some(context.binding_nonce.as_str())
            || context.epoch != expected.epoch
            || context.binding_nonce != expected.binding_nonce
        {
            return Err("This sign-in has ended. Start again.".into());
        }
        if context.active_turn_id.is_some() || !context.active_turns.is_empty() {
            return Err(
                "The agent is answering. Stop its answer before starting sign-in again.".into(),
            );
        }
        if *auth == RuntimeAuthState::SignedIn {
            return Err(
                "This agent is already signed in. Check its account before starting again.".into(),
            );
        }
        session.gate.close();
        drop(auth);
        let mut state = session.login.lock();
        if let Some(login) = state.login.as_mut() {
            login.status = RuntimeLoginStatus::Canceled;
            login.url = None;
            login.user_code = None;
            login.instructions = None;
            login.code_input = None;
        }
        state.declared = None;
        drop(state);
        let process = session.process.lock().clone();
        if let Some(process) = process {
            process.stop();
        }
        target.clone()
    };
    drop(permit);
    forget(session);
    Ok(target)
}

async fn retire(svc: &ServiceContext, session: &Arc<Session>) -> Result<(), String> {
    let key = Arc::as_ptr(session) as usize;
    let mut finished = {
        let mut retirements = accounts(svc).retirements.lock();
        if let Some(finished) = retirements.get(&key) {
            finished.clone()
        } else {
            let expected = prepare_retirement(svc, session)?;
            let tab = expected.id.clone();
            let (completion, finished) = tokio::sync::watch::channel(None);
            retirements.insert(key, finished.clone());
            let owner = svc.clone();
            let retiring = session.clone();
            crate::async_runtime::spawn(async move {
                engine::publish(&owner, &tab, &retiring);
                let result = engine::stop_owned_login(&owner, &tab, retiring.clone(), &completion)
                    .await
                    .and_then(|()| {
                        super::super::authority::restore_login_restart(&owner, &expected)
                    });
                completion.send_replace(Some(result));
                accounts(&owner).retirements.lock().remove(&key);
            });
            finished
        }
    };
    tokio::time::timeout(super::super::process::STOP_TIMEOUT, async {
        loop {
            if let Some(result) = finished.borrow_and_update().clone() {
                return result;
            }
            finished
                .changed()
                .await
                .map_err(|_| "Sign-in could not restart. Start again.".to_owned())?;
        }
    })
    .await
    .map_err(|_| "The previous sign-in is still closing. Try again.".to_owned())?
}

pub(in crate::service::agent_runtime) async fn retry_retirement(
    svc: &ServiceContext,
    tab: &str,
) -> Result<bool, String> {
    let Some(session) = engine::for_tab(tab) else {
        return Ok(false);
    };
    let Some(mut pending) = accounts(svc)
        .retirements
        .lock()
        .get(&(Arc::as_ptr(&session) as usize))
        .cloned()
    else {
        return Ok(false);
    };
    if !session.gate.is_closed() || !current_runtime(svc, &session) {
        return Err("The agent changed. Try Restart again.".into());
    }
    let process = session
        .process
        .lock()
        .clone()
        .ok_or("The previous agent exit is unconfirmed. Try Restart again.")?;
    process.recheck_owned_cleanup().await.map_err(|_| {
        "The previous agent still has a process running. Restart this tab, then sign in again."
            .to_owned()
    })?;
    tokio::time::timeout(super::super::process::STOP_TIMEOUT, async {
        loop {
            if pending
                .borrow_and_update()
                .as_ref()
                .is_some_and(|result| result.is_ok())
            {
                return Ok(true);
            }
            pending.changed().await.map_err(|_| {
                "The previous agent exit is unconfirmed. Try Restart again.".to_owned()
            })?;
        }
    })
    .await
    .map_err(|_| "The previous sign-in is still closing. Try again.".to_owned())?
}

pub(super) fn tab_closed(svc: &ServiceContext, closed: &str) {
    super::failure::forget(svc, closed);
    let ended = {
        let mut sources = accounts(svc).sources.lock();
        let ended = sources
            .iter()
            .filter(|(_, source)| source.tab == closed)
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        for key in &ended {
            sources.remove(key);
        }
        ended
    };
    identity::forget(closed);
    for key in ended {
        accounts(svc).gates.lock().remove(&key);
        accounts(svc).published.lock().remove(&key);
        let tabs = {
            let mux = svc.mux.read();
            mux.all_tabs()
                .filter(|tab| {
                    tab.agent_type.as_deref() == Some(key.0.as_str())
                        && tab
                            .restorable_launch
                            .account_id
                            .as_deref()
                            .unwrap_or("default")
                            == key.1
                })
                .map(|tab| tab.id.clone())
                .collect::<Vec<_>>()
        };
        for tab in tabs {
            let Some(reply) = show(svc, &tab) else {
                continue;
            };
            super::publication::publish(svc, &tab, &reply["state"]);
        }
    }
}

pub(super) fn resume_waiting(svc: &ServiceContext, session: &Session) {
    let account = session.account.lock().clone();
    let tabs = {
        let mux = svc.mux.read();
        mux.all_tabs()
            .filter(|tab| {
                tab.agent_type.as_deref() == Some(session.provider.as_str())
                    && tab
                        .restorable_launch
                        .account_id
                        .as_deref()
                        .unwrap_or("default")
                        == account
            })
            .map(|tab| tab.id.clone())
            .collect::<Vec<_>>()
    };
    for tab in tabs {
        svc.wake_user_owner_on_state_change(&tab);
    }
}

pub(super) async fn operate_scoped(
    svc: &ServiceContext,
    tab: &str,
    mut request: LoginRequest,
    expected_scope: Option<(&str, Option<&str>)>,
) -> Result<Value, String> {
    engine::stack_budget::record(tab, "login.enter");
    if let Some((account, profile)) = expected_scope {
        if cli::tab_scope(svc, tab)? != (account.into(), profile.map(str::to_owned)) {
            return Err(
                "Target tab account or profile does not match owner-authorized scope".into(),
            );
        }
    }
    let waking = request.code.is_none()
        && matches!(
            request.action.as_deref(),
            None | Some("start" | "replace" | "recover_send_login" | "api_key" | "terminal")
        );
    if waking {
        let (provider, account) = scope(svc, tab).ok_or("Sign-in account unavailable")?;
        if request
            .provider_id
            .as_deref()
            .is_some_and(|id| id != provider)
        {
            return Err("The sign-in request belongs to a different provider".into());
        }
        super::starts::bind_new_start(
            &mut request,
            &super::view::binding(svc, tab, &provider, &account)?,
            false,
        )?;
    }
    if cli::supported(svc, tab, request.provider_id.as_deref()) {
        if waking {
            engine::wake_for_login(svc, tab).await?;
        }
        cli::operate_scoped(svc, tab, request, expected_scope).await
    } else {
        operate(svc, tab, request, waking).await
    }
}

async fn operate(
    svc: &ServiceContext,
    tab: &str,
    mut request: LoginRequest,
    waking: bool,
) -> Result<Value, String> {
    let key = scope(svc, tab).ok_or("Sign-in account unavailable")?;
    if request
        .provider_id
        .as_deref()
        .is_some_and(|provider| provider != key.0)
        || request
            .account
            .as_deref()
            .is_some_and(|account| account != key.1)
    {
        return Err("The sign-in request belongs to a different account".into());
    }
    request.account = None;
    let replacing = request.action.as_deref() == Some("replace");
    let cancel = request.action.as_deref() == Some("cancel");
    if replacing
        && (!request.owner_confirmed || request.api_key.is_some() || request.code.is_some())
    {
        return Err("Confirm Start again to replace the sign-in.".into());
    }
    let gate = account_gate(svc, &key.0, &key.1, replacing || cancel);
    #[cfg(any(test, feature = "test-support"))]
    engine::expected_launch_commit(svc, "login_account_gate");
    let _permit = tokio::time::timeout(Duration::from_secs(2), gate.acquire())
        .await
        .map_err(|_| "Sign-in could not restart. Start again.")?
        .map_err(|_| "Sign-in unavailable")?;
    super::starts::validate()?;
    if !gate_is_current(svc, &key.0, &key.1, &gate) {
        return Err("This sign-in has ended. Start again.".into());
    }
    if scope(svc, tab).as_ref() != Some(&key) {
        return Err("This tab's sign-in account changed. Start again.".into());
    }
    if waking {
        if replacing
            || source(svc, tab).is_none_or(|owner| owner.gate.is_closed() || !pending(svc, &owner))
        {
            super::starts::bind_gate(svc, &gate)?;
        }
        engine::wake_for_login(svc, tab).await?;
    }
    let current =
        source(svc, tab).filter(|session| !session.gate.is_closed() && pending(svc, session));
    if let Some(owner) = current.as_ref() {
        if matches!(request.action.as_deref(), None | Some("start")) && request.code.is_none() {
            if !same_method(owner, &request) {
                return Err(
                    "Another sign-in method is open. Replace the open sign-in to use this method."
                        .into(),
                );
            }
            return show(svc, tab).ok_or_else(|| "Sign-in changed. Start again.".into());
        }
        let login = owner.login.lock().login.clone();
        if !replacing {
            if request.login_id.as_deref().is_some_and(|id| {
                login.as_ref().and_then(|login| login.login_id.as_deref()) != Some(id)
            }) {
                return Err("This sign-in has ended. Start again.".into());
            }
            if request.binding.is_some() {
                let expected =
                    view_binding(svc, tab, owner).ok_or("This sign-in has ended. Start again.")?;
                super::starts::bind_new_start(&mut request, &expected, pending(svc, owner))?;
                let binding = request
                    .binding
                    .as_ref()
                    .ok_or("Sign-in binding unavailable")?;
                validate_binding_fields(&expected, binding, request.code.is_some())?;
            }
        }
        if replacing
            || cancel
            || (login
                .as_ref()
                .is_some_and(|login| login.status == RuntimeLoginStatus::Pending)
                && !pending(svc, owner))
        {
            retire(svc, owner).await?;
            if cancel {
                return show(svc, tab).ok_or_else(|| "Sign-in ended. Start again.".into());
            }
        } else if pending(svc, owner)
            && matches!(request.action.as_deref(), Some("code" | "notify"))
        {
            let owner_tab = owner.context.lock().tab_id.clone();
            request.binding = Some(session_login_binding(svc, &owner_tab, owner));
            let result = Box::pin(operate_native_local(svc, &owner_tab, request)).await?;
            if owner_tab == tab {
                return Ok(result);
            }
            let mut view = show(svc, tab).ok_or("This sign-in has ended. Start again.")?;
            for field in ["outcome", "reason"] {
                if let Some(value) = result.get(field) {
                    view[field] = value.clone();
                }
            }
            return Ok(view);
        }
    } else if request.code.is_some() || cancel {
        return Err("This sign-in has ended. Start again.".into());
    }
    super::starts::bind_gate(svc, &gate)?;
    if replacing {
        request.action = request.method_id.is_none().then(|| "start".into());
        if request.method_id.is_some() {
            request.method = None;
        }
        request.binding = None;
        request.login_id = None;
    }
    if let Some(closed) = engine::for_tab(tab).filter(|session| {
        session.gate.is_closed()
            || process_ended(session)
            || project_login(session.login.lock().login.as_ref())
                .is_some_and(|login| login.status == RuntimeLoginStatus::Failed)
    }) {
        retire(svc, &closed).await?;
    }
    let session = match engine::for_tab(tab) {
        Some(session) if !session.gate.is_closed() => session,
        _ => {
            super::view::admit_start(svc, tab, &key.0, &key.1, &mut request)?;
            let result = engine::ensure_for_login(svc, tab).await;
            match engine::for_tab(tab) {
                Some(session) if !session.gate.is_closed() => session,
                _ => {
                    return Err(result
                        .err()
                        .map(|failure| failure.to_string())
                        .unwrap_or_else(|| "Sign-in runtime unavailable. Start again.".into()))
                }
            }
        }
    };
    if replacing && request.method.is_none() && request.method_id.is_none() {
        let declared = session
            .maps
            .lock()
            .authentication
            .as_ref()
            .and_then(|auth| {
                auth.methods
                    .iter()
                    .find(|method| {
                        method.available && method.input != Some(RuntimeAuthenticationInput::ApiKey)
                    })
                    .map(|method| method.id.clone())
            });
        if let Some(method) = declared {
            request.method_id = Some(method);
            request.action = None;
        } else if let Some(capability) = session
            .adapter
            .lock()
            .as_ref()
            .and_then(|adapter| adapter.agent_runtime())
            .and_then(|runtime| runtime.login)
        {
            request.method = capability.methods.first().cloned();
            if request.method.is_none() && capability.terminal_command.is_some() {
                request.action = Some("terminal".into());
            }
        }
    }
    if !gate_is_current(svc, &key.0, &key.1, &gate) {
        return Err("This sign-in has ended. Start again.".into());
    }
    if scope(svc, tab).as_ref() != Some(&key)
        || session.provider != key.0
        || *session.account.lock() != key.1
    {
        return Err("This tab's sign-in account changed. Start again.".into());
    }
    super::starts::bind_new_start(
        &mut request,
        &session_login_binding(svc, tab, &session),
        false,
    )?;
    accounts(svc).sources.lock().insert(
        key.clone(),
        Source {
            tab: tab.into(),
            session: Arc::downgrade(&session),
        },
    );
    let starting = matches!(request.action.as_deref(), None | Some("start"));
    if let Some(id) = super::starts::current_id() {
        super::starts::validate()?;
        session.login.lock().start_id = Some(id);
    }
    if starting {
        super::starts::validate()?;
        let mut state = session.login.lock();
        state.start_id = super::starts::current_id();
        state.selected_method = request.method_id.clone();
        state.login = Some(RuntimeLoginState {
            status: RuntimeLoginStatus::Pending,
            method: request.method.clone(),
            login_id: None,
            url: None,
            user_code: None,
            code_input: None,
            instructions: None,
            expires_at_ms: Some(now_ms() + 15 * 60 * 1000),
            error: None,
        });
    }
    let result = Box::pin(operate_native_local(svc, tab, request)).await;
    if let Err(reason) = result.as_ref() {
        let current = gate_is_current(svc, &key.0, &key.1, &gate);
        if starting && current && !session.gate.is_closed() {
            end_declared_login(&session, Some(reason));
            engine::publish(svc, tab, &session);
        }
    }
    result
}

#[cfg(test)]
mod tests;
