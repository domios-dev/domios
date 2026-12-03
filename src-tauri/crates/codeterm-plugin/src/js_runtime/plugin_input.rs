use std::sync::Arc;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::json;

use crate::plugin_input::{
    scrub_sensitive, PluginInputConsumer, PluginInputDeliveryOutcome, PluginInputKind,
    PluginInputRefusalCode, PluginInputSlotDecl, PluginInputTrust, SensitiveString,
};

use super::vm::{call_json_sensitive_async, has_method, PluginVm, VmError};

pub const PLUGIN_INPUT_CALLBACK_EXPORT: &str = "onPluginInput";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PluginInputCallbackOut {
    ok: bool,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    uncertain: bool,
}

pub struct JsPluginInputHandler {
    vm: Arc<PluginVm>,
    id: String,
    display_name: String,
    trust: PluginInputTrust,
    secrets_granted: bool,
    slots: Vec<PluginInputSlotDecl>,
}

impl JsPluginInputHandler {
    pub fn new(
        vm: Arc<PluginVm>,
        id: impl Into<String>,
        display_name: impl Into<String>,
        trust: PluginInputTrust,
        secrets_granted: bool,
        slots: Vec<PluginInputSlotDecl>,
    ) -> Self {
        Self {
            vm,
            id: id.into(),
            display_name: display_name.into(),
            trust,
            secrets_granted,
            slots,
        }
    }
}

fn settings_enabled(settings_json: &str) -> bool {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(settings_json) else {
        return true;
    };
    value.get("enabled").and_then(|v| v.as_bool()) != Some(false)
}

#[async_trait]
impl PluginInputConsumer for JsPluginInputHandler {
    fn id(&self) -> &str {
        &self.id
    }

    fn display_name(&self) -> &str {
        &self.display_name
    }

    fn trust(&self) -> PluginInputTrust {
        self.trust
    }

    fn enabled(&self) -> bool {
        settings_enabled(&self.vm.settings_json())
    }

    fn secrets_granted(&self) -> bool {
        self.secrets_granted
    }

    fn has_one_shot_handler(&self) -> bool {
        has_method(&self.vm, PLUGIN_INPUT_CALLBACK_EXPORT)
    }

    fn slots(&self) -> &[PluginInputSlotDecl] {
        &self.slots
    }

    async fn deliver_one_shot(
        &self,
        request_id: &str,
        slot: &str,
        kind: PluginInputKind,
        value: SensitiveString,
    ) -> PluginInputDeliveryOutcome {
        if !self.has_one_shot_handler() {
            return PluginInputDeliveryOutcome::Refused {
                code: PluginInputRefusalCode::PluginInputHandlerMissing,
                message: format!(
                    "Plugin '{}' does not export {PLUGIN_INPUT_CALLBACK_EXPORT}",
                    self.id
                ),
            };
        }

        let ctx = json!({
            "slot": slot,
            "kind": kind.as_str(),
            "requestId": request_id,
            "value": value.as_str(),
        });
        let outcome = call_json_sensitive_async::<PluginInputCallbackOut>(
            self.vm.clone(),
            PLUGIN_INPUT_CALLBACK_EXPORT,
            vec![ctx],
        )
        .await;

        let secret_for_scrub = value;
        match outcome {
            Ok(out) if out.ok => PluginInputDeliveryOutcome::Delivered,
            Ok(out) => {
                let message = out
                    .error
                    .as_deref()
                    .map(|raw| scrub_sensitive(raw, secret_for_scrub.as_str()))
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| {
                        if out.uncertain {
                            "Plugin input delivery outcome was uncertain".to_owned()
                        } else {
                            "Plugin refused secure input".to_owned()
                        }
                    });
                if out.uncertain {
                    PluginInputDeliveryOutcome::Uncertain {
                        code: PluginInputRefusalCode::PluginInputDeliveryUncertain,
                        message,
                    }
                } else {
                    PluginInputDeliveryOutcome::Refused {
                        code: PluginInputRefusalCode::PluginInputDeliveryFailed,
                        message,
                    }
                }
            }
            Err(VmError::MissingFunction(_)) => PluginInputDeliveryOutcome::Refused {
                code: PluginInputRefusalCode::PluginInputHandlerMissing,
                message: format!(
                    "Plugin '{}' does not export {PLUGIN_INPUT_CALLBACK_EXPORT}",
                    self.id
                ),
            },
            Err(err) => {
                let message = scrub_sensitive(&err.to_string(), secret_for_scrub.as_str());
                PluginInputDeliveryOutcome::Uncertain {
                    code: PluginInputRefusalCode::PluginInputDeliveryUncertain,
                    message,
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::js_runtime::vm::{call_json, spawn_blocking};
    use crate::plugin_input::PluginInputMode;

    fn handler_with(source: &str) -> (Arc<PluginVm>, JsPluginInputHandler) {
        let vm =
            Arc::new(PluginVm::from_source("telegram-client", source.to_string()).expect("vm"));
        let handler = JsPluginInputHandler::new(
            vm.clone(),
            "telegram-client",
            "Telegram Client",
            PluginInputTrust::Official,
            true,
            vec![PluginInputSlotDecl {
                id: "login_password".into(),
                kind: PluginInputKind::Password,
                mode: PluginInputMode::OneShot,
                reason: "Telegram 2FA password".into(),
                vault_name: None,
            }],
        );
        (vm, handler)
    }

    #[tokio::test]
    async fn delivers_ctx_to_on_plugin_input_and_clears_ct_args_global() {
        let (vm, handler) = handler_with(
            r#"
            let received = null;
            module.exports.default = {
                onPluginInput(ctx) {
                    received = { slot: ctx.slot, kind: ctx.kind, requestId: ctx.requestId, len: ctx.value.length };
                    return { ok: true };
                },
                inspect() {
                    return { received, argsType: typeof globalThis.__ct_args__ };
                }
            };
            "#,
        );
        let outcome = handler
            .deliver_one_shot(
                "sir_test_1",
                "login_password",
                PluginInputKind::Password,
                SensitiveString::from("OPAQUE-2FA-PW-991"),
            )
            .await;
        assert_eq!(outcome, PluginInputDeliveryOutcome::Delivered);

        let vm_for_inspect = vm.clone();
        let inspected: serde_json::Value =
            spawn_blocking(move || call_json(&vm_for_inspect, "inspect", &[]))
                .await
                .expect("join")
                .expect("inspect");
        assert_eq!(inspected["received"]["slot"], "login_password");
        assert_eq!(inspected["received"]["kind"], "password");
        assert_eq!(inspected["received"]["requestId"], "sir_test_1");
        assert_eq!(inspected["received"]["len"], 17);
        assert_eq!(inspected["argsType"], "undefined");
    }

    #[tokio::test]
    async fn scrubs_opaque_secret_from_callback_errors_and_exceptions() {
        let opaque = "OPAQUE-SECRET-LEAK-7721";
        let (_, handler) = handler_with(
            r#"
            module.exports.default = {
                onPluginInput(ctx) {
                    return { ok: false, error: "bad password: " + ctx.value };
                }
            };
            "#,
        );
        let refused = handler
            .deliver_one_shot(
                "sir_test_2",
                "login_password",
                PluginInputKind::Password,
                SensitiveString::from(opaque),
            )
            .await;
        match refused {
            PluginInputDeliveryOutcome::Refused { code, message } => {
                assert_eq!(code, PluginInputRefusalCode::PluginInputDeliveryFailed);
                assert!(!message.contains(opaque));
                assert!(message.contains("<redacted>"));
            }
            other => panic!("expected Refused, got {other:?}"),
        }

        let (_, throwing) = handler_with(
            r#"
            module.exports.default = {
                onPluginInput(ctx) {
                    throw new Error("boom " + ctx.value);
                }
            };
            "#,
        );
        let uncertain = throwing
            .deliver_one_shot(
                "sir_test_3",
                "login_password",
                PluginInputKind::Password,
                SensitiveString::from(opaque),
            )
            .await;
        match uncertain {
            PluginInputDeliveryOutcome::Uncertain { code, message } => {
                assert_eq!(code, PluginInputRefusalCode::PluginInputDeliveryUncertain);
                assert!(!message.contains(opaque));
            }
            other => panic!("expected Uncertain, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn missing_export_refuses_with_typed_code_and_settings_disable_works() {
        let (vm, handler) = handler_with(r#"module.exports.default = {};"#);
        assert!(!handler.has_one_shot_handler());
        let refused = handler
            .deliver_one_shot(
                "sir_test_4",
                "login_password",
                PluginInputKind::Password,
                SensitiveString::from("OPAQUE-NEVER-PASSED"),
            )
            .await;
        assert!(matches!(
            refused,
            PluginInputDeliveryOutcome::Refused {
                code: PluginInputRefusalCode::PluginInputHandlerMissing,
                ..
            }
        ));

        assert!(handler.enabled());
        vm.reload_settings(r#"{"enabled":false}"#.into());
        assert!(!handler.enabled());
    }
}
