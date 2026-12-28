use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

pub(super) fn matching_completion(
    pending: Option<&RuntimeLoginState>,
    event: &RuntimeLoginState,
) -> bool {
    pending.is_some_and(|pending| {
        pending.status == RuntimeLoginStatus::Pending
            && match (&pending.login_id, &event.login_id) {
                (Some(expected), Some(actual)) => expected == actual,
                (None, None) => pending.method == Some(RuntimeLoginMethod::ApiKey),
                _ => false,
            }
    })
}

static INSTANCE: LazyLock<String> = LazyLock::new(|| uuid::Uuid::new_v4().to_string());
static NEXT_REVISION: AtomicU64 = AtomicU64::new(1);

struct Version {
    source: String,
    binding: LoginBinding,
    state: Value,
    revision: u64,
}

static VERSIONS: LazyLock<Mutex<HashMap<String, Version>>> = LazyLock::new(Default::default);

pub(super) fn revision(tab: &str, source: &str, binding: &LoginBinding, state: &Value) -> u64 {
    let mut versions = VERSIONS.lock();
    if let Some(previous) = versions.get(tab) {
        if previous.source == source && previous.binding == *binding && previous.state == *state {
            return previous.revision;
        }
    }
    let revision = NEXT_REVISION.fetch_add(1, Ordering::Relaxed);
    versions.insert(
        tab.into(),
        Version {
            source: source.into(),
            binding: binding.clone(),
            state: state.clone(),
            revision,
        },
    );
    revision
}

pub(super) fn forget(tab: &str) {
    VERSIONS.lock().remove(tab);
}

pub(super) fn stamp(state: &mut Value, binding: Value, revision: u64) {
    state["loginIdentity"] = json!({"instance":INSTANCE.as_str(),"revision":revision,
        "loginId":state["login"]["loginId"],"binding":binding});
}

pub(super) fn project(tab: &str, source: &str, binding: &LoginBinding, state: &mut Value) {
    let version = revision(tab, source, binding, state);
    let binding = serde_json::to_value(binding).unwrap_or(Value::Null);
    state["loginBinding"] = binding.clone();
    stamp(state, binding, version);
}

pub(super) fn is_current(tab: &str, identity: &Value) -> bool {
    identity["instance"] == INSTANCE.as_str()
        && VERSIONS
            .lock()
            .get(tab)
            .is_some_and(|version| identity["revision"].as_u64() == Some(version.revision))
}

pub(super) fn latest_public(tab: &str) -> Option<Value> {
    let versions = VERSIONS.lock();
    let version = versions.get(tab)?;
    let mut state = super::publication::public_part(&version.state);
    let binding = serde_json::to_value(&version.binding).ok()?;
    state["loginBinding"] = binding.clone();
    stamp(&mut state, binding, version.revision);
    Some(state)
}
