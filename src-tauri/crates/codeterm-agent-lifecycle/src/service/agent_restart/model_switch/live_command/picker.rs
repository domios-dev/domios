use super::*;
use crate::agent::provider::{ModelSwitchPicker, ModelSwitchPickerPosition};

pub struct CommandPicker {
    screen: Regex,
    selected: Regex,
    target: Regex,
    declaration: ModelSwitchPicker,
    last_position: Option<usize>,
    submitted: bool,
    steps: usize,
    injected: bool,
    started: Instant,
    target_label: String,
    target_model: String,
    tab_id: String,
}

impl CommandPicker {
    pub(super) fn new(
        declaration: &ModelSwitchPicker,
        target: &CommandTarget,
        effort: Option<&str>,
    ) -> Result<Self, String> {
        let pattern = |template: &str| {
            confirmation_pattern(template, &target.model, &target.display_name, effort)
        };
        let screen = pattern(&declaration.screen_regex)?;
        let selected = pattern(&declaration.selected_regex)?;
        let target_pattern = pattern(&declaration.target_regex)?;
        if screen.is_match("")
            || !selected
                .capture_names()
                .flatten()
                .any(|name| name == "position")
            || !target_pattern
                .capture_names()
                .flatten()
                .any(|name| name == "position")
            || [
                &declaration.previous_key,
                &declaration.next_key,
                &declaration.response_key,
                &declaration.cancel_key,
            ]
            .iter()
            .any(|key| key.is_empty() || key.len() > 64)
        {
            return Err("invalid live command picker declaration".into());
        }
        Ok(Self {
            screen,
            selected,
            target: target_pattern,
            declaration: declaration.clone(),
            last_position: None,
            submitted: false,
            steps: 0,
            injected: false,
            started: Instant::now(),
            target_label: effort.unwrap_or(&target.display_name).to_owned(),
            target_model: effort.unwrap_or(&target.model).to_owned(),
            tab_id: target.tab_id.clone(),
        })
    }

    pub(super) fn present(&self, screen: &str) -> bool {
        self.screen.is_match(screen)
    }

    pub(super) fn rendering(&self, screen: &str) -> bool {
        self.selected.is_match(screen) && self.target.is_match(screen)
    }

    fn frame<'a>(&self, screen: &'a str) -> Option<&'a str> {
        let mut offset = 0;
        let mut latest = None;
        while let Some(frame) = self.screen.find_at(screen, offset) {
            latest = Some(frame.as_str());
            offset = frame.start() + screen[frame.start()..].chars().next()?.len_utf8();
        }
        latest
    }

    pub(super) fn injected(&mut self) {
        self.injected = true;
    }

    pub(super) fn submitted(&self) -> bool {
        self.submitted
    }

    fn position(&self, captures: &regex::Captures<'_>) -> Option<usize> {
        let value = captures.name("position")?.as_str();
        match self.declaration.position {
            ModelSwitchPickerPosition::Number => value.parse().ok(),
            ModelSwitchPickerPosition::Column => Some(value.chars().count()),
        }
    }

    fn has_label_group(&self) -> bool {
        self.target
            .capture_names()
            .flatten()
            .any(|name| name == "label")
    }

    fn matches_exact_label(&self, captures: &regex::Captures<'_>) -> bool {
        if !self.has_label_group() {
            return true;
        }
        captures.name("label").is_some_and(|label| {
            let value = label.as_str().trim();
            value.eq_ignore_ascii_case(&self.target_label)
                || value.eq_ignore_ascii_case(&self.target_model)
        })
    }

    fn unique_target<'a>(&self, screen: &'a str) -> Result<regex::Captures<'a>, String> {
        let mut matches = if self.has_label_group() {
            let mut exact_display = Vec::new();
            let mut exact_model = Vec::new();
            for capture in self.target.captures_iter(screen) {
                let Some(label) = capture.name("label").map(|value| value.as_str().trim()) else {
                    continue;
                };
                if label.eq_ignore_ascii_case(&self.target_label) {
                    exact_display.push(capture);
                } else if label.eq_ignore_ascii_case(&self.target_model) {
                    exact_model.push(capture);
                }
            }
            if !exact_display.is_empty() {
                exact_display
            } else {
                exact_model
            }
        } else {
            self.target.captures_iter(screen).collect()
        };
        match matches.len() {
            0 => Err(format!(
                "the requested selection ({}) is absent from the live picker; restart and resume is available as an explicit fallback",
                self.target_label
            )),
            1 => Ok(matches.remove(0)),
            _ => Err(format!(
                "the requested selection ({}) matched multiple rows in the live picker; restart and resume is available as an explicit fallback",
                self.target_label
            )),
        }
    }

    pub(super) fn respond(
        &mut self,
        screen: &str,
        write: impl FnOnce(&[u8]) -> Result<(), String>,
    ) -> Result<(), String> {
        if !self.injected || self.submitted {
            return Ok(());
        }
        let Some(screen) = self.frame(screen) else {
            return Ok(());
        };
        let Some(selected) = self.selected.captures_iter(screen).last() else {
            return Ok(());
        };
        let target = self.unique_target(screen)?;
        let current = self
            .position(&selected)
            .ok_or("invalid picker cursor position")?;
        let desired = self
            .position(&target)
            .ok_or("invalid picker target position")?;
        let end = match self.declaration.position {
            ModelSwitchPickerPosition::Number => desired,
            ModelSwitchPickerPosition::Column => {
                desired
                    + target
                        .name("label")
                        .ok_or("missing picker target label")?
                        .as_str()
                        .chars()
                        .count()
                        .saturating_sub(1)
            }
        };
        if self.last_position == Some(current) {
            return Ok(());
        }
        if self.steps >= 32 {
            return Err("the live picker did not reach the requested selection".into());
        }
        let key = if current < desired {
            &self.declaration.next_key
        } else if current > end {
            &self.declaration.previous_key
        } else {
            if self.declaration.position == ModelSwitchPickerPosition::Number {
                let highlighted = selected.get(0).map(|m| m.as_str()).unwrap_or_default();
                let confirmed = self.target.captures(highlighted).is_some_and(|capture| {
                    self.position(&capture) == Some(desired) && self.matches_exact_label(&capture)
                });
                if !confirmed {
                    return Err(format!(
                        "the highlighted picker row did not match the requested selection ({}); restart and resume is available as an explicit fallback",
                        self.target_label
                    ));
                }
            }
            self.submitted = true;
            &self.declaration.response_key
        };
        self.last_position = Some(current);
        self.steps += 1;
        log::info!(
            "[agent-model/timing] tab={} phase=picker_step current={} desired={} moves=1 submit={} elapsed_ms={} at_ms={}",
            self.tab_id,
            current,
            desired,
            self.submitted,
            self.started.elapsed().as_millis(),
            crate::service::pty_frame_timing::unix_ms()
        );
        write(key.as_bytes())
    }

    pub(super) fn cancel_key(&self) -> &[u8] {
        self.declaration.cancel_key.as_bytes()
    }

    pub(super) fn cancellation_prompt(
        &self,
        target: &CommandTarget,
    ) -> Result<CommandPrompt, String> {
        CommandPrompt::new(
            &crate::agent::provider::ModelSwitchPrompt {
                screen_regex: self.screen.as_str().to_owned(),
                response_keys: vec![self.declaration.response_key.clone()],
                cancel_keys: vec![String::from_utf8_lossy(self.cancel_key()).into_owned()],
            },
            target,
            None,
        )
        .map(|prompt| prompt.with_partial_picker(self.selected.clone(), self.target.clone()))
    }
}

pub trait CommandPickerExt {
    fn respond_to_command_picker(
        &self,
        target: &CommandTarget,
        picker: &mut CommandPicker,
    ) -> Result<(), String>;
    fn cancel_command_picker(
        &self,
        target: &CommandTarget,
        picker: &CommandPicker,
    ) -> Result<(), String>;
}

impl CommandPickerExt for ServiceContext {
    fn respond_to_command_picker(
        &self,
        target: &CommandTarget,
        picker: &mut CommandPicker,
    ) -> Result<(), String> {
        let mux = self.mux.read();
        if !mux
            .get_tab(&target.tab_id)
            .is_some_and(|tab| target.matches(tab))
        {
            return Err("the session changed before the live picker response".into());
        }
        let screen_state = self
            .screen_state
            .existing(&target.pty_id)
            .ok_or_else(|| "the command screen is unavailable".to_owned())?;
        let screen_state = screen_state.lock();
        let screen = screen_state.get_screen_text().unwrap_or_default();
        picker.respond(&screen, |keys| self.pty.lock().write(&target.pty_id, keys))
    }

    fn cancel_command_picker(
        &self,
        target: &CommandTarget,
        picker: &CommandPicker,
    ) -> Result<(), String> {
        let mut prompt = picker.cancellation_prompt(target)?;
        prompt.injected();
        self.cancel_command_prompt(target, &mut prompt)
    }
}

#[cfg(test)]
mod tests;
