use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct AppsConfig {
    pub root: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_root: Option<String>,
}

impl AppsConfig {
    pub fn configured_root(&self) -> Option<&str> {
        self.root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }

    pub fn previous_root(&self) -> Option<&str> {
        self.previous_root
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
    }
}
