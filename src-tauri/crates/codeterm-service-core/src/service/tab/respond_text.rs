use super::{RespondPromptOutcome, ServiceContext};
use crate::service::prompt_answer::ClaimVerdict;
use crate::service::MuxEmitCause;
use codeterm_types::pty::PromptIdentity;

impl ServiceContext {
    /// One typed answer (a sign-in code) for the provider-declared text entry,
    /// fenced to the prompt the owner saw, the live screen and this launch, and
    /// written at most once. The text is never logged.
    pub fn respond_prompt_text(
        &self,
        tab_id: &str,
        text: &str,
        expected: &PromptIdentity,
    ) -> Result<RespondPromptOutcome, String> {
        let Some(tab) = self.mux.read().get_tab(tab_id).cloned() else {
            return Err(format!("Tab not found: {tab_id}"));
        };
        if !tab.pending_prompt_text_entry || tab.prompt_identity().as_ref() != Some(expected) {
            return Ok(RespondPromptOutcome::StalePrompt);
        }
        let (Some(agent_type), Ok(pty_id)) =
            (tab.agent_type.as_deref(), self.resolve_pty_id(tab_id))
        else {
            return Ok(RespondPromptOutcome::NoPty);
        };
        let screen = self
            .screen_state
            .get_screen_text(&pty_id)
            .unwrap_or_default();
        let live = crate::agent::prompt::parse_prompt_safely(|| {
            self.agent_registry
                .parse_interactive_prompt(agent_type, &screen)
        })
        .map(|(prompt, kind)| PromptIdentity::new(kind, &prompt));
        match live {
            None => return Ok(RespondPromptOutcome::PromptNotOnScreen),
            Some(live) if &live != expected => return Ok(RespondPromptOutcome::StalePrompt),
            Some(_) => {}
        }
        let Some(steps) = self
            .agent_registry
            .text_prompt_response(agent_type, text, &screen)
        else {
            return Ok(RespondPromptOutcome::InvalidOption);
        };
        let fence = self.prompt_answer_fence(tab_id, &tab, &pty_id);
        if self.write_claimed_prompt_answer(tab_id, fence, steps) != ClaimVerdict::Granted {
            return Ok(RespondPromptOutcome::StalePrompt);
        }
        if let Some(identity) = self.clear_pending_prompt(tab_id) {
            self.resolve_prompt_notifications(tab_id, &identity);
        }
        self.prompt_detector.lock().mark_responded(tab_id);
        self.emit_state_changed(MuxEmitCause::Prompt);
        Ok(RespondPromptOutcome::Sent)
    }

    pub async fn respond_prompt_text_async(
        &self,
        tab_id: &str,
        text: &str,
        expected: &PromptIdentity,
    ) -> Result<RespondPromptOutcome, String> {
        let owner = self.clone();
        let (tab_id, text, expected) = (tab_id.to_string(), text.to_string(), expected.clone());
        crate::service::blocking::run(move || owner.respond_prompt_text(&tab_id, &text, &expected))
            .await
    }
}
