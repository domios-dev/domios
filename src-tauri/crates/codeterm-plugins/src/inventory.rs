use super::*;

pub fn update_inventory(ctx: PluginCtx, refresh: bool) -> Result<serde_json::Value, String> {
    let _guard = enter_ctx(ctx);
    let mut sources = ChannelSourceStates::default();
    sources.record(DEFAULT_PLUGIN_CHANNEL_NAME, ensure_default_plugin_channel());
    if refresh {
        for channel in channels_view() {
            sources.record(&channel.name, refresh_channel(Some(&channel.name)));
        }
    }
    let listed = list_installed()?;
    let items: Vec<serde_json::Value> = listed["plugins"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|plugin| plugin["update"]["availability"].clone())
        .collect();
    Ok(serde_json::json!({
        "items": items,
        "errors": sources.errors,
        "unavailable": sources.unavailable,
    }))
}

/// A channel this machine cannot update, such as a git channel without git,
/// is a quiet `unavailable` state; every other failure stays an error.
#[derive(Default)]
pub(crate) struct ChannelSourceStates {
    pub errors: std::collections::BTreeMap<String, String>,
    pub unavailable: std::collections::BTreeMap<String, String>,
}

impl ChannelSourceStates {
    pub(crate) fn record(&mut self, channel: &str, result: Result<(), String>) {
        let Err(message) = result else {
            return;
        };
        if message.starts_with(crate::channel_failure::UPDATES_UNAVAILABLE_PREFIX) {
            self.errors.remove(channel);
            self.unavailable.insert(channel.to_string(), message);
        } else if !self.unavailable.contains_key(channel) {
            self.errors.insert(channel.to_string(), message);
        }
    }
}

#[cfg(test)]
mod tests;

pub fn sync_core_cached(ctx: PluginCtx) -> Result<(), String> {
    let _guard = enter_ctx(ctx);
    update_system_cached(None).map(|_| ())
}
