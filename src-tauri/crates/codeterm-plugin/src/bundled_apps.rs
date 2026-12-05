//! Workspace Apps bundled inside installed plugin directories.

use std::sync::Arc;

use crate::capability::CapabilityRegistry;

pub use crate::js_runtime::manifest::{
    PluginBundledAppBackendSpec, PluginBundledAppDescriptor, PluginBundledAppManifest,
    MAX_BUNDLED_APPS,
};

pub const BUNDLED_APPS_CONTRIBUTION_KIND: &str = "workspace_apps";

pub type BundledAppRegistry = CapabilityRegistry<Vec<PluginBundledAppDescriptor>>;
pub type BundledAppRegistryHandle = Arc<BundledAppRegistry>;
