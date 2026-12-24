//! Which provider sessions a tab is or was bound to, as KPI usage bindings. Live ingest
//! follows a settled turn of the current session only; bindings let every session the
//! tab ever held (archived epochs, sessions bound late, closed tabs) be read exactly once.

use std::collections::HashMap;

use super::ServiceContext;
use crate::agent::kpi::{KpiAttribution, UsageSource};
use crate::agent::kpi_ledger::{
    KpiEventInput, KpiEventKind, UsageAuditReport, UsageBinding, UsageRebuildOutcome,
};
use crate::session::lifecycle::{JournalRecord, LifecycleTransition};
use codeterm_plugin::token_usage::UsageAccounting;

impl ServiceContext {
    /// The tab's current session and its archived epochs. Sessions of the attributed
    /// provider carry the live identity; another provider's earlier session keeps the one
    /// recorded while it was current.
    pub(crate) fn tab_usage_bindings(&self, attribution: &KpiAttribution) -> Vec<UsageBinding> {
        let tab_id = attribution.tab_id.as_str();
        let (agent_type, cwd, current, archives) = {
            let mux = self.mux.read();
            let Some(tab) = mux.get_tab(tab_id) else {
                return Vec::new();
            };
            (
                tab.agent_type.clone(),
                tab.cwd.clone().unwrap_or_default(),
                tab.agent_session_id.clone(),
                tab.context_epoch_archives
                    .iter()
                    .map(|archive| {
                        (
                            archive.provider.clone(),
                            archive.cwd.clone(),
                            archive.session_id.clone(),
                        )
                    })
                    .collect::<Vec<_>>(),
            )
        };
        let identity = attribution.event_at(
            KpiEventKind::TokenUsage,
            0,
            crate::agent::kpi::attribution::now_epoch_secs(),
        );
        let recorded = self.recorded_binding_sources();
        let mut bindings = Vec::new();
        for (provider, cwd, session) in archives {
            let identity = (provider == attribution.provider).then(|| identity.clone());
            bindings.extend(self.resolved_or_recorded(
                &recorded,
                tab_id,
                &provider,
                &cwd,
                &session,
                identity.as_ref(),
            ));
        }
        // The current session is always resolved again: it may have grown new sources.
        if let (Some(provider), Some(session)) = (agent_type, current) {
            let identity = (provider == attribution.provider).then_some(&identity);
            bindings
                .extend(self.session_usage_bindings(tab_id, &provider, &cwd, &session, identity));
        }
        bindings
    }

    /// Source keys already recorded per `(provider, session)`.
    fn recorded_binding_sources(&self) -> HashMap<(String, String), Vec<String>> {
        let mut recorded: HashMap<(String, String), Vec<String>> = HashMap::new();
        let Some(ledger) = self.kpi.ledger() else {
            return recorded;
        };
        match ledger.usage_bindings(None) {
            Ok(bindings) => {
                for binding in bindings {
                    recorded
                        .entry((binding.provider, binding.session_id))
                        .or_default()
                        .push(binding.source_key);
                }
            }
            Err(error) => log::warn!("[kpi] usage bindings unreadable: {error}"),
        }
        recorded
    }

    /// A finished session's sources do not move, so a recorded binding is reused instead
    /// of locating its transcript again.
    fn resolved_or_recorded(
        &self,
        recorded: &HashMap<(String, String), Vec<String>>,
        tab_id: &str,
        provider_id: &str,
        cwd: &str,
        session_id: &str,
        identity: Option<&KpiEventInput>,
    ) -> Vec<UsageBinding> {
        match recorded.get(&(provider_id.to_string(), session_id.to_string())) {
            Some(keys) => keys
                .iter()
                .map(|source_key| UsageBinding {
                    source_key: source_key.clone(),
                    provider: provider_id.to_string(),
                    session_id: session_id.to_string(),
                    tab_id: tab_id.to_string(),
                    identity: identity.cloned(),
                })
                .collect(),
            None => self.session_usage_bindings(tab_id, provider_id, cwd, session_id, identity),
        }
    }

    /// One binding per usage source the provider names for the session; none when its
    /// usage is not transcript-accounted or no source exists yet.
    fn session_usage_bindings(
        &self,
        tab_id: &str,
        provider_id: &str,
        cwd: &str,
        session_id: &str,
        identity: Option<&KpiEventInput>,
    ) -> Vec<UsageBinding> {
        let runtime_context = super::agent_runtime::engine::for_tab(tab_id)
            .filter(|session| session.provider == provider_id)
            .map(|session| session.context.lock().clone())
            .filter(|context| context.thread_id.as_deref() == Some(session_id));
        let sources = self
            .agent_registry
            .with_provider(provider_id, |provider| {
                let accounting = match &runtime_context {
                    Some(context) => provider.runtime_usage_accounting(context),
                    None => provider.usage_accounting(),
                };
                if accounting != UsageAccounting::Transcript {
                    return Vec::new();
                }
                let mut sources = provider.usage_sources(cwd, session_id);
                // A cwd-derived lookup misses a closed tab (the journal has no cwd) and a
                // session file that did not exist at the previous settle. The provider's
                // id lookup is the source of truth once the file is on disk.
                if sources.is_empty() {
                    if let Some(path) = provider
                        .session_file_path(cwd, session_id)
                        .filter(|path| path.is_file())
                        .or_else(|| {
                            provider
                                .find_session(session_id)
                                .filter(|session| session.session_id == session_id)
                                .map(|session| std::path::PathBuf::from(session.file_path))
                                .filter(|path| path.is_file())
                        })
                    {
                        sources.push(codeterm_plugin::provider::UsageSourceSpec::file(path));
                    }
                }
                sources
            })
            .unwrap_or_default();
        if sources.is_empty() {
            log::debug!(
                "[kpi] tab {tab_id}: provider {provider_id} names no usage source for {session_id}"
            );
        }
        sources
            .into_iter()
            .map(|source| UsageBinding {
                source_key: UsageSource {
                    path: source.path,
                    session_id: source.session_id,
                }
                .key(),
                provider: provider_id.to_string(),
                session_id: session_id.to_string(),
                tab_id: tab_id.to_string(),
                identity: identity.cloned(),
            })
            .collect()
    }

    /// Every session the lifecycle journal saw bound to any tab, open or closed. The
    /// identity is left to the ledger: a live tab's next pass stores its own.
    fn journal_usage_bindings(&self) -> Vec<UsageBinding> {
        let recorded = self.recorded_binding_sources();
        let load = self.lifecycle_journal.load();
        let mut providers = std::collections::HashMap::new();
        let mut sessions = std::collections::BTreeSet::new();
        for record in &load.records {
            match record {
                JournalRecord::Transition { entry } => match &entry.transition {
                    LifecycleTransition::ProviderIdentityCommitted { provider } => {
                        providers.insert(
                            (entry.key.tab_id.clone(), entry.key.operation_id.clone()),
                            provider.clone(),
                        );
                    }
                    LifecycleTransition::SessionBound { session_id, .. } => {
                        if let Some(provider) = providers
                            .get(&(entry.key.tab_id.clone(), entry.key.operation_id.clone()))
                        {
                            sessions.insert((
                                entry.key.tab_id.clone(),
                                provider.clone(),
                                session_id.clone(),
                            ));
                        }
                    }
                    _ => {}
                },
                JournalRecord::Checkpoint { checkpoint } => {
                    sessions.insert((
                        checkpoint.key.tab_id.clone(),
                        checkpoint.authority.provider.clone(),
                        checkpoint.authority.session_id.clone(),
                    ));
                }
            }
        }
        sessions
            .into_iter()
            .filter(|(_, provider, session)| !provider.is_empty() && !session.is_empty())
            .flat_map(|(tab_id, provider, session)| {
                self.resolved_or_recorded(&recorded, &tab_id, &provider, "", &session, None)
            })
            .collect()
    }

    /// Live tabs with their identity, then every journaled binding.
    fn known_usage_bindings(&self) -> Vec<UsageBinding> {
        let tabs: Vec<String> = {
            let mux = self.mux.read();
            mux.all_tabs()
                .filter(|tab| tab.agent_type.is_some())
                .map(|tab| tab.id.clone())
                .collect()
        };
        let mut bindings = Vec::new();
        for tab_id in tabs {
            let Ok(mut attribution) = self.kpi_attribution(&tab_id) else {
                continue;
            };
            attribution.mark_quota_stamped();
            attribution.duration_ms = None;
            bindings.extend(self.tab_usage_bindings(&attribution));
        }
        bindings.extend(self.journal_usage_bindings());
        self.attribute_background_sessions(&mut bindings);
        bindings
    }

    /// Cron history claims a session by `session_id` or `tab_id` and charges it as
    /// role `Cron`. A transcript whose cwd is under this instance's `<data_dir>/workers`
    /// or `<data_dir>/general` and that nobody claimed is an `unbound_background` reject.
    /// Enumeration stays on this list, which only startup catch-up, rebuild, and audit read.
    fn attribute_background_sessions(&self, bindings: &mut Vec<UsageBinding>) {
        use crate::agent::kpi::background::{
            background_data_roots, classify_background_session, cron_claim_for_roleless,
            cron_identity, BackgroundSession,
        };
        let claims = self.cron_run_claims();
        let roots = background_data_roots(self.data_dir());
        for binding in bindings.iter_mut() {
            let role = binding
                .identity
                .as_ref()
                .and_then(|identity| identity.role.as_deref());
            let Some(claim) = cron_claim_for_roleless(
                role,
                &binding.session_id,
                Some(binding.tab_id.as_str()),
                &claims,
            ) else {
                continue;
            };
            if binding.tab_id.is_empty() {
                if let Some(tab) = claim.tab_id.clone() {
                    binding.tab_id = tab;
                }
            }
            let claim =
                self.claim_with_transcript_identity(claim, &binding.provider, &binding.session_id);
            binding.identity = Some(cron_identity(&claim, binding.identity.as_ref()));
        }
        let bound: std::collections::BTreeSet<(String, String)> = bindings
            .iter()
            .map(|binding| (binding.provider.clone(), binding.session_id.clone()))
            .collect();
        for provider_id in self.agent_registry.provider_ids() {
            let Some(sessions) = self.agent_registry.with_provider(&provider_id, |provider| {
                if provider.usage_accounting() != UsageAccounting::Transcript {
                    return Vec::new();
                }
                provider.enumerate_sessions()
            }) else {
                continue;
            };
            for session in sessions {
                if bound.contains(&(provider_id.clone(), session.session_id.clone())) {
                    continue;
                }
                let class = classify_background_session(
                    &session.session_id,
                    None,
                    session.project_path.as_deref(),
                    &claims,
                    &roots,
                );
                let Some(class) = class else {
                    continue;
                };
                let path = std::path::PathBuf::from(&session.file_path);
                if !path.is_file() {
                    continue;
                }
                let (tab_id, identity) = match class {
                    BackgroundSession::Cron(claim) => {
                        let claim = self.claim_with_transcript_identity(
                            &claim,
                            &provider_id,
                            &session.session_id,
                        );
                        (
                            claim.tab_id.clone().unwrap_or_default(),
                            Some(cron_identity(&claim, None)),
                        )
                    }
                    BackgroundSession::Unbound => (String::new(), None),
                };
                bindings.push(UsageBinding {
                    source_key: UsageSource::new(path).key(),
                    provider: provider_id.clone(),
                    session_id: session.session_id,
                    tab_id,
                    identity,
                });
            }
        }
    }

    /// Live ingest stamps a cron tab the same way a rebuild does: a missing role
    /// takes the run's Cron identity, and a reported role stays as it is.
    pub(super) fn stamp_roleless_cron(
        &self,
        attribution: &mut KpiAttribution,
        session_id: Option<&str>,
    ) {
        use crate::agent::kpi::background::{cron_claim_for_roleless, cron_identity};
        let claims = self.cron_run_claims();
        let Some(claim) = cron_claim_for_roleless(
            attribution.role,
            session_id.unwrap_or(""),
            Some(attribution.tab_id.as_str()),
            &claims,
        ) else {
            return;
        };
        let prior = attribution.event_at(
            KpiEventKind::TokenUsage,
            0,
            crate::agent::kpi::attribution::now_epoch_secs(),
        );
        let claim = self.claim_with_transcript_identity(
            claim,
            &prior.provider,
            session_id.unwrap_or_default(),
        );
        let identity = cron_identity(&claim, Some(&prior));
        let tab_id = attribution.tab_id.clone();
        *attribution = KpiAttribution::from_identity(&identity);
        attribution.tab_id = tab_id;
        attribution.provider = prior.provider;
        attribution.mark_quota_stamped();
        attribution.duration_ms = None;
    }

    /// A cron job that recorded no model or effort is charged what its own transcript shows,
    /// read by the provider the way the tab path reads a live session.
    fn claim_with_transcript_identity(
        &self,
        claim: &crate::agent::kpi::background::CronRunClaim,
        provider_id: &str,
        session_id: &str,
    ) -> crate::agent::kpi::background::CronRunClaim {
        let mut claim = claim.clone();
        if session_id.is_empty() || (claim.model.is_some() && claim.effort.is_some()) {
            return claim;
        }
        let (model, effort) = self
            .agent_registry
            .with_provider(provider_id, |provider| {
                let cwd = provider
                    .find_session(session_id)
                    .and_then(|session| session.project_path)
                    .unwrap_or_default();
                (
                    provider.detect_session_model(&cwd, session_id),
                    provider.detect_session_reasoning_effort(&cwd, session_id),
                )
            })
            .unwrap_or_default();
        claim.model = claim.model.or(model);
        claim.effort = claim.effort.or(effort);
        claim
    }

    fn cron_run_claims(&self) -> Vec<crate::agent::kpi::background::CronRunClaim> {
        use crate::agent::kpi::background::CronRunClaim;
        let Some(cron) = self.extensions.try_get::<crate::CronState>() else {
            return Vec::new();
        };
        let store = cron.lock();
        let mut claims = Vec::new();
        for job in store.list() {
            for run in store.get_history(&job.id) {
                if run.session_id.is_none() && run.tab_id.is_none() {
                    continue;
                }
                claims.push(CronRunClaim {
                    run_id: run.run_id.clone(),
                    started_at: run.started_at,
                    session_id: run.session_id.clone(),
                    tab_id: run.tab_id.clone(),
                    workspace_id: job.workspace_id.clone(),
                    team_id: job.team_id.clone(),
                    model: job.model.clone(),
                    effort: job.reasoning_effort.clone(),
                    provider: run.provider.clone().or_else(|| Some(job.agent.clone())),
                });
            }
        }
        claims
    }

    /// After restore: records every known binding and reads each through its end, so
    /// usage a disabled recorder or a refused hook left unread is recovered.
    pub fn catch_up_kpi_usage(&self) {
        if !self.kpi.is_enabled() {
            return;
        }
        self.kpi.set_provider_registry(self.agent_registry.clone());
        self.kpi.register_bindings(self.known_usage_bindings());
        self.kpi.request_catch_up();
    }

    /// Idempotent: records every known binding, then replays all sources from zero.
    pub fn rebuild_kpi_usage(&self) -> Result<UsageRebuildOutcome, String> {
        if !self.kpi.is_enabled() {
            return Err("kpi ledger is not recording".to_string());
        }
        self.kpi.set_provider_registry(self.agent_registry.clone());
        self.kpi.register_bindings(self.known_usage_bindings());
        self.kpi.rebuild_usage()
    }

    /// Read-only: known bindings are counted, never recorded.
    pub fn audit_kpi_usage(&self) -> Result<UsageAuditReport, String> {
        self.kpi.set_provider_registry(self.agent_registry.clone());
        self.kpi.usage_audit(self.known_usage_bindings())
    }
}
