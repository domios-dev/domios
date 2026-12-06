use std::sync::Arc;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use serde_json::Value;

use super::manifest::PluginManifest;
use super::vm::{call_json_async_until, has_method, PluginVm, VmError};
use crate::converter::ConversionCancellation;
use crate::titlebar_tray::{
    normalize_refresh_ms, sanitize_optional_text, sanitize_snapshot, validate_action_args,
    TitlebarTrayMeta, TitlebarTrayProvider, TrayError, TrayStatusSnapshot, MAX_TRAY_ICON_CHARS,
    MAX_TRAY_LABEL_CHARS, TRAY_ACTION_TIMEOUT, TRAY_STATUS_TIMEOUT,
};

pub struct JsTitlebarTrayProvider {
    vm: Arc<PluginVm>,
    meta: TitlebarTrayMeta,
    status_timeout: Duration,
    action_timeout: Duration,
}

impl JsTitlebarTrayProvider {
    pub fn from_manifest(vm: Arc<PluginVm>, manifest: &PluginManifest) -> Self {
        let cap = &manifest.capabilities.titlebar_tray;
        let meta = TitlebarTrayMeta {
            plugin_id: manifest.id.clone(),
            display_name: manifest.display_name.clone(),
            icon: sanitize_optional_text(cap.icon.as_deref(), MAX_TRAY_ICON_CHARS),
            icon_svg: manifest.icon_svg.clone(),
            icon_color: manifest.icon_color.clone(),
            label: sanitize_optional_text(cap.label.as_deref(), MAX_TRAY_LABEL_CHARS),
            refresh_ms: normalize_refresh_ms(cap.refresh_ms),
        };
        Self::new(vm, meta)
    }

    pub fn new(vm: Arc<PluginVm>, meta: TitlebarTrayMeta) -> Self {
        Self {
            vm,
            meta,
            status_timeout: TRAY_STATUS_TIMEOUT,
            action_timeout: TRAY_ACTION_TIMEOUT,
        }
    }

    #[cfg(test)]
    pub(crate) fn with_timeouts(
        mut self,
        status_timeout: Duration,
        action_timeout: Duration,
    ) -> Self {
        self.status_timeout = status_timeout;
        self.action_timeout = action_timeout;
        self
    }

    async fn call_bounded(
        &self,
        method: &'static str,
        args: Vec<Value>,
        timeout: Duration,
    ) -> Result<Value, TrayError> {
        let interrupt = (ConversionCancellation::default(), Instant::now() + timeout);
        call_json_async_until::<Value>(self.vm.clone(), method, args, interrupt)
            .await
            .map_err(map_vm_error)
    }
}

fn map_vm_error(error: VmError) -> TrayError {
    match error {
        VmError::AsyncJobTimedOut | VmError::CallCancelled | VmError::IoUnconfirmed => {
            TrayError::TimedOut
        }
        VmError::MissingFunction(name) if name == "trayAction" => TrayError::ActionUnsupported,
        other => TrayError::Execution(other.to_string()),
    }
}

fn extract_action_error(value: &Value) -> Option<String> {
    let obj = value.as_object()?;
    if obj.get("ok").and_then(Value::as_bool) == Some(false) {
        return Some(
            obj.get("error")
                .and_then(Value::as_str)
                .filter(|msg| !msg.trim().is_empty())
                .unwrap_or("tray action refused")
                .to_owned(),
        );
    }
    obj.get("error")
        .and_then(Value::as_str)
        .filter(|msg| !msg.trim().is_empty())
        .map(str::to_owned)
}

#[async_trait]
impl TitlebarTrayProvider for JsTitlebarTrayProvider {
    fn id(&self) -> &str {
        &self.meta.plugin_id
    }

    fn meta(&self) -> TitlebarTrayMeta {
        self.meta.clone()
    }

    async fn status(&self) -> Result<TrayStatusSnapshot, TrayError> {
        if !has_method(&self.vm, "trayStatus") {
            return Ok(TrayStatusSnapshot::default_for_meta(&self.meta));
        }
        let raw = self
            .call_bounded("trayStatus", Vec::new(), self.status_timeout)
            .await?;
        sanitize_snapshot(raw)
    }

    async fn action(
        &self,
        action_id: &str,
        item_id: Option<&str>,
    ) -> Result<TrayStatusSnapshot, TrayError> {
        let (action_id, item_id) = validate_action_args(action_id, item_id)?;
        if !has_method(&self.vm, "trayAction") {
            return Err(TrayError::ActionUnsupported);
        }
        let mut args = vec![Value::String(action_id)];
        if let Some(item_id) = item_id {
            args.push(Value::String(item_id));
        }
        let raw = self
            .call_bounded("trayAction", args, self.action_timeout)
            .await?;
        if let Some(error) = extract_action_error(&raw) {
            return Err(TrayError::Execution(error));
        }
        let is_bare_ack = raw.is_null()
            || raw.as_object().is_some_and(|obj| {
                obj.len() == 1 && obj.get("ok").and_then(Value::as_bool) == Some(true)
            });
        if !is_bare_ack && raw.is_object() {
            return sanitize_snapshot(raw);
        }
        if has_method(&self.vm, "trayStatus") {
            return self.status().await;
        }
        Ok(TrayStatusSnapshot::default_for_meta(&self.meta))
    }
}

pub(super) fn export_protocol_contracts(
    config: &ts_rs::Config,
) -> Result<(), Box<dyn std::error::Error>> {
    crate::titlebar_tray::export_protocol_contracts(config)
}

#[cfg(test)]
mod tests;
