use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
struct WireTextEntry {
    #[serde(default)]
    link: Option<String>,
}

impl JsProvider {
    pub(super) fn js_prompt_text_entry(
        &self,
        screen: &str,
    ) -> Option<crate::provider::PromptTextEntry> {
        let entry =
            self.try_call::<Option<WireTextEntry>>("promptTextEntry", &[json!(screen)])??;
        Some(crate::provider::PromptTextEntry { link: entry.link })
    }

    /// Every step must decode, so a malformed export can never write a partial answer.
    pub(super) fn js_text_prompt_response(&self, text: &str, screen: &str) -> Option<Vec<Vec<u8>>> {
        let steps = self.try_call::<Option<Vec<String>>>(
            "textPromptResponse",
            &[json!(text), json!(screen)],
        )??;
        use base64::Engine;
        let engine = base64::engine::general_purpose::STANDARD;
        let decoded = steps
            .iter()
            .map(|step| engine.decode(step.as_bytes()).ok())
            .collect::<Option<Vec<_>>>()?;
        (!decoded.is_empty()).then_some(decoded)
    }
}
