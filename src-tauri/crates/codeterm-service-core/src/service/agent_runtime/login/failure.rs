use super::*;
use std::sync::atomic::{AtomicU64, Ordering};
static NEXT: AtomicU64 = AtomicU64::new(1);

struct Entry {
    binding: LoginBinding,
    start: Option<String>,
    ended: bool,
    fact: Option<Value>,
    serial: u64,
}

#[derive(Default)]
struct Failures(Mutex<HashMap<String, Entry>>);

fn entries(svc: &ServiceContext) -> &Failures {
    svc.ext_or_init(Failures::default)
}

fn same_scope(a: &LoginBinding, b: &LoginBinding) -> bool {
    a.tab_id == b.tab_id
        && a.provider_id == b.provider_id
        && a.account == b.account
        && a.nonce == b.nonce
        && a.session_id == b.session_id
}

pub(super) fn begin(
    svc: &ServiceContext,
    tab: &str,
    provider: &str,
    account: &str,
    start: &str,
) -> Result<(), String> {
    let binding = super::view::binding(svc, tab, provider, account)?;
    entries(svc).0.lock().insert(
        tab.into(),
        Entry {
            binding,
            start: Some(start.into()),
            ended: false,
            fact: None,
            serial: NEXT.fetch_add(1, Ordering::Relaxed),
        },
    );
    Ok(())
}

pub(super) fn refused(svc: &ServiceContext, tab: &str, start: &str, reason: &str) {
    {
        let mut entries = entries(svc).0.lock();
        let Some(entry) = entries
            .get_mut(tab)
            .filter(|entry| !entry.ended && entry.start.as_deref() == Some(start))
        else {
            return;
        };
        entry.fact = Some(
            json!({"startId":start,"reason":"We couldn't sign you in. Start again.",
            "kind":match reason {
                "The previous sign-in is still closing. Try again." => Some("closing"),
                "The previous agent still has a process running. Restart this tab, then sign in again." => Some("cleanup"),
                _ => None,
            },
            "error":reason.chars().take(2048).collect::<String>()}),
        );
    }
    if let Ok(reply) = super::show(svc, tab) {
        super::publication::publish(svc, tab, &reply["state"]);
    }
}

pub(super) fn cancel(svc: &ServiceContext, provider: &str, account: &str, start: Option<&str>) {
    if start.is_none() {
        return;
    }
    for entry in entries(svc).0.lock().values_mut() {
        if entry.binding.provider_id.as_deref() == Some(provider)
            && entry.binding.account.as_deref().unwrap_or("default") == account
            && entry.start.as_deref() == start
        {
            entry.ended = true;
            entry.fact = None;
        }
    }
}

pub(super) fn success(svc: &ServiceContext, provider: &str, account: &str, start: Option<&str>) {
    let mut entries = entries(svc).0.lock();
    let Some(serial) = entries
        .values()
        .filter(|entry| {
            entry.binding.provider_id.as_deref() == Some(provider)
                && entry.binding.account.as_deref().unwrap_or("default") == account
                && entry.start.as_deref() == start
        })
        .map(|entry| entry.serial)
        .max()
    else {
        return;
    };
    for entry in entries.values_mut() {
        if entry.binding.provider_id.as_deref() == Some(provider)
            && entry.binding.account.as_deref().unwrap_or("default") == account
            && entry.serial <= serial
        {
            entry.ended = true;
            entry.fact = None;
        }
    }
}

pub(super) fn note(
    svc: &ServiceContext,
    tab: &str,
    binding: &LoginBinding,
    start: Option<&str>,
    login: &RuntimeLoginState,
) {
    if login.status == RuntimeLoginStatus::Completed {
        let current = entries(svc).0.lock().get(tab).is_some_and(|entry| {
            !entry.ended && entry.start.as_deref() == start && same_scope(&entry.binding, binding)
        });
        if current {
            success(
                svc,
                binding.provider_id.as_deref().unwrap_or_default(),
                binding.account.as_deref().unwrap_or("default"),
                start,
            );
        }
        return;
    }
    if login.status == RuntimeLoginStatus::Canceled {
        if let Some(entry) =
            entries(svc).0.lock().get_mut(tab).filter(|entry| {
                entry.start.as_deref() == start && same_scope(&entry.binding, binding)
            })
        {
            entry.ended = true;
            entry.fact = None;
        }
        return;
    }
    if login.status != RuntimeLoginStatus::Failed {
        return;
    }
    let mut entries = entries(svc).0.lock();
    let entry = entries.entry(tab.into()).or_insert_with(|| Entry {
        binding: binding.clone(),
        start: start.map(str::to_owned),
        ended: false,
        fact: None,
        serial: NEXT.fetch_add(1, Ordering::Relaxed),
    });
    if entry.ended || entry.start.as_deref() != start || !same_scope(&entry.binding, binding) {
        return;
    }
    entry.fact = Some(json!({"loginId":login.login_id,"startId":start,
        "kind":login.expires_at_ms.is_some_and(|at| at <= now_ms()).then_some("expired"),
        "reason":"We couldn't sign you in. Start again.",
        "error":login.error.as_deref().unwrap_or("We couldn't sign you in. Start again.").chars().take(2048).collect::<String>()}));
}

pub(super) fn observe(svc: &ServiceContext, tab: &str) {
    let Some(session) = engine::for_tab(tab) else {
        return;
    };
    if engine::validate_binding(svc, &session).is_err() {
        return;
    }
    let (start, login) = {
        let state = session.login.lock();
        (
            state.start_id.clone(),
            super::project(state.login.as_ref(), now_ms()),
        )
    };
    let Some(login) = login.as_ref() else {
        return;
    };
    let binding = session_login_binding(svc, tab, &session);
    note(svc, tab, &binding, start.as_deref(), login);
}

pub(in crate::service::agent_runtime) fn record_exit(svc: &ServiceContext, session: &Arc<Session>) {
    let tab = session.context.lock().tab_id.clone();
    if !engine::for_tab(&tab).is_some_and(|current| Arc::ptr_eq(&current, session))
        || engine::validate_binding(svc, session).is_err()
    {
        return;
    }
    let (start, login) = {
        let mut state = session.login.lock();
        let Some(login) = state
            .login
            .as_mut()
            .filter(|login| login.status == RuntimeLoginStatus::Pending)
        else {
            return;
        };
        login.status = RuntimeLoginStatus::Failed;
        login.error = Some("The sign-in ended before it finished. Start again.".into());
        let login = login.clone();
        (state.start_id.clone(), login)
    };
    note(
        svc,
        &tab,
        &session_login_binding(svc, &tab, session),
        start.as_deref(),
        &login,
    );
}

pub(super) fn view(svc: &ServiceContext, tab: &str) -> Value {
    let binding = {
        let entries = entries(svc).0.lock();
        let Some(entry) = entries
            .get(tab)
            .filter(|entry| !entry.ended && entry.fact.is_some())
        else {
            return Value::Null;
        };
        entry.binding.clone()
    };
    let Ok(current) = super::view::binding(
        svc,
        tab,
        binding.provider_id.as_deref().unwrap_or_default(),
        binding.account.as_deref().unwrap_or("default"),
    ) else {
        return Value::Null;
    };
    let entries = entries(svc).0.lock();
    entries
        .get(tab)
        .filter(|entry| !entry.ended && same_scope(&entry.binding, &current))
        .and_then(|entry| entry.fact.clone())
        .unwrap_or(Value::Null)
}

pub(super) fn project(
    svc: &ServiceContext,
    tab: &str,
    source: &str,
    binding: &LoginBinding,
    state: &mut Value,
) {
    let failure = view(svc, tab);
    state["ownerFailure"] = failure.get("startId").cloned().unwrap_or(Value::Null);
    if !failure.is_null() && state["ownerFailure"].is_null() {
        state["ownerFailure"] = json!("failed");
    }
    identity::project(tab, source, binding, state);
    if let Some(state) = state.as_object_mut() {
        state.remove("ownerFailure");
    }
}

pub(super) fn forget(svc: &ServiceContext, tab: &str) {
    entries(svc).0.lock().remove(tab);
}

#[cfg(test)]
mod tests;
