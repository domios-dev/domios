//! The ACP plugin's runtime capability, shared by the provider-choice tests here and in the
//! lifecycle crate.

pub fn profile_runtime() -> codeterm_plugin::agent_runtime::AgentRuntimeCapability {
    let manifest: serde_json::Value = serde_json::from_str(include_str!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../plugins/provider-acp/plugin.json"
    )))
    .unwrap();
    serde_json::from_value(manifest["capabilities"]["agentRuntime"].clone()).unwrap()
}

pub fn profile_runtime_with_test_profiles() -> codeterm_plugin::agent_runtime::AgentRuntimeCapability
{
    let mut runtime = profile_runtime();
    let template = runtime
        .launch_profiles
        .as_ref()
        .and_then(|profiles| profiles.values().next())
        .cloned()
        .expect("profile_runtime must declare at least one profile");
    let mut installed = template.clone();
    installed.binary = crate::agent::test_provider::test_shell_binary().into();
    installed.args = Vec::new();
    installed.install = None;
    installed.owner_configured = false;

    let mut uninstalled = template;
    uninstalled.binary = "definitely-missing-general-profile-binary".into();
    uninstalled.args = Vec::new();
    uninstalled.install = None;
    uninstalled.owner_configured = true;

    let mut profiles = std::collections::BTreeMap::new();
    profiles.insert("installed".into(), installed);
    profiles.insert("uninstalled".into(), uninstalled);
    runtime.launch_profiles = Some(profiles);
    runtime
}
