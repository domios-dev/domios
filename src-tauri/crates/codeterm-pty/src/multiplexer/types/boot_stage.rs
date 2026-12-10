use codeterm_types::pty::BootStage;

impl super::Tab {
    pub fn set_boot_stage(&mut self, stage: Option<BootStage>, reason: Option<&str>) {
        self.boot_stage = stage;
        self.boot_failure_reason = stage
            .filter(|stage| stage.carries_reason())
            .and_then(|_| reason.map(str::to_string));
        if !stage.is_some_and(|stage| stage.is_provisional()) {
            self.provisional_launch = None;
        }
    }
}

#[cfg(test)]
mod tests;
