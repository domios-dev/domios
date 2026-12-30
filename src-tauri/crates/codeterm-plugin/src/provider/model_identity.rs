use super::ModelInfo;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelIdentityFamily {
    pub alias: String,
    pub id_prefix: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub legacy_display_names: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub undated_accepts_dated: Option<bool>,
}

#[derive(Debug, PartialEq, Eq)]
struct Identity {
    version: String,
    date: Option<String>,
    context: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelRequestResolution {
    pub id: String,
    pub unavailable_reason: Option<String>,
}

fn context(value: &str) -> (&str, bool) {
    value
        .strip_suffix("[1m]")
        .map_or((value, false), |base| (base, true))
}

fn version(value: &str, separator: char) -> bool {
    let segments = value.split(separator).collect::<Vec<_>>();
    !segments.is_empty()
        && segments.len() <= 4
        && segments.iter().all(|segment| {
            !segment.is_empty()
                && segment.len() <= 3
                && segment.bytes().all(|byte| byte.is_ascii_digit())
        })
}

impl ModelIdentityFamily {
    fn valid(&self) -> bool {
        !self.alias.is_empty()
            && !self.display_name.is_empty()
            && self.id_prefix.ends_with('-')
            && self.id_prefix.len() > 1
            && !self.alias.chars().any(char::is_whitespace)
            && !self.id_prefix.chars().any(char::is_whitespace)
    }

    fn identity(&self, value: &str) -> Option<Identity> {
        if !self.valid() || value.len() > 256 {
            return None;
        }
        let lowered = value.to_ascii_lowercase();
        let (base, context) = context(&lowered);
        let prefix = self.id_prefix.to_ascii_lowercase();
        let suffix = base.strip_prefix(prefix.as_str())?;
        let (number, date) = match suffix.rsplit_once('-') {
            Some((number, date))
                if date.len() == 8 && date.bytes().all(|byte| byte.is_ascii_digit()) =>
            {
                (number, Some(date.to_string()))
            }
            _ => (suffix, None),
        };
        version(number, '-').then(|| Identity {
            version: number.into(),
            date,
            context,
        })
    }

    pub fn request_model_id(&self, value: &str, models: &[ModelInfo]) -> Option<String> {
        let value = value.trim();
        if !self.valid() || value.len() > 256 {
            return None;
        }
        if self.identity(value).is_some() {
            return Some(
                models
                    .iter()
                    .find(|model| model.id.eq_ignore_ascii_case(value))
                    .map_or_else(|| value.into(), |model| model.id.clone()),
            );
        }
        if let Some(model) = models.iter().find(|model| {
            model.display_name.eq_ignore_ascii_case(value) && self.identity(&model.id).is_some()
        }) {
            return Some(model.id.clone());
        }
        let lowered = value.to_ascii_lowercase();
        let lowered = lowered
            .strip_suffix(" (1m context)")
            .map(|base| format!("{base}[1m]"))
            .unwrap_or(lowered);
        let (base, long_context) = context(&lowered);
        if base.eq_ignore_ascii_case(&self.alias) {
            return Some(
                models
                    .iter()
                    .find(|model| model.id.eq_ignore_ascii_case(&lowered))
                    .map_or_else(|| lowered.clone(), |model| model.id.clone()),
            );
        }
        let number = std::iter::once(&self.display_name)
            .chain(self.legacy_display_names.iter().flatten())
            .find_map(|display| {
                let display = display.to_ascii_lowercase();
                base.strip_prefix(display.as_str())?
                    .strip_prefix(' ')
                    .map(str::trim)
                    .map(str::to_owned)
            })?;
        if !version(&number, '.') {
            return None;
        }
        let suffix = if long_context { "[1m]" } else { "" };
        let id = format!("{}{}{suffix}", self.id_prefix, number.replace('.', "-"));
        if let Some(model) = models
            .iter()
            .find(|model| model.id.eq_ignore_ascii_case(&id))
        {
            Some(model.id.clone())
        } else {
            Some(format!("{}{suffix}", self.alias))
        }
    }

    pub fn resolve_model_request(
        &self,
        value: &str,
        models: &[ModelInfo],
    ) -> Option<ModelRequestResolution> {
        let id = self.request_model_id(value, models)?;
        let unavailable_reason = models
            .iter()
            .find(|model| model.id.eq_ignore_ascii_case(&id))
            .and_then(unavailable_model_reason);
        Some(ModelRequestResolution {
            id,
            unavailable_reason,
        })
    }

    pub fn observed_matches(&self, requested: &str, actual: &str) -> bool {
        let lowered = requested.trim().to_ascii_lowercase();
        let (base, long_context) = context(&lowered);
        if base.eq_ignore_ascii_case(&self.alias) {
            return self
                .identity(actual.trim())
                .is_some_and(|actual| actual.context == long_context);
        }
        let (Some(requested), Some(actual)) = (
            self.identity(requested.trim()),
            self.identity(actual.trim()),
        ) else {
            return false;
        };
        requested.version == actual.version
            && requested.context == actual.context
            && (requested.date == actual.date
                || (self.undated_accepts_dated.unwrap_or(false)
                    && requested.date.is_none()
                    && actual.date.is_some()))
    }
}

pub fn unavailable_model_reason(model: &ModelInfo) -> Option<String> {
    if model.available != Some(false)
        && model.availability != Some(super::ModelAvailability::Unavailable)
    {
        return None;
    }
    let detail = model
        .description
        .as_deref()
        .filter(|detail| !detail.trim().is_empty())
        .or(model.badge.as_deref())
        .unwrap_or_default();
    let name = if model.display_name.is_empty() {
        &model.id
    } else {
        &model.display_name
    };
    Some(
        format!("Model '{name}' is not available. {detail}")
            .trim_end()
            .to_owned(),
    )
}

#[cfg(test)]
#[path = "model_identity/tests.rs"]
mod tests;
