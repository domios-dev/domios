use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CliLoginCapability {
    pub methods: Vec<CliLoginMethod>,
    pub url_pattern: String,
    pub timeout_ms: u64,
    #[serde(default)]
    pub code_input: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub logout_args: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ts_rs::TS)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CliLoginMethod {
    pub id: String,
    pub label: String,
    pub args: Vec<String>,
    #[serde(default, skip_serializing)]
    #[ts(skip)]
    pub aliases: Vec<String>,
}

impl CliLoginCapability {
    /// Resolves a provider-declared login method id or alias to its unique canonical method id.
    /// Exact method ids win over aliases; any ambiguous or conflicting alias returns `None`.
    pub fn resolve_method_id(&self, raw: &str) -> Option<&str> {
        let needle = raw.trim();
        if needle.is_empty() {
            return None;
        }
        let mut exact: Option<&str> = None;
        for method in &self.methods {
            let id = method.id.trim();
            if id.is_empty() || !id.eq_ignore_ascii_case(needle) {
                continue;
            }
            if let Some(prev) = exact {
                if !prev.eq_ignore_ascii_case(id) {
                    return None;
                }
            } else {
                exact = Some(id);
            }
        }
        if exact.is_some() {
            return exact;
        }
        let mut matched: Option<&str> = None;
        for method in &self.methods {
            let id = method.id.trim();
            if id.is_empty() {
                continue;
            }
            let has_alias = method.aliases.iter().any(|alias| {
                let alias = alias.trim();
                !alias.is_empty() && alias.eq_ignore_ascii_case(needle)
            });
            if !has_alias {
                continue;
            }
            if let Some(prev) = matched {
                if !prev.eq_ignore_ascii_case(id) {
                    return None;
                }
            } else {
                matched = Some(id);
            }
        }
        matched
    }
}
