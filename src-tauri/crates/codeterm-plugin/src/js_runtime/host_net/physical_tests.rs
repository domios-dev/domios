use super::*;
use codeterm_decision::{physical, DecisionError};
use std::sync::{
    atomic::{AtomicUsize, Ordering},
    Arc,
};

struct Meter(AtomicUsize);
impl physical::RequestObserver for Meter {
    fn before_request(&self) -> Result<(), DecisionError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }
}

#[test]
fn decision_physical_scope_keeps_default_fetch_client_unchanged() {
    let default = fetch_client().unwrap() as *const reqwest::Client;
    let scope = physical::RequestScope::enter(Arc::new(Meter(AtomicUsize::new(0))));
    let decision = fetch_client().unwrap() as *const reqwest::Client;
    let error = fetch_client()
        .unwrap()
        .get("http://[invalid?token=opaque-secret")
        .build()
        .unwrap_err();
    assert_eq!(transport_error("request failed", error), "request failed");
    assert_ne!(decision, default);
    assert_eq!(fetch_client().unwrap() as *const reqwest::Client, decision);
    drop(scope);
    assert_eq!(fetch_client().unwrap() as *const reqwest::Client, default);
}

#[test]
fn decision_physical_async_fetch_propagates_scope_and_deadline() {
    let _guard = crate::js_runtime::PROCESS_TEST_LOCK.lock();
    struct BoundedMeter {
        calls: AtomicUsize,
        deadline: std::time::Instant,
    }
    impl physical::RequestObserver for BoundedMeter {
        fn before_request(&self) -> Result<(), DecisionError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            Ok(())
        }
        fn deadline(&self) -> Option<std::time::Instant> {
            Some(self.deadline)
        }
    }
    let meter = Arc::new(BoundedMeter {
        calls: AtomicUsize::new(0),
        deadline: std::time::Instant::now() + Duration::from_secs(2),
    });
    let scope = physical::RequestScope::enter(meter.clone());
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let server = std::thread::spawn(move || {
        use std::io::{Read, Write};
        let (mut stream, _) = listener.accept().unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut bytes = [0; 2048];
        assert!(stream.read(&mut bytes).unwrap() > 0);
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
            .unwrap();
    });
    let opts = serde_json::json!({"url": url, "timeoutMs": 30000}).to_string();
    let request = request_builder(
        fetch_client().unwrap(),
        &serde_json::from_str(&opts).unwrap(),
    )
    .build()
    .unwrap();
    assert!(request.timeout().unwrap() <= &Duration::from_secs(2));
    let started: serde_json::Value =
        serde_json::from_str(&start("physical-async", None, &opts)).unwrap();
    drop(scope);
    let super::super::host_exec::WaitResult::Completed(done) =
        super::super::host_exec::wait_json("physical-async", started["jobId"].as_str().unwrap())
    else {
        panic!("fetch event did not complete before its failure deadline");
    };
    let done: serde_json::Value = serde_json::from_str(&done).unwrap();
    server.join().unwrap();
    assert!(done.get("error").is_none(), "fetch completion: {done}");
    assert_eq!(done["status"], 200);
    assert_eq!(done["body"], "ok");
    assert_eq!(meter.calls.load(Ordering::SeqCst), 1);
    assert!(physical::current().is_none());
}

#[test]
fn decision_physical_fetch_workers_propagate_call_scope() {
    let meter = Arc::new(Meter(AtomicUsize::new(0)));
    let scope = physical::RequestScope::enter(meter.clone());
    let malformed: serde_json::Value = serde_json::from_str(&run("{}")).unwrap();
    assert!(malformed["error"].is_string());
    assert_eq!(meter.0.load(Ordering::SeqCst), 0);
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}/", listener.local_addr().unwrap());
    let serve = std::thread::spawn(move || {
        use std::io::{Read, Write};
        let (mut stream, _) = listener.accept().unwrap();
        let mut buf = [0; 2048];
        assert!(stream.read(&mut buf).unwrap() > 0);
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
            .unwrap();
    });
    let opts = serde_json::json!({"url": url}).to_string();
    let result: serde_json::Value = serde_json::from_str(&run(&opts)).unwrap();
    assert_eq!(result["status"], 200);
    serve.join().unwrap();
    assert_eq!(meter.0.load(Ordering::SeqCst), 1);
    drop(scope);
    assert!(physical::current().is_none());
}
