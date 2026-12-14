use std::collections::{BTreeMap, HashSet};

use serde::{Deserialize, Serialize};

const MAX_SCHEDULES: usize = 4;
const MAX_ID_BYTES: usize = 32;

/// A recurring agent run the plugin asks the host to keep alive. Two plugin settings drive it
/// (an on/off toggle and a frequency select); the host owns the cron, never the plugin VM.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ScheduleDecl {
    pub id: String,
    /// Boolean settings key; off (or absent and schema-default off) means no cron.
    pub enabled_setting: String,
    /// String settings key whose value selects an entry of `frequencies`.
    pub frequency_setting: String,
    /// Frequency value -> cron expression.
    pub frequencies: BTreeMap<String, String>,
    /// Bundle-relative markdown file that becomes the cron task text.
    pub prompt_file: String,
    /// Mem skill slug resolved into the task brief at fire time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub skill: Option<String>,
}

impl ScheduleDecl {
    pub fn validate_all(schedules: &[ScheduleDecl]) -> Result<(), String> {
        if schedules.len() > MAX_SCHEDULES {
            return Err(format!("at most {MAX_SCHEDULES} schedules"));
        }
        let mut seen = HashSet::new();
        for schedule in schedules {
            schedule.validate()?;
            if !seen.insert(schedule.id.as_str()) {
                return Err(format!("duplicate schedule '{}'", schedule.id));
            }
        }
        Ok(())
    }

    fn validate(&self) -> Result<(), String> {
        let id_ok = !self.id.is_empty()
            && self.id.len() <= MAX_ID_BYTES
            && !self.id.starts_with('-')
            && self
                .id
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
        if !id_ok {
            return Err(format!(
                "schedule id '{}' must be 1-{MAX_ID_BYTES} lowercase letters, digits or '-'",
                self.id
            ));
        }
        if self.enabled_setting.is_empty() || self.frequency_setting.is_empty() {
            return Err(format!("schedule '{}' needs both setting keys", self.id));
        }
        if self.frequencies.is_empty() {
            return Err(format!("schedule '{}' needs a frequency map", self.id));
        }
        let path = std::path::Path::new(&self.prompt_file);
        let relative = !self.prompt_file.is_empty()
            && path.is_relative()
            && !path
                .components()
                .any(|c| !matches!(c, std::path::Component::Normal(_)));
        if !relative {
            return Err(format!(
                "schedule '{}' promptFile must stay inside the bundle",
                self.id
            ));
        }
        Ok(())
    }
}
