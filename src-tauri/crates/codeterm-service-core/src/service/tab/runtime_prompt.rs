use super::{RespondPromptOutcome, ServiceContext};
use codeterm_types::pty::PromptIdentity;

impl ServiceContext {
    /// The answer to the one request a report named; a closed request refuses it.
    pub async fn respond_prompt_request(
        &self,
        tab: &str,
        value: &str,
        request: &str,
    ) -> Result<RespondPromptOutcome, String> {
        match crate::service::agent_runtime::prompt_answers::identity_for_key(tab, request) {
            Some(identity) => self.respond_prompt_async(tab, value, Some(&identity)).await,
            None => Ok(RespondPromptOutcome::StalePrompt),
        }
    }

    pub async fn respond_prompt_async(
        &self,
        tab: &str,
        value: &str,
        expected: Option<&PromptIdentity>,
    ) -> Result<RespondPromptOutcome, String> {
        if let Some(result) =
            crate::service::agent_runtime::prompt_answers::respond(self, tab, value, expected).await
        {
            return result;
        }
        let owner = self.clone();
        let tab = tab.to_string();
        let value = value.to_string();
        let expected = expected.cloned();
        crate::service::blocking::run(move || {
            owner.respond_prompt_inner(&tab, &value, expected.as_ref())
        })
        .await
    }
}
