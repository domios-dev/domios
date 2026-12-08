use super::*;
use crate::host_traits::PluginHostCtx;
use crate::js_runtime::chatbackend::session;
use crate::js_runtime::host_compute::tests::AnalyticsHost;
use crate::js_runtime::vm::{call_json, PluginVm};
use crate::js_runtime::PROCESS_TEST_LOCK as TEST_LOCK;

const PLUGIN: &str = "io-session-fetch";

const SOURCE: &str = r#"module.exports = {
    request(request) {
        return host.io.run((function* () {
            try {
                return yield request;
            }
            catch (error) {
                return { error: String(error) };
            }
        })());
    }
};
"#;

fn start_fetch(vm: &PluginVm, url: &str) -> String {
    let started: Value = call_json(
        vm,
        "request",
        &[json!({"op":"fetchStart","options":{"url":url,"timeoutMs":30000}})],
    )
    .unwrap();
    started["jobId"]
        .as_str()
        .unwrap_or_else(|| panic!("fetch start: {started}"))
        .to_owned()
}

fn start_fetch_in_session(session_vm: &PluginVm, url: &str) -> String {
    let _scope = session::enter(
        Some(session_vm.session_owner()),
        Arc::new(tokio::sync::Notify::new()),
    );
    start_fetch(session_vm, url)
}

fn poll(job: &str) -> Value {
    serde_json::from_str(&host_exec::poll(PLUGIN, job)).unwrap()
}

#[test]
fn closing_a_session_ends_its_fetches_and_spares_the_parent_and_sibling_sessions() {
    let _guard = TEST_LOCK.lock();
    // Never accepted: requests stay in flight until the listener drops at test end.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/hold", listener.local_addr().unwrap());
    let sandbox = Arc::new(PluginSandbox::unrestricted().with_identity(PLUGIN));
    let manifest = json!({"id":PLUGIN,"version":"0.0.0","hostIoJobs":true,"displayName":"Fixture"});
    let parent =
        PluginVm::from_source_sandboxed(PLUGIN, SOURCE.into(), Some(manifest.to_string()), sandbox)
            .unwrap();
    let service: Arc<dyn PluginHostCtx> = Arc::new(AnalyticsHost::default());
    assert!(parent.set_service(Arc::downgrade(&service)));
    let closing = parent.fork_session().unwrap();
    let sibling = parent.fork_session().unwrap();

    let parent_fetch = start_fetch(&parent, &url);
    let closing_fetch = start_fetch_in_session(&closing, &url);
    let sibling_fetch = start_fetch_in_session(&sibling, &url);
    assert_eq!(poll(&closing_fetch)["done"], false);

    drop(closing);

    let closed = poll(&closing_fetch);
    assert_eq!(closed["error"], "job not found", "{closed}");
    assert_eq!(poll(&parent_fetch)["done"], false);
    assert_eq!(poll(&sibling_fetch)["done"], false);
    host_exec::drop_plugin_jobs(PLUGIN);
}
