//! `JsAgentCommandHandler` — adapts a JS `onAgentCommand` export to the core
//! [`AgentCommandProvider`](crate::agent_commands::AgentCommandProvider) trait via
//! synchronous `call_json`. Surface: `onAgentCommand({ sessionId, verb, args, body? }) -> { result } | { error }`.

use std::sync::Arc;

use serde::Deserialize;
use serde_json::json;

use super::vm::{call_json, PluginVm};
use crate::agent_commands::AgentCommandProvider;
use crate::agent_verbs::AgentVerbCatalog;

pub struct JsAgentCommandHandler {
    vm: Arc<PluginVm>,
    id: String,
    /// The `agent_commands` grant, stamped from the manifest at registration.
    granted: bool,
    catalog: Option<AgentVerbCatalog>,
    read_only_verbs: Vec<String>,
}

impl JsAgentCommandHandler {
    pub fn new(vm: Arc<PluginVm>, id: impl Into<String>, granted: bool) -> Self {
        Self {
            vm,
            id: id.into(),
            granted,
            catalog: None,
            read_only_verbs: Vec::new(),
        }
    }

    pub fn with_catalog(mut self, catalog: AgentVerbCatalog) -> Self {
        self.vm.configure_connection(&catalog);
        self.catalog = Some(catalog);
        self
    }

    pub fn with_read_only_verbs(mut self, verbs: Vec<String>) -> Self {
        self.read_only_verbs = verbs;
        self
    }

    fn command_error(&self, verb: &str, error: super::vm::VmError) -> String {
        let reason = if matches!(error, super::vm::VmError::IoUnconfirmed)
            && self.read_only_verbs.iter().any(|name| name == verb)
        {
            "read-only command result unavailable after host I/O interruption".to_string()
        } else {
            error.to_string()
        };
        format!(
            "plugin {} onAgentCommand {verb} failed: {reason}",
            self.vm.plugin_id()
        )
    }
}

pub fn catalog_from_manifest(manifest: &super::PluginManifest, core: bool) -> AgentVerbCatalog {
    AgentVerbCatalog::compose(
        &manifest.id,
        &manifest.display_name,
        manifest.description.as_deref(),
        &manifest.agent_verbs,
        manifest.config_help.as_deref(),
        &manifest.agent_keywords,
    )
    .with_guide(agent_guide_from_manifest(manifest))
    .with_prompt_line(core, manifest.agent_prompt_line.clone())
}

fn agent_guide_from_manifest(manifest: &super::PluginManifest) -> Option<String> {
    let relative = manifest.agent_guide.as_deref()?;
    let bundle_dir = manifest.source_path.as_deref()?.parent()?;
    match codeterm_util::plugin_agent_guide::load_agent_guide(bundle_dir, relative) {
        Ok(guide) => Some(guide.text),
        Err(error) => {
            log::warn!("[plugin] {}: {error}", manifest.id);
            None
        }
    }
}

#[derive(serde::Serialize, ts_rs::TS)]
#[serde(rename_all = "camelCase")]
struct AgentCommandCtx<'a> {
    session_id: &'a str,
    verb: &'a str,
    args: &'a [String],
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    body: Option<&'a str>,
}

#[derive(Deserialize, ts_rs::TS)]
struct AgentCommandOut {
    #[serde(default)]
    result: Option<String>,
    #[serde(default)]
    error: Option<String>,
    #[serde(default, rename = "catalogueChanged")]
    catalogue_changed: bool,
}

impl AgentCommandProvider for JsAgentCommandHandler {
    fn id(&self) -> &str {
        &self.id
    }

    fn granted(&self) -> bool {
        self.granted
    }

    fn catalog(&self) -> Option<AgentVerbCatalog> {
        self.catalog.clone().map(|mut catalog| {
            catalog.connection_state = self.vm.connection_state();
            catalog
        })
    }

    fn is_read_only_verb(&self, verb: &str) -> bool {
        self.read_only_verbs.iter().any(|name| name == verb)
    }

    fn on_agent_command(
        &self,
        session_id: &str,
        verb: &str,
        args: &[String],
        body: Option<&str>,
    ) -> Result<crate::agent_commands::AgentCommandResult, String> {
        if matches!(verb, "help" | "--help" | "-h") {
            if let Some(catalog) = &self.catalog {
                return Ok(crate::agent_commands::AgentCommandResult {
                    result: format!(
                        "{}\n\n{}\n\n{}",
                        catalog.invocation(),
                        catalog.verbs.join("\n"),
                        catalog.guide.as_deref().unwrap_or("")
                    ),
                    catalogue_changed: false,
                });
            }
        }
        let ctx = json!(AgentCommandCtx {
            session_id,
            verb,
            args,
            body
        });
        let _caller = super::host_surface::AgentCallerScope::enter(session_id);
        match call_json::<AgentCommandOut>(&self.vm, "onAgentCommand", &[ctx]) {
            Ok(out) => {
                self.vm.observe_connection(
                    verb,
                    &json!({
                        "result": out.result,
                        "error": out.error,
                    }),
                );
                if let Some(e) = out.error {
                    Err(self.catalog.as_ref().map_or_else(
                        || e.clone(),
                        |catalog| crate::plugin_connection::actionable_refusal(catalog, &e),
                    ))
                } else {
                    Ok(crate::agent_commands::AgentCommandResult {
                        result: out.result.unwrap_or_default(),
                        catalogue_changed: out.catalogue_changed,
                    })
                }
            }
            Err(super::vm::VmError::AsyncJobTimedOut) => Err(format!(
                "plugin {} onAgentCommand {verb} exceeded its {} ms call deadline",
                self.vm.plugin_id(),
                super::host_exec::wait_bound(self.vm.plugin_id()).as_millis()
            )),
            Err(e) => Err(self.command_error(verb, e)),
        }
    }
}

#[cfg(test)]
mod tests;

pub(super) fn export_protocol_contracts(
    config: &ts_rs::Config,
) -> Result<(), Box<dyn std::error::Error>> {
    use ts_rs::TS;
    AgentCommandOut::export_all(config)?;
    AgentCommandCtx::export_all(config)?;
    Ok(())
}
