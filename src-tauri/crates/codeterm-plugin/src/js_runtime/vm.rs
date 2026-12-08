//! `PluginVm` — one QuickJS context per plugin.

mod arguments;
mod async_call;
mod binary_digest;
pub use async_call::spawn_blocking;
pub(super) use async_call::{
    call_json_async, call_json_async_until, call_json_sensitive_async,
    with_blocking_operation_interruptible,
};
mod call_mutex;
mod connection;
mod objects;
pub(super) mod operation;
#[cfg(test)]
mod operation_tests;
#[cfg(test)]
mod raw_arguments_test;
mod runtime_hook;
mod session_fork;
mod timing;
pub(crate) use runtime_hook::call_runtime_hook;

use std::collections::HashSet;
use std::path::Path;

use arguments::Arguments;
use parking_lot::Mutex;
use rquickjs::{CatchResultExt, Context, Function, Runtime, Value};

mod bootstrap;
use bootstrap::PLUGIN_PREAMBLE;

const INVOKE_HELPERS: &str = r#"
globalThis.__ct_call_args__ = function () {
    if (Array.isArray(globalThis.__ct_object_args__)) return globalThis.__ct_object_args__;
    var args = JSON.parse(globalThis.__ct_args__);
    delete globalThis.__ct_args__;
    if (typeof globalThis.__ct_raw_arg__ === 'string') args.push(globalThis.__ct_raw_arg__);
    return args;
};
globalThis.__ct_invoke__ = function () {
    var m = globalThis.__ct_method__;
    var p = globalThis.__plugin__;
    var fn = p ? p[m] : undefined;
    if (typeof fn !== 'function') { throw new Error('not a function: ' + m); }
    var out = fn.apply(p, globalThis.__ct_call_args__());
    if (out && typeof out.then === 'function') {
        throw new Error(m + ' returned a Promise; plugin methods must be synchronous');
    }
    if (out && typeof out.next === 'function' && typeof host === 'object' && host !== null && host.io && typeof host.io.run === 'function') {
        out = host.io.run(out);
    }
    return JSON.stringify(out === undefined ? null : out);
};
globalThis.__ct_invoke_strict__ = function () {
    var m = globalThis.__ct_method__;
    var p = globalThis.__plugin__;
    var fn = p ? p[m] : undefined;
    if (typeof fn !== 'function') { throw new Error('not a function: ' + m); }
    var out = fn.apply(p, globalThis.__ct_call_args__());
    if (out && typeof out.then === 'function') {
        throw new Error(m + ' returned a Promise; plugin methods must be synchronous');
    }
    if (out && typeof out.next === 'function' && typeof host === 'object' && host !== null && host.io && typeof host.io.run === 'function') {
        out = host.io.run(out);
    }
    if (out === undefined) { return '{"__ctUndefined__":true}'; }
    return JSON.stringify(out);
};
globalThis.__ct_resume__ = function () {
    var take = globalThis.__ct_await_take__;
    var fn = typeof take === 'function' ? take(globalThis.__ct_await_k__) : undefined;
    if (typeof fn !== 'function') { throw new Error('await continuation is gone'); }
    var out = fn(JSON.parse(globalThis.__ct_await_result__));
    if (out && typeof out.then === 'function') {
        throw new Error('await continuation returned a Promise; plugin methods must be synchronous');
    }
    return JSON.stringify(out === undefined ? null : out);
};
globalThis.__ct_resume_strict__ = function () {
    var take = globalThis.__ct_await_take__;
    var fn = typeof take === 'function' ? take(globalThis.__ct_await_k__) : undefined;
    if (typeof fn !== 'function') { throw new Error('await continuation is gone'); }
    var out = fn(JSON.parse(globalThis.__ct_await_result__));
    if (out && typeof out.then === 'function') {
        throw new Error('await continuation returned a Promise; plugin methods must be synchronous');
    }
    if (out === undefined) { return '{"__ctUndefined__":true}'; }
    return JSON.stringify(out);
};
globalThis.__ct_has__ = function () {
    var p = globalThis.__plugin__;
    return (typeof p === 'object' && p !== null
        && typeof p[globalThis.__ct_method__] === 'function') ? '1' : '0';
};
"#;

use std::cell::Cell;

thread_local! {
    static SOURCE_COMPILES: Cell<u64> = const { Cell::new(0) };
}

#[cfg(test)]
pub(crate) fn source_compiles() -> u64 {
    SOURCE_COMPILES.with(|c| c.get())
}

// single source of truth for "did we recompile". Cached-Function calls bypass it.
fn eval_source<'js, V, S>(ctx: &rquickjs::Ctx<'js>, src: S) -> rquickjs::Result<V>
where
    V: rquickjs::FromJs<'js>,
    S: Into<Vec<u8>>,
{
    SOURCE_COMPILES.with(|c| c.set(c.get() + 1));
    ctx.eval(src)
}

#[derive(Debug)]
pub enum VmError {
    ReadFile {
        path: String,
        source: std::io::Error,
    },
    RuntimeInit(String),
    Script(String),
    MissingFunction(String),
    InvalidJson(String, String),
    ArgSerialize(String, serde_json::Error),
    AsyncJobTimedOut,
    CallCancelled,
    AdmissionBusy,
    IoUnconfirmed,
    ContinuationLimit {
        limit: usize,
    },
    OffRuntimeRequired,
}

impl std::fmt::Display for VmError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            VmError::ReadFile { path, source } => {
                write!(f, "failed to read plugin file {path}: {source}")
            }
            VmError::RuntimeInit(msg) => write!(f, "failed to initialise JS runtime: {msg}"),
            VmError::Script(msg) => write!(f, "plugin script error: {msg}"),
            VmError::MissingFunction(name) => {
                write!(f, "plugin missing exported function `{name}`")
            }
            VmError::InvalidJson(name, msg) => {
                write!(f, "plugin function `{name}` returned invalid JSON: {msg}")
            }
            VmError::ArgSerialize(name, err) => {
                write!(f, "argument serialization failed for `{name}`: {err}")
            }
            VmError::AsyncJobTimedOut => write!(f, "{ASYNC_JOB_TIMEOUT_ERROR}"),
            VmError::IoUnconfirmed => write!(f, "plugin I/O may have started; the operation must not be replayed"),
            VmError::OffRuntimeRequired => write!(f, "synchronous plugin dispatch requires a blocking worker on a current-thread runtime"),
            VmError::CallCancelled => write!(f, "plugin call cancelled"),
            VmError::AdmissionBusy => write!(f, "plugin call admission is busy"),
            VmError::ContinuationLimit { limit } => write!(f, "continuation_limit: plugin exceeded {limit} host I/O continuations; batch repeated host reads"),
        }
    }
}

impl std::error::Error for VmError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            VmError::ReadFile { source, .. } => Some(source),
            VmError::ArgSerialize(_, err) => Some(err),
            _ => None,
        }
    }
}

/// Stable refusal returned when an async host job misses the VM call bound.
pub const ASYNC_JOB_TIMEOUT_ERROR: &str = "plugin async job exceeded its bounded wait";

/// One plugin = one VM. Holds the QuickJS runtime + context behind a
/// mutex so cross-thread callers serialize cleanly. Cheap to clone via
/// `Arc<PluginVm>`.
pub struct PluginVm {
    connection: Mutex<connection::ConnectionSnapshot>,
    bundle_access: std::sync::Arc<crate::bundle_access::BundleAccess>,
    inner: call_mutex::CallMutex<Inner>,
    admission: std::sync::Arc<operation::Admission>,
    // Acquire before the VM lock, never while holding a VM or mux guard.
    pub(super) catalogue_gate: call_mutex::CallMutex<()>,
    methods: parking_lot::RwLock<HashSet<String>>,
    holder: Mutex<Option<(String, std::time::Instant)>>,
    runtime_inner: Mutex<Option<Inner>>,
    /// Outside `inner` on purpose. Nothing here needs the context, so reading it
    /// must not queue behind a slow call; and `host.exec` jobs are keyed by this
    /// identity, so awaiting one must not read it through the lock it releases.
    sandbox: std::sync::Arc<super::host_api::PluginSandbox>,
    plugin_id: String,
    runtime_identity: String,
    cli_binary: Option<String>,
    binary_digest: binary_digest::BinaryDigestCache,
    bundle_dir: Option<std::path::PathBuf>,
    dictation_generation: std::sync::atomic::AtomicU64,
    /// A chatBackend session's VM: it borrows its plugin VM's sandbox, transfers and sqlite pool.
    session_fork: bool,
}

struct Inner {
    // Order matters: context must be dropped before runtime.
    _ctx: Context,
    _rt: Runtime,
    // We re-create a fresh context per call would be expensive; instead the bundle's exports live as globals (`__plugin__.detectFromTitle`, ...)
    // after the initial load. `call` reads them on demand.
    bundle_source: String,
    // Manifest JSON string returned to the plugin via `host.manifest()`. Preserved across reload so the post-reload plugin still sees its declared paths.
    manifest_json: Option<String>,
}

impl PluginVm {
    pub(super) fn activate_binary_transfers(&self) {
        super::host_transfer::activate(&self.sandbox);
    }

    /// Load a plugin bundle (`plugin.js`) into a fresh QuickJS context.
    ///
    /// The bundle is expected to be a self-contained ES module that
    /// assigns its default export's fields to a `globalThis.__plugin__`
    /// object. The loader wraps the bundle's source with a tiny
    /// preamble that does this, so plugin authors don't need to know
    /// about it.
    pub fn load(plugin_id: &str, plugin_js_path: &Path) -> Result<Self, VmError> {
        crate::plugin_id::validate(plugin_id).map_err(VmError::RuntimeInit)?;
        let source = std::fs::read_to_string(plugin_js_path).map_err(|e| VmError::ReadFile {
            path: plugin_js_path.display().to_string(),
            source: e,
        })?;
        let mut vm = Self::from_source(plugin_id, source)?;
        vm.bundle_dir = plugin_js_path.parent().map(Path::to_path_buf);
        Ok(vm)
    }

    /// Like `load_with_manifest` but with an explicit sandbox policy. Used by
    /// the loader, which knows whether the plugin is bundled (unrestricted) or
    /// a user drop-in (confined).
    pub(super) fn load_with_manifest_sandboxed(
        plugin_id: &str,
        plugin_js_path: &Path,
        manifest_json: String,
        sandbox: std::sync::Arc<super::host_api::PluginSandbox>,
    ) -> Result<Self, VmError> {
        crate::plugin_id::validate_runtime(plugin_id, Some(&manifest_json))
            .map_err(VmError::RuntimeInit)?;
        let source = std::fs::read_to_string(plugin_js_path).map_err(|e| VmError::ReadFile {
            path: plugin_js_path.display().to_string(),
            source: e,
        })?;
        let mut vm = Self::from_source_sandboxed(plugin_id, source, Some(manifest_json), sandbox)?;
        vm.bundle_dir = plugin_js_path.parent().map(Path::to_path_buf);
        Ok(vm)
    }

    /// Same as `load` but with the manifest JSON also installed so the
    /// plugin can read its own declared paths via `host.manifest()`.
    pub fn load_with_manifest(
        plugin_id: &str,
        plugin_js_path: &Path,
        manifest_json: String,
    ) -> Result<Self, VmError> {
        crate::plugin_id::validate_runtime(plugin_id, Some(&manifest_json))
            .map_err(VmError::RuntimeInit)?;
        let source = std::fs::read_to_string(plugin_js_path).map_err(|e| VmError::ReadFile {
            path: plugin_js_path.display().to_string(),
            source: e,
        })?;
        let mut vm = Self::from_source_with(plugin_id, source, Some(manifest_json))?;
        vm.bundle_dir = plugin_js_path.parent().map(Path::to_path_buf);
        Ok(vm)
    }

    /// Same as `load` but takes the source string directly — used in
    /// tests and by the in-repo bundled plugin loader. Unrestricted host access.
    pub fn from_source(plugin_id: &str, bundle_source: String) -> Result<Self, VmError> {
        Self::from_source_with(plugin_id, bundle_source, None)
    }

    /// Same as `from_source`, plus a manifest JSON string the plugin can
    /// read back at runtime through `host.manifest()`. Lets plugin
    /// functions resolve their own declared paths (rule.path, sessions.rootDir,
    /// etc.) without us threading those through every call site.
    /// Unrestricted host access (tests, bundled in-repo loader). For a
    /// confined drop-in plugin, use `from_source_sandboxed`.
    pub fn from_source_with(
        plugin_id: &str,
        bundle_source: String,
        manifest_json: Option<String>,
    ) -> Result<Self, VmError> {
        crate::plugin_id::validate_runtime(plugin_id, manifest_json.as_deref())
            .map_err(VmError::RuntimeInit)?;
        Self::from_source_sandboxed(
            plugin_id,
            bundle_source,
            manifest_json,
            std::sync::Arc::new(
                super::host_api::PluginSandbox::unrestricted().with_identity(plugin_id),
            ),
        )
    }

    pub(super) fn from_source_sandboxed(
        plugin_id: &str,
        bundle_source: String,
        manifest_json: Option<String>,
        sandbox: std::sync::Arc<super::host_api::PluginSandbox>,
    ) -> Result<Self, VmError> {
        crate::plugin_id::validate_runtime(plugin_id, manifest_json.as_deref())
            .map_err(VmError::RuntimeInit)?;
        let rt = Runtime::new().map_err(|e| VmError::RuntimeInit(e.to_string()))?;
        let ctx = Context::full(&rt).map_err(|e| VmError::RuntimeInit(e.to_string()))?;

        // Normalize plugin exports to `globalThis.__plugin__` for both cjs and esm bundles.
        // esbuild builds a default-export object; we unwrap it through a tiny bootstrap IIFE.
        let bootstrap = format!(
            r#"
            globalThis.__plugin__ = (function() {{
                const module = {{ exports: {{}} }};
                const exports = module.exports;
                {source}
                // ESM default export styles esbuild may emit:
                if (module.exports.default) return module.exports.default;
                if (module.exports.__esModule && module.exports.default) return module.exports.default;
                return module.exports;
            }})();
            "#,
            source = bundle_source
        );

        let manifest_for_install = manifest_json.clone();
        let sandbox_for_install = sandbox.clone();
        ctx.with(|ctx| -> Result<(), VmError> {
            super::host_api::install(&ctx, manifest_for_install.as_deref(), sandbox_for_install)?;
            eval_source::<(), _>(&ctx, PLUGIN_PREAMBLE)
                .catch(&ctx)
                .map_err(|e| VmError::Script(format!("preamble: {e:?}")))?;
            eval_source::<(), _>(&ctx, bootstrap.clone())
                .catch(&ctx)
                .map_err(|e| VmError::Script(format!("{e:?}")))?;
            eval_source::<(), _>(&ctx, INVOKE_HELPERS)
                .catch(&ctx)
                .map_err(|e| VmError::Script(format!("invoke-helpers: {e:?}")))?;
            Ok(())
        })?;

        let methods = exported_methods(&ctx)?;
        let cli_binary = manifest_json
            .as_deref()
            .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
            .and_then(|manifest| {
                manifest
                    .get("cliBinary")
                    .or_else(|| manifest.get("binaryName"))
                    .and_then(|value| value.as_str())
                    .map(str::to_owned)
            });
        let runtime_identity = uuid::Uuid::new_v4().simple().to_string();
        sandbox.set_vm_instance(&runtime_identity);
        Ok(Self {
            connection: Mutex::new(connection::ConnectionSnapshot::default()),
            bundle_access: crate::bundle_access::BundleAccess::for_plugin(plugin_id),
            catalogue_gate: call_mutex::CallMutex::new(()),
            methods: parking_lot::RwLock::new(methods),
            holder: Mutex::new(None),
            runtime_inner: Mutex::new(None),
            admission: std::sync::Arc::new(operation::Admission::default()),
            inner: call_mutex::CallMutex::new(Inner {
                _ctx: ctx,
                _rt: rt,
                bundle_source,
                manifest_json,
            }),
            sandbox,
            plugin_id: plugin_id.to_string(),
            runtime_identity,
            cli_binary,
            binary_digest: binary_digest::BinaryDigestCache::default(),
            bundle_dir: None,
            dictation_generation: std::sync::atomic::AtomicU64::new(0),
            session_fork: false,
        })
    }

    pub(crate) fn can_access_config_path(&self, path: &str) -> bool {
        self.sandbox.can_read(path) && self.sandbox.can_write(path)
    }

    pub(crate) fn can_read_path(&self, path: &Path) -> bool {
        self.sandbox.can_read(&path.to_string_lossy())
    }

    pub(crate) fn can_read_environment(&self, name: &str) -> bool {
        self.sandbox.can_env(name)
    }

    pub fn declares_launch_spec(&self) -> bool {
        has_method(self, "buildLaunchSpec")
    }

    pub(crate) fn binary_fingerprint(&self) -> Option<String> {
        self.cli_binary
            .as_deref()
            .filter(|binary| self.sandbox.can_exec(binary))
            .and_then(|binary| {
                match crate::js_runtime::probe_bin_with_extra_dirs(
                    binary,
                    self.sandbox.extra_bin_dirs(),
                )
                .resolution
                {
                    crate::js_runtime::BinResolution::Found(path) => Some(path),
                    _ => None,
                }
            })
            .and_then(|path| self.binary_digest.digest(&path))
    }

    pub fn plugin_id(&self) -> &str {
        &self.plugin_id
    }

    /// Late-bind the host `ServiceContext` (the VM is built before it exists). First write wins.
    pub fn set_service(&self, svc: std::sync::Weak<dyn crate::host_traits::PluginHostCtx>) -> bool {
        self.sandbox.set_service(svc)
    }

    /// Resolve the live host context, if one has been bound.
    pub fn service(&self) -> Option<std::sync::Arc<dyn crate::host_traits::PluginHostCtx>> {
        self.sandbox.service()
    }

    /// Whether this plugin holds the `agent_commands` grant — drives inverse-seam handler registration.
    pub fn agent_commands_allowed(&self) -> bool {
        self.sandbox.agent_commands_allowed()
    }

    pub(super) fn lifecycle_permission_allowed(&self, permission: &str) -> bool {
        self.sandbox.lifecycle_permission_allowed(permission)
    }

    pub fn graph_events_allowed(&self) -> bool {
        self.sandbox.graph_events_allowed()
    }

    pub fn local_recording_allowed(&self) -> bool {
        self.sandbox.local_recording_allowed()
    }

    pub fn declared_secrets_granted(&self) -> bool {
        self.sandbox.declared_secrets_allowed()
    }

    pub fn settings_json(&self) -> String {
        self.sandbox.settings_json()
    }

    pub(super) fn run_gc_best_effort(&self) {
        if let Some(guard) = self.inner.try_lock() {
            guard._rt.run_gc();
        }
    }

    /// How many sandbox capabilities this plugin has been denied. Snapshot it
    /// around a plugin call: a rise means the call failed because the plugin is
    /// confined, which is a state a user has to be told about rather than a
    /// gauge that quietly stops moving.
    pub fn capability_denial_count(&self) -> u64 {
        self.sandbox.denial_count()
    }

    /// Record a host-supplied tab cwd as a sandbox read-root (no-op when unrestricted).
    pub fn grant_cwd_read_root(&self, cwd: &str) {
        self.sandbox.grant_cwd_read_root(cwd);
    }

    /// Record a host-supplied tab workspace cwd as a sandbox read root, and as a
    /// write root when the plugin holds the persisted `project_write` grant.
    pub fn grant_tab_workspace(&self, cwd: &Path) {
        self.sandbox.grant_tab_workspace(cwd);
    }

    /// Grant a root resolved once by `tab_workspace_root`, skipping the filesystem.
    pub(super) fn grant_tab_workspace_root(&self, root: std::path::PathBuf) {
        self.sandbox.grant_tab_workspace_root(root);
    }

    /// Re-stamp the plugin's settings into the existing sandbox without rebuilding the
    /// VM, so a config-only reload preserves in-memory state (open chatBackend sessions).
    pub fn reload_settings(&self, settings_json: String) {
        let disabled = super::host_exec::settings_disables_plugin(&settings_json);
        self.sandbox.set_settings(settings_json);
        self.dictation_generation
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        if disabled {
            super::host_exec::drop_plugin_jobs(self.sandbox.plugin_id());
        }
    }

    /// Re-load the plugin from a fresh source string. Used by the
    /// hot-reload path when `plugin.js` changes on disk.
    pub fn reload(&self, new_source: String) -> Result<(), VmError> {
        let _paused = self.admission.pause();
        let mut inner = self.inner.lock();
        let rt = Runtime::new().map_err(|e| VmError::RuntimeInit(e.to_string()))?;
        let ctx = Context::full(&rt).map_err(|e| VmError::RuntimeInit(e.to_string()))?;

        let bootstrap = format!(
            r#"
            globalThis.__plugin__ = (function() {{
                const module = {{ exports: {{}} }};
                const exports = module.exports;
                {source}
                if (module.exports.default) return module.exports.default;
                if (module.exports.__esModule && module.exports.default) return module.exports.default;
                return module.exports;
            }})();
            "#,
            source = new_source
        );
        let manifest_for_install = inner.manifest_json.clone();
        let sandbox_for_install = self.sandbox.clone();
        ctx.with(|ctx| -> Result<(), VmError> {
            super::host_api::install(&ctx, manifest_for_install.as_deref(), sandbox_for_install)?;
            eval_source::<(), _>(&ctx, PLUGIN_PREAMBLE)
                .catch(&ctx)
                .map_err(|e| VmError::Script(format!("preamble: {e:?}")))?;
            eval_source::<(), _>(&ctx, bootstrap)
                .catch(&ctx)
                .map_err(|e| VmError::Script(format!("{e:?}")))?;
            eval_source::<(), _>(&ctx, INVOKE_HELPERS)
                .catch(&ctx)
                .map_err(|e| VmError::Script(format!("invoke-helpers: {e:?}")))?;
            Ok(())
        })?;
        let methods = exported_methods(&ctx)?;
        inner._ctx = ctx;
        inner._rt = rt;
        inner.bundle_source = new_source;
        super::host_transfer::reload(&self.sandbox);
        *self.methods.write() = methods;
        self.dictation_generation
            .fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        drop(inner);
        *self.runtime_inner.lock() = None;
        super::host_exec::drop_plugin_jobs(self.sandbox.plugin_id());
        super::host_api::sqlite::drop_plugin_connections(self.sandbox.plugin_id());
        Ok(())
    }
}

impl Drop for PluginVm {
    fn drop(&mut self) {
        if !self.session_fork {
            super::host_transfer::revoke(&self.sandbox);
        }
        // The sandbox's id, not the VM's: that is what `host.exec`/`host.fetch`
        // keyed the jobs by when the plugin started them.
        super::host_net::drop_vm_jobs(self.sandbox.plugin_id(), &self.runtime_identity);
        super::host_exec::drop_vm_jobs(self.sandbox.plugin_id(), &self.runtime_identity);
        if !self.session_fork {
            super::host_api::sqlite::drop_plugin_connections(self.sandbox.plugin_id());
        }
    }
}

impl PluginVm {
    pub(crate) fn runtime_identity(&self) -> &str {
        &self.runtime_identity
    }

    pub(super) fn dictation_generation(&self) -> u64 {
        self.dictation_generation
            .load(std::sync::atomic::Ordering::Acquire)
    }

    pub(super) fn dictation_bundle(&self) -> Option<&Path> {
        self.bundle_dir.as_deref()
    }

    pub(super) fn dictation_child(
        &self,
        bin: &str,
        script: &Path,
        args: &[String],
    ) -> Result<super::host_exec::child::Owned, String> {
        if !self.sandbox.can_exec(bin) {
            return Err("The transcriber's process is outside its subprocess grant.".into());
        }
        let _reader = self.bundle_access.try_read().map_err(str::to_owned)?;
        let root = self
            .dictation_bundle()
            .ok_or("The transcriber has no bundle path.")?
            .canonicalize()
            .map_err(|error| error.to_string())?;
        if script.as_os_str().is_empty()
            || script
                .components()
                .any(|part| !matches!(part, std::path::Component::Normal(_)))
        {
            return Err("Use a relative worker file in the transcriber bundle.".into());
        }
        let entry = root
            .join(script)
            .canonicalize()
            .map_err(|error| error.to_string())?;
        if !entry.starts_with(&root) || !entry.is_file() || !self.can_read_path(&entry) {
            return Err("The dictation worker is outside its bundle grant.".into());
        }
        super::host_exec::spawn_dictation_child(bin, &entry, args)
    }
}

/// Record a host-composed `ctx.cwd` as a read-root grant on the plugin's
/// sandbox. Callers must only pass ctx objects the host itself assembled.
pub(super) fn grant_ctx_cwd(vm: &PluginVm, ctx: &serde_json::Value) {
    if let Some(cwd) = ctx.get("cwd").and_then(|v| v.as_str()) {
        vm.grant_cwd_read_root(cwd);
    }
}

/// Call a method on the plugin's default export.
///
/// Arguments are serialized as JSON strings on the Rust side, parsed
/// inside the JS VM, passed positionally to the plugin's function. The
/// return value is JSON-serialized inside the VM and deserialized on
/// the Rust side. Plugins that need to return `undefined` should return
/// `null` — `undefined` becomes `null` over the JSON bridge.
///
/// This lives as a free function (not a method) so callers can pass an
/// `Arc<PluginVm>` cheaply and not borrow the whole vm for the duration.
/// A call past this is worth a line: the VM mutex is held for the whole call, so
/// a plugin that blocks in a synchronous `host.exec` is not merely slow for its
/// own caller — every other call into that plugin waits behind it. Reported in
/// release builds too, because that is where a user meets it (#319, #4). A call
/// that yielded via `host.awaitJob` did not hold the VM and is not reported.
const SLOW_CALL_THRESHOLD: std::time::Duration = std::time::Duration::from_secs(1);

pub fn call_json<R: serde::de::DeserializeOwned>(
    vm: &PluginVm,
    method: &str,
    args: &[serde_json::Value],
) -> Result<R, VmError> {
    call_json_mode(vm, method, args, false)
}

pub fn call_json_interruptible<R: serde::de::DeserializeOwned>(
    vm: &PluginVm,
    method: &str,
    args: &[serde_json::Value],
    cancellation: crate::converter::ConversionCancellation,
    deadline: std::time::Instant,
) -> Result<R, VmError> {
    call_json_mode_interruptible(vm, method, args, false, Some((cancellation, deadline)))
}

pub(super) fn call_json_strict<R: serde::de::DeserializeOwned>(
    vm: &PluginVm,
    method: &str,
    args: &[serde_json::Value],
) -> Result<R, VmError> {
    call_json_mode(vm, method, args, true)
}

fn call_json_mode<R: serde::de::DeserializeOwned>(
    vm: &PluginVm,
    method: &str,
    args: &[serde_json::Value],
    strict: bool,
) -> Result<R, VmError> {
    call_json_mode_interruptible(vm, method, args, strict, None)
}

fn default_call_interrupt(
    vm: &PluginVm,
) -> (crate::converter::ConversionCancellation, std::time::Instant) {
    (
        crate::converter::ConversionCancellation::default(),
        std::time::Instant::now() + super::host_exec::wait_bound(vm.sandbox.plugin_id()),
    )
}

fn call_json_mode_interruptible<R: serde::de::DeserializeOwned>(
    vm: &PluginVm,
    method: &str,
    args: &[serde_json::Value],
    strict: bool,
    interrupt: Option<(crate::converter::ConversionCancellation, std::time::Instant)>,
) -> Result<R, VmError> {
    let operation = vm
        .admission
        .enter(interrupt.or_else(|| Some(default_call_interrupt(vm))))?;
    let args = Arguments::prepare(method, args)
        .map_err(|e| VmError::ArgSerialize(method.to_string(), e))?;
    call_prepared(vm, method, &args, strict, operation.context.clone())
}

pub(super) fn call_in_operation<R: serde::de::DeserializeOwned>(
    vm: &PluginVm,
    method: &str,
    args: &[serde_json::Value],
    context: std::sync::Arc<operation::Context>,
) -> Result<R, VmError> {
    context.check()?;
    let args = Arguments::prepare(method, args)
        .map_err(|error| VmError::ArgSerialize(method.into(), error))?;
    call_prepared_blocking(vm, method, &args, false, context)
}

pub(super) fn call_sensitive_in_operation<R: serde::de::DeserializeOwned>(
    vm: &PluginVm,
    method: &str,
    args: &mut [serde_json::Value],
    context: std::sync::Arc<operation::Context>,
) -> Result<R, VmError> {
    context.check()?;
    let prepared = Arguments::prepare_sensitive(args)
        .map_err(|error| VmError::ArgSerialize(method.into(), error))?;
    for arg in args.iter_mut() {
        crate::plugin_input::zeroize_json_value(arg);
    }
    let result = call_prepared_blocking(vm, method, &prepared, true, context);
    drop(prepared);
    vm.run_gc_best_effort();
    result
}

pub(super) fn call_records<R: serde::de::DeserializeOwned>(
    vm: &PluginVm,
    method: &str,
    args: &[serde_json::Value],
    window: &crate::jsonl_window::records::RecordWindow,
) -> Result<R, VmError> {
    let operation = vm.admission.enter(Some(default_call_interrupt(vm)))?;
    let mut args = Arguments::prepare(method, args)
        .map_err(|e| VmError::ArgSerialize(method.to_string(), e))?;
    args.window = Some(window);
    call_prepared(vm, method, &args, false, operation.context.clone())
}

fn blocking_dispatch<T>(work: impl FnOnce() -> Result<T, VmError>) -> Result<T, VmError> {
    if async_call::on_blocking_worker() {
        return work();
    }
    match tokio::runtime::Handle::try_current() {
        Err(_) => work(),
        Ok(runtime) if runtime.runtime_flavor() == tokio::runtime::RuntimeFlavor::MultiThread => {
            tokio::task::block_in_place(work)
        }
        Ok(_) => Err(VmError::OffRuntimeRequired),
    }
}

fn call_prepared<R: serde::de::DeserializeOwned>(
    vm: &PluginVm,
    method: &str,
    args: &Arguments<'_>,
    strict: bool,
    operation: std::sync::Arc<operation::Context>,
) -> Result<R, VmError> {
    blocking_dispatch(|| call_prepared_blocking(vm, method, args, strict, operation))
}

fn call_prepared_blocking<R: serde::de::DeserializeOwned>(
    vm: &PluginVm,
    method: &str,
    args: &Arguments<'_>,
    strict: bool,
    operation: std::sync::Arc<operation::Context>,
) -> Result<R, VmError> {
    if !has_method(vm, method) {
        return Err(VmError::MissingFunction(method.to_owned()));
    }
    if method == "runAgentTask" {
        operation.contain_exec_jobs();
    }
    let _operation_scope = operation::Scope::enter(operation.clone());
    let _file_lock_scope = super::host_api::FileLockCallScope::new();
    let registration = vm
        .sandbox
        .service()
        .and_then(|service| service.surface_registration(&vm.plugin_id, vm.runtime_identity()));
    let _surface_scope = crate::surface_invocation::RootScope::enter(&vm.plugin_id, registration);
    // bad drop-in can't unwind through the host and take the daemon down (#16).
    let run = std::panic::AssertUnwindSafe(|| {
        call_json_inner_interruptible::<R>(vm, method, args, strict, operation.clone())
    });
    let result = match std::panic::catch_unwind(run) {
        Ok(res) => res,
        Err(_) => Err(VmError::Script(format!(
            "{method}: plugin panicked (caught — provider isolated)"
        ))),
    };
    awaits::discard_root(vm);
    if result.is_err() {
        operation.finish_check()?;
    }
    result
}

mod awaits;
mod json_text;
use awaits::parse_await;

/// Decodes a call result; a lone surrogate becomes U+FFFD rather than failing the whole call.
fn decode_result<R: serde::de::DeserializeOwned>(
    vm: &PluginVm,
    method: &str,
    result_json: &str,
) -> Result<R, VmError> {
    let invalid =
        |error: serde_json::Error| VmError::InvalidJson(method.to_string(), error.to_string());
    match serde_json::from_str(result_json) {
        Ok(decoded) => Ok(decoded),
        Err(error) => match json_text::repair_lone_surrogates(result_json) {
            std::borrow::Cow::Borrowed(_) => Err(invalid(error)),
            std::borrow::Cow::Owned(repaired) => {
                log::warn!(
                    "[plugin-vm] plugin '{}' `{method}` returned lone UTF-16 surrogates; decoded them as U+FFFD",
                    vm.plugin_id
                );
                serde_json::from_str(&repaired).map_err(invalid)
            }
        },
    }
}

fn call_json_inner_interruptible<R: serde::de::DeserializeOwned>(
    vm: &PluginVm,
    method: &str,
    args: &Arguments<'_>,
    strict: bool,
    operation: std::sync::Arc<operation::Context>,
) -> Result<R, VmError> {
    let mut timing = (method == "runtimeStoredHistory").then(|| timing::HookTiming::new(method));
    if let Some(timing) = timing.as_mut() {
        timing.bytes = args.bytes();
        timing.enter("vm_wait");
    }
    let mut result_json = enter_call(vm, method, args, strict, operation.clone(), timing.as_mut())?;
    let mut continuations = 0;
    while let Some(pending) = parse_await(&result_json) {
        continuations += 1;
        awaits::validate(vm, method, &pending, &operation)?;
        // No guard is held here: the frame unwound to produce the marker, so the
        // context is idle and this wait costs no other caller.
        operation.check()?;
        operation.await_job(&pending.job);
        let waited = super::host_exec::wait_json_until(
            vm.sandbox.plugin_id(),
            &pending.job,
            operation.cancellation(),
            operation.deadline,
            || operation.check().is_err(),
        );
        operation.check()?;
        let job_result = match waited {
            super::host_exec::WaitResult::Completed(result) => result,
            super::host_exec::WaitResult::TimedOut => {
                awaits::discard(vm, &pending);
                return Err(VmError::AsyncJobTimedOut);
            }
        };
        if continuations > 256 {
            awaits::discard(vm, &pending);
            return Err(VmError::ContinuationLimit { limit: 256 });
        }
        let _resume = crate::surface_invocation::ResumeScope::enter(
            &pending.continuation,
            &pending.job,
            false,
        );
        result_json = resume_call(
            vm,
            method,
            &pending.continuation,
            &job_result,
            strict,
            operation.clone(),
        )?;
    }
    if let Some(timing) = timing.as_mut() {
        timing.enter("decode");
    }
    operation.finish_check()?;
    let decoded = decode_result(vm, method, &result_json);
    operation.finish_check()?;
    decoded
}

/// One entry into the context, guard taken and released around it. Every entry
/// into `_ctx` goes through `enter_call` or `resume_call`, which is what keeps a
/// single JS frame live at a time.
fn enter_call(
    vm: &PluginVm,
    method: &str,
    args: &Arguments<'_>,
    strict: bool,
    operation: std::sync::Arc<operation::Context>,
    timing: Option<&mut timing::HookTiming<'_>>,
) -> Result<String, VmError> {
    let inner = VmEntry::acquire(vm, method, &operation)?;
    if let Some(timing) = timing {
        timing.enter("execute");
    }
    let result = inner._ctx.with(|ctx| -> Result<String, VmError> {
        let plugin_obj: Value = ctx
            .globals()
            .get("__plugin__")
            .catch(&ctx)
            .map_err(|e| VmError::Script(format!("__plugin__ not present: {e:?}")))?;
        let plugin_obj = plugin_obj
            .as_object()
            .ok_or_else(|| VmError::Script("__plugin__ is not an object".into()))?;
        let _func: Function = plugin_obj
            .get(method)
            .catch(&ctx)
            .map_err(|_| VmError::MissingFunction(method.to_string()))?;

        let globals = ctx.globals();
        globals
            .set("__ct_method__", method)
            .catch(&ctx)
            .map_err(|e| VmError::Script(format!("setting method failed: {e:?}")))?;
        globals
            .set("__ct_args__", args.json.as_str())
            .catch(&ctx)
            .map_err(|e| VmError::Script(format!("setting args failed: {e:?}")))?;
        globals
            .set("__ct_raw_arg__", args.raw)
            .catch(&ctx)
            .map_err(|e| VmError::Script(format!("setting raw argument failed: {e:?}")))?;
        let result = (|| {
            if let Some(values) = args.objects {
                let objects = objects::record_arguments(&ctx, values, args.window)
                    .catch(&ctx)
                    .map_err(|e| {
                        VmError::Script(format!("constructing record arguments failed: {e:?}"))
                    })?;
                globals
                    .set("__ct_object_args__", objects)
                    .catch(&ctx)
                    .map_err(|e| {
                        VmError::Script(format!("setting record arguments failed: {e:?}"))
                    })?;
            }
            let invoke: Function = globals
                .get(if strict {
                    "__ct_invoke_strict__"
                } else {
                    "__ct_invoke__"
                })
                .catch(&ctx)
                .map_err(|e| VmError::Script(format!("__ct_invoke__ missing: {e:?}")))?;
            invoke
                .call::<_, String>(())
                .catch(&ctx)
                .map_err(|e| VmError::Script(format!("{method}: {e:?}")))
        })();
        let _ = globals.remove("__ct_args__");
        let _ = globals.remove("__ct_raw_arg__");
        let _ = globals.remove("__ct_object_args__");
        result
    });
    inner.check()?;
    result
}

fn resume_call(
    vm: &PluginVm,
    method: &str,
    continuation: &str,
    job_result: &str,
    strict: bool,
    operation: std::sync::Arc<operation::Context>,
) -> Result<String, VmError> {
    let inner = VmEntry::acquire(vm, method, &operation)?;
    let result = inner._ctx.with(|ctx| -> Result<String, VmError> {
        let globals = ctx.globals();
        globals
            .set("__ct_await_k__", continuation)
            .catch(&ctx)
            .map_err(|e| VmError::Script(format!("setting await key failed: {e:?}")))?;
        globals
            .set("__ct_await_result__", job_result)
            .catch(&ctx)
            .map_err(|e| VmError::Script(format!("setting await result failed: {e:?}")))?;
        let resume: Function = globals
            .get(if strict {
                "__ct_resume_strict__"
            } else {
                "__ct_resume__"
            })
            .catch(&ctx)
            .map_err(|e| VmError::Script(format!("__ct_resume__ missing: {e:?}")))?;
        let result = resume
            .call::<_, String>(())
            .catch(&ctx)
            .map_err(|e| VmError::Script(format!("{method}: {e:?}")));
        let _ = globals.remove("__ct_await_k__");
        let _ = globals.remove("__ct_await_result__");
        result
    });
    inner.check()?;
    result
}

/// Whether the plugin exports `method` as a function. Lets the host tell
/// "plugin doesn't implement this capability" (→ delegate to a native
/// fallback) apart from "plugin implements it and returned null/empty".
pub fn has_method(vm: &PluginVm, method: &str) -> bool {
    vm.methods.read().contains(method)
}

fn exported_methods(ctx: &Context) -> Result<HashSet<String>, VmError> {
    ctx.with(|ctx| {
        let json: String = eval_source(
            &ctx,
            r#"
            JSON.stringify((function () {
                const names = new Set();
                for (let p = globalThis.__plugin__; p; p = Object.getPrototypeOf(p)) {
                    for (const name of Object.getOwnPropertyNames(p)) {
                        if (typeof globalThis.__plugin__[name] === 'function') names.add(name);
                    }
                }
                return Array.from(names);
            })())
        "#,
        )
        .catch(&ctx)
        .map_err(|e| VmError::Script(format!("exported methods: {e:?}")))?;
        serde_json::from_str(&json)
            .map_err(|e| VmError::InvalidJson("exported methods".into(), e.to_string()))
    })
}

struct VmEntry<'a> {
    inner: call_mutex::Guard<'a, Inner>,
    _bundle_reader: Option<parking_lot::RwLockReadGuard<'a, ()>>,
    vm: &'a PluginVm,
    method: &'a str,
    started: std::time::Instant,
    waited: std::time::Duration,
    operation: std::sync::Arc<operation::Context>,
}

impl<'a> VmEntry<'a> {
    fn acquire(
        vm: &'a PluginVm,
        method: &'a str,
        operation: &std::sync::Arc<operation::Context>,
    ) -> Result<Self, VmError> {
        operation.check()?;
        let bundle_reader = vm
            .bundle_access
            .try_read()
            .map_err(|_| VmError::AdmissionBusy)?;
        let started = std::time::Instant::now();
        let previous = vm.holder.lock().clone();
        let inner = vm.inner.enter(operation)?;
        // A frame shares its call's absolute deadline; a separate wall-clock frame
        // cap killed bounded projections and completed native calls under load.
        let interrupt = operation.clone();
        inner
            ._rt
            .set_interrupt_handler(Some(Box::new(move || interrupt.check().is_err())));
        let waited = started.elapsed();
        let started = std::time::Instant::now();
        *vm.holder.lock() = Some((method.to_owned(), started));
        if waited > std::time::Duration::from_millis(100) {
            log::debug!(
                "[plugin-vm] {}.{} waited={}ms holder={:?}",
                vm.plugin_id,
                method,
                waited.as_millis(),
                previous.map(|(name, since)| (name, since.elapsed().as_millis()))
            );
        }
        Ok(Self {
            inner,
            _bundle_reader: bundle_reader,
            vm,
            method,
            started,
            waited,
            operation: operation.clone(),
        })
    }

    fn check(&self) -> Result<(), VmError> {
        self.operation.check()
    }
}

impl std::ops::Deref for VmEntry<'_> {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.inner
    }
}

impl Drop for VmEntry<'_> {
    fn drop(&mut self) {
        self.inner._rt.set_interrupt_handler(None);
        let held = self.started.elapsed();
        if held >= SLOW_CALL_THRESHOLD {
            log::warn!(
                "{}",
                timing_line(&self.vm.plugin_id, self.method, self.waited, held)
            );
        } else if self.method == "sessionJsonlPath"
            || self.method == "statusBubble"
            || self.waited > std::time::Duration::from_millis(100)
            || held > std::time::Duration::from_millis(50)
        {
            log::debug!(
                "{}",
                timing_line(&self.vm.plugin_id, self.method, self.waited, held)
            );
        }
        *self.vm.holder.lock() = None;
    }
}

fn timing_line(
    plugin: &str,
    method: &str,
    waited: std::time::Duration,
    held: std::time::Duration,
) -> String {
    format!(
        "[plugin-vm] {plugin}.{method} waited={}ms held={}ms",
        waited.as_millis(),
        held.as_millis()
    )
}

#[cfg(test)]
mod tests;
