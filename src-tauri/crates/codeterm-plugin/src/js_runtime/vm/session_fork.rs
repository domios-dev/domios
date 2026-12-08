use super::{PluginVm, VmError};

impl PluginVm {
    /// The same bundle in a fresh QuickJS runtime with its own lock and admission.
    /// It shares this VM's sandbox, so grants, settings, service binding and
    /// `host.exec` job ownership stay plugin-wide; only its streams and fetches are its own.
    pub(in crate::js_runtime) fn fork_session(&self) -> Result<PluginVm, VmError> {
        let (source, manifest_json) = {
            let inner = self.inner.lock();
            (inner.bundle_source.clone(), inner.manifest_json.clone())
        };
        let mut vm = Self::from_source_sandboxed(
            &self.plugin_id,
            source,
            manifest_json,
            self.sandbox.clone(),
        )?;
        vm.bundle_dir = self.bundle_dir.clone();
        vm.session_fork = true;
        Ok(vm)
    }
}
