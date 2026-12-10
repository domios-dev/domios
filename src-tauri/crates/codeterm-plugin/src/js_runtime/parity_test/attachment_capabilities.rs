use super::*;
use crate::provider::AttachmentCapabilities;

#[test]
fn attachment_capabilities_native_js_parity() {
    let native = super::reply_relay::RelayNative;
    let manifest = serde_json::json!({
        "id": "attachment-fixture", "version": "0.1.0", "hostIoJobs":true,"displayName": "Fixture",
        "capabilities": { "agentProvider": true,
            "attachments": { "filePaths": true, "inlineText": true, "imagePaths": true } },
        "spawn": { "readinessStrategy": { "kind": "fixed_delay", "durationMs": 0 },
            "taskDelivery": "pty_input", "verifySubmit": { "kind": "none" } }
    })
    .to_string();
    let js = load_inline_js_with_manifest(
        "attachment-fixture",
        &manifest,
        "module.exports.default = {};",
    );
    assert_eq!(
        js.attachment_capabilities(),
        native.attachment_capabilities()
    );
    assert_eq!(js.describe().attachments, native.describe().attachments);
    let undeclared = load_inline_js("undeclared-attachments", "module.exports.default = {};");
    assert_eq!(
        undeclared.attachment_capabilities(),
        DiscoverModelsNativeStub.attachment_capabilities()
    );
    assert_eq!(
        undeclared.describe().attachments,
        AttachmentCapabilities::default()
    );
    assert!(!undeclared.describe().attachments.file_paths);
    assert!(!undeclared.describe().attachments.image_paths);
}

struct ChatBackendAttachmentNativeStub(AttachmentCapabilities);

impl ChatBackendProvider for ChatBackendAttachmentNativeStub {
    fn id(&self) -> &str {
        "chat-attachment-fixture"
    }

    fn attachment_capabilities(&self) -> AttachmentCapabilities {
        self.0
    }

    fn open_session(&self, _: serde_json::Value) -> Result<String, ChatBackendError> {
        unreachable!("descriptor parity does not open a session")
    }

    fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
        unreachable!("descriptor parity does not send messages")
    }

    fn poll(
        &self,
        _: &str,
        _: Option<&str>,
    ) -> Result<codeterm_types::agent::chat_types::StructuredChat, ChatBackendError> {
        unreachable!("descriptor parity does not poll sessions")
    }

    fn close_session(&self, _: &str) -> Result<(), ChatBackendError> {
        unreachable!("descriptor parity does not close sessions")
    }

    fn list_models(&self) -> Result<Vec<ModelInfo>, ChatBackendError> {
        unreachable!("descriptor parity does not list models")
    }
}

#[test]
fn chat_backend_attachment_capabilities_native_js_parity() {
    let declared_caps = AttachmentCapabilities {
        file_paths: true,
        inline_text: true,
        image_paths: true,
    };
    let declared_manifest: super::super::PluginManifest =
        serde_json::from_value(serde_json::json!({
            "id": "chat-attachment-fixture",
            "version": "0.1.0",
            "hostIoJobs": true,
            "displayName": "Chat Attachment Fixture",
            "capabilities": {
                "chatBackend": { "spawnable": true, "sessionConfig": true },
                "attachments": { "filePaths": true, "inlineText": true, "imagePaths": true }
            }
        }))
        .unwrap();
    let vm = super::super::PluginVm::from_source(
        "chat-attachment-fixture",
        "module.exports.default = {};".into(),
    )
    .unwrap();
    let js =
        super::super::JsChatBackend::from_manifest(std::sync::Arc::new(vm), &declared_manifest);
    let native = ChatBackendAttachmentNativeStub(declared_caps);
    assert_eq!(
        js.attachment_capabilities(),
        native.attachment_capabilities()
    );
    assert_eq!(js.describe().attachments, native.describe().attachments);
    assert!(js.describe().attachments.file_paths);
    assert!(js.describe().attachments.image_paths);

    let registry = ChatBackendRegistry::new();
    registry.register("chat-attachment-fixture", std::sync::Arc::new(js));
    assert_eq!(
        registry
            .descriptor("chat-attachment-fixture")
            .unwrap()
            .attachments,
        declared_caps
    );

    let default_manifest: super::super::PluginManifest =
        serde_json::from_value(serde_json::json!({
            "id": "chat-attachment-default",
            "version": "0.1.0",
            "hostIoJobs": true,
            "displayName": "Chat Attachment Default",
            "capabilities": {
                "chatBackend": { "spawnable": true }
            }
        }))
        .unwrap();
    let default_vm = super::super::PluginVm::from_source(
        "chat-attachment-default",
        "module.exports.default = {};".into(),
    )
    .unwrap();
    let js_default = super::super::JsChatBackend::from_manifest(
        std::sync::Arc::new(default_vm),
        &default_manifest,
    );
    let native_default = ChatBackendAttachmentNativeStub(AttachmentCapabilities::default());
    assert_eq!(
        js_default.attachment_capabilities(),
        native_default.attachment_capabilities()
    );
    assert_eq!(
        js_default.describe().attachments,
        AttachmentCapabilities::default()
    );
}

struct ChatBackendCompactNativeStub(bool);

impl ChatBackendProvider for ChatBackendCompactNativeStub {
    fn id(&self) -> &str {
        "chat-compact-fixture"
    }

    fn supports_compact(&self) -> bool {
        self.0
    }

    fn compact_session(
        &self,
        session_id: &str,
        _instructions: Option<&str>,
    ) -> Result<crate::chatbackend_provider::ChatBackendCompactReceipt, ChatBackendError> {
        if !self.0 {
            return Err(ChatBackendError::Call("unsupported".into()));
        }
        Ok(crate::chatbackend_provider::ChatBackendCompactReceipt {
            session_id: session_id.into(),
            compacted: true,
            summary_tokens: Some(128),
        })
    }

    fn open_session(&self, _: serde_json::Value) -> Result<String, ChatBackendError> {
        unreachable!()
    }

    fn send_message(&self, _: &str, _: &str) -> Result<(), ChatBackendError> {
        unreachable!()
    }

    fn poll(
        &self,
        _: &str,
        _: Option<&str>,
    ) -> Result<codeterm_types::agent::chat_types::StructuredChat, ChatBackendError> {
        unreachable!()
    }

    fn close_session(&self, _: &str) -> Result<(), ChatBackendError> {
        unreachable!()
    }

    fn list_models(&self) -> Result<Vec<ModelInfo>, ChatBackendError> {
        unreachable!()
    }
}

#[test]
fn chat_backend_compact_capability_native_js_parity() {
    for declared in [true, false] {
        let manifest: super::super::PluginManifest = serde_json::from_value(serde_json::json!({
            "id": "chat-compact-fixture",
            "version": "0.1.0",
            "hostIoJobs": true,
            "displayName": "Chat Compact Fixture",
            "capabilities": {
                "chatBackend": { "spawnable": true, "compact": declared }
            }
        }))
        .unwrap();
        let vm = super::super::PluginVm::from_source(
            "chat-compact-fixture",
            "module.exports.default = { compactSession(id) { return { sessionId: id, compacted: true, summaryTokens: 128 }; } };".into(),
        )
        .unwrap();
        let js = super::super::JsChatBackend::from_manifest(std::sync::Arc::new(vm), &manifest);
        let native = ChatBackendCompactNativeStub(declared);
        assert_eq!(js.supports_compact(), native.supports_compact());
        assert_eq!(
            js.describe().compact_command,
            native.describe().compact_command
        );
        assert_eq!(
            js.compact_session("s1", None).ok(),
            native.compact_session("s1", None).ok()
        );
    }
}
