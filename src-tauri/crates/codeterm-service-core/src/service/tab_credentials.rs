use std::collections::HashMap;

use parking_lot::Mutex;
mod handoff;
pub(crate) use handoff::CredentialFile;
use handoff::CredentialHandoff;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TabCaller {
    pub tab_id: String,
    pub binding_nonce: String,
}

impl TabCaller {
    pub fn validate_claim(&self, claimed: Option<&str>) -> Result<(), String> {
        if claimed.is_some_and(|claimed| claimed != self.tab_id) {
            return Err("Caller tab does not match its credential".into());
        }
        Ok(())
    }

    pub fn bind_rpc(
        &self,
        method: &str,
        params: &mut Option<serde_json::Value>,
    ) -> Result<(), String> {
        if method.starts_with("diagnostics.") || method == "rest_api.restart" {
            return Err("RPC requires the local owner credential".into());
        }
        let body = params.get_or_insert_with(|| serde_json::json!({}));
        if body.is_null() {
            *body = serde_json::json!({});
        }
        let body = body.as_object_mut().ok_or("RPC params must be an object")?;
        for field in [
            "caller_tab_id",
            "source_tab",
            "creator_tab_id",
            "spawned_by_tab_id",
            "asked_by_tab_id",
            "answered_by_tab_id",
        ] {
            if let Some(value) = body.get(field).filter(|value| !value.is_null()) {
                let claim = value.as_str().ok_or("Invalid caller tab claim")?;
                self.validate_claim(Some(claim))?;
            }
        }
        if method == "system.capabilities" {
            body.insert("caller_tab_id".into(), self.tab_id.clone().into());
            return Ok(());
        }
        if method.starts_with("system.") || method.starts_with("rest_api.") {
            return Ok(());
        }
        body.insert("caller_tab_id".into(), self.tab_id.clone().into());
        if matches!(method, "agent.ack" | "agent.report" | "agent.diagnostic") {
            if let Some(value) = body.get("tab_id").filter(|value| !value.is_null()) {
                self.validate_claim(Some(value.as_str().ok_or("Invalid actor tab")?))?;
            }
            body.insert("tab_id".into(), self.tab_id.clone().into());
        }
        if method == "tab.send_text" {
            if body
                .get("source_peer")
                .is_some_and(|value| !value.is_null())
                || body
                    .get("system_context")
                    .is_some_and(|value| !value.is_null())
            {
                return Err("Tab credentials cannot supply peer or system provenance".into());
            }
            body.insert("source_tab".into(), self.tab_id.clone().into());
        }
        if matches!(
            method,
            "tab.create" | "tab.new" | "cron.create" | "agent.spawn"
        ) {
            body.insert("creator_tab_id".into(), self.tab_id.clone().into());
        }
        if method == "plan.qa.next" {
            if let Some(claim) = body.get("qa_tab_id").filter(|value| !value.is_null()) {
                self.validate_claim(Some(claim.as_str().ok_or("Invalid QA caller claim")?))?;
            }
        }
        if matches!(
            method,
            "agent.spawn" | "orchestration.new" | "team.template.start"
        ) {
            if body
                .get("origin_peer")
                .is_some_and(|value| !value.is_null())
            {
                return Err("Tab credentials cannot supply peer provenance".into());
            }
            body.insert("spawned_by_tab_id".into(), self.tab_id.clone().into());
        }
        for field in ["session_binding_nonce", "caller_binding_nonce"] {
            if body
                .get(field)
                .filter(|value| !value.is_null())
                .is_some_and(|value| value.as_str() != Some(self.binding_nonce.as_str()))
            {
                return Err("Caller nonce does not match its credential".into());
            }
        }
        body.insert(
            "session_binding_nonce".into(),
            self.binding_nonce.clone().into(),
        );
        if method == "agent.startup_ack" {
            if body
                .get("binding_nonce")
                .is_some_and(|value| value.as_str() != Some(self.binding_nonce.as_str()))
            {
                return Err("Startup nonce does not match its credential".into());
            }
            body.insert("binding_nonce".into(), self.binding_nonce.clone().into());
        }
        Ok(())
    }
}

struct Credential {
    token: String,
    caller: TabCaller,
    session: Option<String>,
    unused_runtime_thread: Option<String>,
    file: Option<CredentialFile>,
}

impl Credential {
    fn new(caller: TabCaller) -> Self {
        Self {
            token: uuid::Uuid::new_v4().to_string(),
            caller,
            session: None,
            unused_runtime_thread: None,
            file: None,
        }
    }

    fn matches_session(&self, current: Option<&str>) -> bool {
        self.session
            .as_deref()
            .or(self.unused_runtime_thread.as_deref())
            .is_none_or(|session| Some(session) == current)
    }

    fn attest(&mut self, current: Option<&str>, attested: bool) {
        if attested && self.session.is_none() && self.unused_runtime_thread.is_none() {
            self.session = current.map(str::to_owned);
        }
    }
}

#[derive(Default)]
pub(crate) struct TabCredentials(
    Mutex<HashMap<String, Credential>>,
    Mutex<HashMap<String, CredentialHandoff>>,
);

impl TabCredentials {
    fn mint(&self, caller: TabCaller, current_session: Option<&str>, attested: bool) -> String {
        let mut credentials = self.0.lock();
        let entry = credentials
            .entry(caller.tab_id.clone())
            .or_insert_with(|| Credential::new(caller.clone()));
        if entry.caller != caller || !entry.matches_session(current_session) {
            self.1.lock().remove(&caller.tab_id);
            *entry = Credential::new(caller);
        }
        entry.attest(current_session, attested);
        entry.token.clone()
    }

    fn identify(&self, token: &str) -> Option<TabCaller> {
        self.0.lock().values().find_map(|credential| {
            super::tokens::constant_time_eq(credential.token.as_bytes(), token.as_bytes())
                .then(|| credential.caller.clone())
        })
    }

    fn verify_session(&self, token: &str, current: Option<&str>, attested: bool) -> bool {
        let mut credentials = self.0.lock();
        let Some((tab_id, credential)) = credentials.iter_mut().find(|(_, credential)| {
            super::tokens::constant_time_eq(credential.token.as_bytes(), token.as_bytes())
        }) else {
            return false;
        };
        if !credential.matches_session(current) {
            let tab_id = tab_id.clone();
            credentials.remove(&tab_id);
            self.1.lock().remove(&tab_id);
            return false;
        }
        credential.attest(current, attested);
        true
    }

    fn session_changed(&self, tab_id: &str, next: Option<&str>) {
        let mut credentials = self.0.lock();
        if let Some(credential) = credentials.get_mut(tab_id) {
            if credential.session.is_some()
                || credential.unused_runtime_thread.is_some()
                || next.is_none()
            {
                credentials.remove(tab_id);
                self.1.lock().remove(tab_id);
            } else {
                credential.session = next.map(str::to_owned);
            }
        }
    }

    fn continue_in(&self, tab_id: &str, nonce: &str, next: &str) {
        if let Some(credential) = self
            .0
            .lock()
            .get_mut(tab_id)
            .filter(|credential| credential.caller.binding_nonce == nonce)
        {
            credential.unused_runtime_thread = None;
            credential.session = Some(next.to_owned());
        }
    }

    fn revoke_token(&self, token: &str) {
        let mut retired = Vec::new();
        self.0.lock().retain(|tab, credential| {
            let keep =
                !super::tokens::constant_time_eq(credential.token.as_bytes(), token.as_bytes());
            if !keep {
                retired.push(tab.clone());
            }
            keep
        });
        let mut handoffs = self.1.lock();
        for tab in retired {
            handoffs.remove(&tab);
        }
    }

    fn revoke(&self, tab_id: &str) {
        self.0.lock().remove(tab_id);
        self.1.lock().remove(tab_id);
    }

    fn revoke_all(&self) {
        let credentials = std::mem::take(&mut *self.0.lock());
        let handoffs = std::mem::take(&mut *self.1.lock());
        drop(credentials);
        drop(handoffs);
    }
}

impl super::ServiceContext {
    /// Holds mux then credential authority through a short non-reentrant publication.
    pub(crate) fn with_general_credential<T>(
        &self,
        caller: &TabCaller,
        token: &str,
        expected_session: Option<&str>,
        operation: impl FnOnce(&str) -> T,
    ) -> Result<T, ()> {
        let mux = self.mux.read();
        let tab = mux.get_tab(&caller.tab_id).ok_or(())?;
        let session = tab
            .agent_session_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .ok_or(())?;
        if caller.binding_nonce.is_empty()
            || tab.session_binding_nonce.as_deref() != Some(caller.binding_nonce.as_str())
            || tab.reported_session_binding_nonce.as_deref() != Some(caller.binding_nonce.as_str())
            || expected_session.is_some_and(|expected| expected != session)
            || !tab.protected
            || !super::general_agent::is_general_agent(tab)
            || tab.neighbor_authority.is_some()
            || tab.ownership.is_some()
            || tab.report_target_mesh_peer.is_some()
            || tab.exit_suspected_at.is_some()
        {
            return Err(());
        }
        let credentials = self.tab_credentials.0.lock();
        let credential = credentials.get(&caller.tab_id).ok_or(())?;
        if credential.caller != *caller
            || credential.session.as_deref() != Some(session)
            || !super::tokens::constant_time_eq(credential.token.as_bytes(), token.as_bytes())
        {
            return Err(());
        }
        Ok(operation(session))
    }

    pub(crate) fn start_unused_runtime_thread_credential(&self, caller: TabCaller, thread: &str) {
        let mut credentials = self.tab_credentials.0.lock();
        let mut credential = Credential::new(caller);
        credential.unused_runtime_thread = Some(thread.into());
        self.tab_credentials
            .1
            .lock()
            .remove(&credential.caller.tab_id);
        credentials.insert(credential.caller.tab_id.clone(), credential);
    }

    pub(crate) fn settle_unused_runtime_thread_credential(
        &self,
        tab: &crate::multiplexer::types::Tab,
        resumed_thread: Option<&str>,
    ) {
        if let Some(credential) = self.tab_credentials.0.lock().get_mut(&tab.id) {
            let thread = tab.agent_session_id.as_deref();
            if credential.unused_runtime_thread.is_some()
                && credential.unused_runtime_thread.as_deref() == thread
                && tab.session_binding_nonce.as_ref() == Some(&credential.caller.binding_nonce)
            {
                credential.unused_runtime_thread = None;
                credential.session = resumed_thread.map(str::to_owned);
            }
        }
    }

    pub(crate) fn runtime_credential_file(
        &self,
        tab_id: &str,
        nonce: &str,
    ) -> Result<String, String> {
        let token = {
            let credentials = self.tab_credentials.0.lock();
            let credential = credentials
                .get(tab_id)
                .filter(|credential| credential.caller.binding_nonce == nonce)
                .ok_or("Runtime credential unavailable")?;
            if let Some(file) = &credential.file {
                return Ok(file.path().to_string_lossy().into_owned());
            }
            credential.token.clone()
        };
        let file = CredentialFile(
            self.ext::<super::launch_credentials::Directory>()
                .file_path(codeterm_util::tab_launch::RUNTIME_FILE_PREFIX, ".json"),
        );
        let bytes = serde_json::to_vec(&codeterm_util::tab_launch::LaunchCredential {
            tab_id: tab_id.into(),
            binding_nonce: nonce.into(),
            token: token.clone(),
        })
        .map_err(|error| error.to_string())?;
        codeterm_util::tab_launch::write_new(file.path(), &bytes)
            .map_err(|error| format!("Runtime credential handoff failed: {error}"))?;
        let mux = self.mux.read();
        let tab = mux.get_tab(tab_id).ok_or("Runtime tab unavailable")?;
        if tab.session_binding_nonce.as_deref() != Some(nonce) {
            return Err("Runtime launch changed before credential handoff".into());
        }
        let mut credentials = self.tab_credentials.0.lock();
        let credential = credentials
            .get_mut(tab_id)
            .ok_or("Runtime credential unavailable")?;
        if credential.caller.binding_nonce != nonce || credential.token != token {
            return Err("Runtime credential belongs to another launch".into());
        }
        if credential.file.is_none() {
            credential.file = Some(file);
        }
        credential
            .file
            .as_ref()
            .map(|file| file.path().to_string_lossy().into_owned())
            .ok_or_else(|| "Runtime credential file unavailable".into())
    }

    pub(crate) fn retain_launch_credential_file(
        &self,
        tab_id: &str,
        nonce: &str,
        pty_id: &str,
        file: CredentialFile,
    ) -> Result<(), String> {
        let mut handoffs = self.tab_credentials.1.lock();
        match handoffs.entry(tab_id.into()) {
            std::collections::hash_map::Entry::Occupied(_) => {
                Err("launch already has an uncertain credential handoff".into())
            }
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(CredentialHandoff {
                    nonce: nonce.into(),
                    pty_id: pty_id.into(),
                    _file: file,
                });
                Ok(())
            }
        }
    }

    pub(crate) fn retire_launch_credential_file(&self, tab_id: &str) {
        self.tab_credentials.1.lock().remove(tab_id);
    }

    pub(crate) fn finish_launch_credential_file(&self, tab_id: &str, pty_id: &str, nonce: &str) {
        let mut handoffs = self.tab_credentials.1.lock();
        if handoffs
            .get(tab_id)
            .is_some_and(|handoff| handoff.nonce == nonce && handoff.pty_id == pty_id)
        {
            handoffs.remove(tab_id);
        }
    }

    pub fn authenticate_local_credential(&self, token: &str) -> Result<Option<TabCaller>, String> {
        if token.is_empty() {
            return Err("A local API credential is required".into());
        }
        if let Some(caller) = self.identify_tab_credential(token) {
            return Ok(Some(caller));
        }
        if self
            .ext::<crate::config::ConfigState>()
            .lock()
            .api
            .token
            .as_ref()
            .is_some_and(|expected| {
                !expected.is_empty()
                    && super::tokens::constant_time_eq(expected.as_bytes(), token.as_bytes())
            })
        {
            return Ok(None);
        }
        Err("Invalid or revoked local API credential".into())
    }

    pub fn bind_local_rpc(
        &self,
        token: &str,
        method: &str,
        params: &mut Option<serde_json::Value>,
    ) -> Result<(), String> {
        if method == "agent.acp" {
            super::agent_runtime::acp_profiles::authorize(self, token)?;
        }
        match self.authenticate_local_credential(token)? {
            Some(caller) => {
                self.neighbors()
                    .authorize_neighbor_secret_rpc(&caller, method, params.as_ref())?;
                if matches!(method, "mem.worker.report" | "mem.worker.progress") {
                    let worker_id = params
                        .as_ref()
                        .and_then(|body| body.get("id"))
                        .and_then(serde_json::Value::as_str)
                        .ok_or("Worker id is required")?;
                    if !self
                        .workers
                        .get(worker_id)
                        .is_some_and(|worker| worker.tab_id == caller.tab_id)
                    {
                        return Err("Worker reports require the owning tab credential".into());
                    }
                }
                caller.bind_rpc(method, params)?;
                if method.starts_with("model_provider.") {
                    let attested = self.mux.read().get_tab(&caller.tab_id).is_some_and(|tab| {
                        tab.agent_session_id.is_some()
                            && tab
                                .agent_type
                                .as_deref()
                                .is_some_and(|id| self.agent_registry.provider_arc(id).is_some())
                            && tab.neighbor_authority.is_none()
                            && tab.session_binding_nonce.as_deref()
                                == Some(caller.binding_nonce.as_str())
                            && tab.reported_session_binding_nonce.as_deref()
                                == Some(caller.binding_nonce.as_str())
                    });
                    if !attested || !self.effective_full_access(&caller.tab_id) {
                        return Err("Model provider management requires an authenticated full-access local agent".into());
                    }
                    let body = params
                        .as_mut()
                        .and_then(serde_json::Value::as_object_mut)
                        .ok_or("RPC params must be an object")?;
                    let permitted = matches!(
                        method,
                        "model_provider.list"
                            | "model_provider.test"
                            | "model_provider.add_no_auth"
                    ) || (method == "model_provider.discover"
                        && body.get("value").is_none_or(serde_json::Value::is_null)
                        && body
                            .get("source_secret")
                            .is_none_or(serde_json::Value::is_null));
                    if !permitted {
                        return Err(
                            "This model provider operation requires the local owner credential"
                                .into(),
                        );
                    }
                    body.remove("caller_tab_id");
                    body.remove("session_binding_nonce");
                }
                let session = self
                    .mux
                    .read()
                    .get_tab(&caller.tab_id)
                    .and_then(|tab| tab.agent_session_id.clone());
                let body = params
                    .as_mut()
                    .and_then(serde_json::Value::as_object_mut)
                    .ok_or("RPC params must be an object")?;
                if let Some(claim) = body
                    .get("caller_session_id")
                    .filter(|value| !value.is_null())
                {
                    if claim.as_str() != session.as_deref() {
                        return Err("Caller session does not match its credential".into());
                    }
                }
                for field in ["from", "owner"] {
                    if field == "owner" && method != "plan.create" {
                        continue;
                    }
                    if field == "from" && body.get(field).is_some_and(serde_json::Value::is_string)
                    {
                        continue;
                    }
                    let selected = body.get(field).filter(|value| !value.is_null());
                    let derive_missing = if field == "owner" {
                        method == "plan.create"
                    } else {
                        matches!(
                            method,
                            "plan.milestone.add"
                                | "plan.stride.add"
                                | "plan.handoff.create"
                                | "plan.pause"
                                | "plan.retrospective"
                                | "plan.groups.close"
                        )
                    };
                    if selected.is_some() || derive_missing {
                        if let Some(selected) = selected {
                            let selected: crate::plan::AgentRef =
                                serde_json::from_value(selected.clone())
                                    .map_err(|_| "Invalid actor reference")?;
                            caller.validate_claim(selected.tab_id.as_deref())?;
                        }
                        let title = self
                            .mux
                            .read()
                            .get_tab(&caller.tab_id)
                            .map(|tab| tab.title.clone())
                            .ok_or("Caller tab has closed")?;
                        let actor = crate::plan::AgentRef {
                            tab_id: Some(caller.tab_id.clone()),
                            session_id: session.clone(),
                            title: Some(title),
                        };
                        body.insert(
                            field.into(),
                            serde_json::to_value(actor).map_err(|error| error.to_string())?,
                        );
                    }
                }
                if method == "plan.batch" {
                    if let Some(ops) = body
                        .get_mut("ops")
                        .and_then(serde_json::Value::as_array_mut)
                    {
                        for op in ops {
                            if matches!(
                                op.get("op").and_then(serde_json::Value::as_str),
                                Some("add_milestone" | "add_handoff")
                            ) {
                                if let Some(selected) =
                                    op.get("from").filter(|value| !value.is_null())
                                {
                                    let selected: crate::plan::AgentRef =
                                        serde_json::from_value(selected.clone())
                                            .map_err(|_| "Invalid batch actor reference")?;
                                    caller.validate_claim(selected.tab_id.as_deref())?;
                                }
                                let actor = crate::plan::AgentRef {
                                    tab_id: Some(caller.tab_id.clone()),
                                    session_id: session.clone(),
                                    title: None,
                                };
                                op["from"] = serde_json::to_value(actor)
                                    .map_err(|error| error.to_string())?;
                            }
                        }
                    }
                }
                if let Some(session) =
                    session.filter(|_| matches!(method, "agent.report" | "agent.ack"))
                {
                    body.insert("caller_session_id".into(), session.into());
                }
            }
            None => {
                if params
                    .as_ref()
                    .and_then(serde_json::Value::as_object)
                    .is_some_and(|body| {
                        [
                            "caller_tab_id",
                            "source_tab",
                            "creator_tab_id",
                            "spawned_by_tab_id",
                            "asked_by_tab_id",
                            "answered_by_tab_id",
                        ]
                        .iter()
                        .any(|field| body.get(*field).is_some_and(|value| !value.is_null()))
                    })
                {
                    return Err("Tab caller claims require a tab credential".into());
                }
                if matches!(method, "agent.ack" | "agent.report" | "agent.startup_ack") {
                    return Err(
                        "Agent acknowledgements and reports require a tab credential".into(),
                    );
                }
            }
        }
        if method == "api.request" {
            let body = params
                .as_mut()
                .and_then(serde_json::Value::as_object_mut)
                .ok_or("RPC params must be an object")?;
            body.insert("authenticated_api_credential".into(), token.into());
        }
        Ok(())
    }

    pub fn mint_tab_credential(&self, tab_id: &str, expected_nonce: &str) -> Option<String> {
        let mux = self.mux.read();
        let tab = mux.get_tab(tab_id)?;
        let binding_nonce = tab
            .session_binding_nonce
            .as_ref()
            .filter(|nonce| !nonce.is_empty())?;
        if binding_nonce.as_str() != expected_nonce {
            return None;
        }
        Some(self.tab_credentials.mint(
            TabCaller {
                tab_id: tab.id.clone(),
                binding_nonce: binding_nonce.clone(),
            },
            tab.agent_session_id.as_deref(),
            tab.reported_session_binding_nonce.as_deref() == Some(binding_nonce.as_str()),
        ))
    }

    pub fn identify_tab_credential(&self, token: &str) -> Option<TabCaller> {
        let caller = self.tab_credentials.identify(token)?;
        let mux = self.mux.read();
        let Some(tab) = mux.get_tab(&caller.tab_id) else {
            self.tab_credentials.revoke_token(token);
            return None;
        };
        let current_launch =
            tab.session_binding_nonce.as_deref() == Some(caller.binding_nonce.as_str());
        let attested =
            tab.reported_session_binding_nonce.as_deref() == Some(caller.binding_nonce.as_str());
        if !current_launch {
            self.tab_credentials.revoke_token(token);
            return None;
        }
        (self
            .tab_credentials
            .verify_session(token, tab.agent_session_id.as_deref(), attested))
        .then_some(caller)
    }

    pub(crate) fn tab_credential_session_changed(&self, tab_id: &str, next: Option<&str>) {
        self.tab_credentials.session_changed(tab_id, next);
    }

    /// The same process went on in a new conversation, so its credential keeps working there.
    pub(crate) fn continue_tab_credential(&self, tab_id: &str, nonce: &str, next: &str) {
        self.tab_credentials.continue_in(tab_id, nonce, next);
    }

    pub fn revoke_tab_credential(&self, tab_id: &str) {
        self.tab_credentials.revoke(tab_id);
    }

    pub fn revoke_all_tab_credentials(&self) {
        self.tab_credentials.revoke_all();
    }
}

#[cfg(test)]
pub mod tests;
