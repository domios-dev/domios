pub const MAX_TAB_DESCRIPTION_CHARS: usize = 200;
const SIDEBAR_DESCRIPTION_CHARS: usize = 60;

pub(crate) fn normalize_optional_tab_description(
    value: Option<String>,
) -> Result<Option<String>, String> {
    value
        .as_deref()
        .map(normalize_tab_description)
        .transpose()
        .map(Option::flatten)
}

pub fn normalize_tab_description(value: &str) -> Result<Option<String>, String> {
    // Surrounding whitespace, tabs included, is trimmed rather than refused.
    let trimmed = value.trim();
    if trimmed
        .chars()
        .any(|character| character.is_control() || matches!(character, '\u{2028}' | '\u{2029}'))
    {
        return Err("description must be one line without control characters".into());
    }
    if trimmed.chars().count() > MAX_TAB_DESCRIPTION_CHARS {
        return Err(format!(
            "description must be {} characters or fewer",
            MAX_TAB_DESCRIPTION_CHARS
        ));
    }
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(trimmed.to_string()))
    }
}

pub fn sanitize_auto_tab_description(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .map(|character| {
            if character.is_control() || matches!(character, '\u{2028}' | '\u{2029}') {
                ' '
            } else {
                character
            }
        })
        .collect();
    let description: String = cleaned
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(MAX_TAB_DESCRIPTION_CHARS)
        .collect();
    (!description.is_empty()).then_some(description)
}

pub fn task_tab_description(task_name: &str, override_text: Option<&str>) -> String {
    if let Some(override_text) = override_text.map(str::trim).filter(|text| !text.is_empty()) {
        return override_text.to_string();
    }

    let normalized = task_name.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars = normalized.chars().collect::<Vec<_>>();
    if chars.len() <= SIDEBAR_DESCRIPTION_CHARS {
        return normalized;
    }

    let prefix = chars[..SIDEBAR_DESCRIPTION_CHARS]
        .iter()
        .collect::<String>();
    prefix
        .rsplit_once(' ')
        .map(|(before, _)| before.trim_end())
        .filter(|before| !before.is_empty())
        .unwrap_or(&prefix)
        .to_string()
}
