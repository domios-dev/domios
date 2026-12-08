//! The emulation gate on a real socket: a withheld capture reply keeps input and other captures
//! off the wire, and an abandoned capture keeps the gate until Chrome answers or detaches.

use super::*;

const FAILURE_BOUND: Duration = Duration::from_secs(5);
const SHORT: Duration = Duration::from_millis(150);

async fn next_request(chrome: &mut FakeChrome) -> Value {
    tokio::time::timeout(FAILURE_BOUND, chrome.inbound.recv())
        .await
        .expect("request within the failure bound")
        .expect("fake chrome is alive")
}

async fn open_page(chrome: &FakeChrome) -> PageChannel {
    PageChannel::new(
        CdpClient::connect(&chrome.endpoint).await.unwrap(),
        "S".into(),
        "T".into(),
    )
}

fn press(page: &PageChannel) -> tokio::task::JoinHandle<Result<Vec<Value>, CdpError>> {
    let page = page.clone();
    tokio::spawn(async move {
        page.send_batch(vec![(
            "Input.dispatchMouseEvent",
            json!({"type": "mousePressed"}),
        )])
        .await
    })
}

fn capture(page: &PageChannel, deadline: Duration) -> tokio::task::JoinHandle<Reply> {
    let page = page.clone();
    tokio::spawn(async move {
        page.send_with_deadline("Page.captureScreenshot", json!({}), deadline)
            .await
    })
}

#[tokio::test]
async fn browser_cdp_withheld_capture_keeps_input_and_captures_off_the_wire() {
    let mut chrome = fake_chrome().await;
    let page = open_page(&chrome).await;
    let first = capture(&page, COMMAND_DEADLINE);
    let withheld = next_request(&mut chrome).await;
    assert_eq!(withheld["method"], "Page.captureScreenshot");
    let input = press(&page);
    let second = capture(&page, COMMAND_DEADLINE);
    let blocked = page
        .send_with_deadline("Input.insertText", json!({"text": "x"}), SHORT)
        .await;
    assert!(matches!(blocked, Err(CdpError::Deadline(_))), "{blocked:?}");
    assert!(chrome.inbound.try_recv().is_err());

    chrome.reply(&withheld, json!({"result": {"data": ""}}));
    first.await.unwrap().unwrap();
    let mut methods = Vec::new();
    for _ in 0..2 {
        let request = next_request(&mut chrome).await;
        methods.push(request["method"].as_str().unwrap().to_string());
        chrome.reply(&request, json!({"result": {}}));
    }
    methods.sort();
    assert_eq!(
        methods,
        ["Input.dispatchMouseEvent", "Page.captureScreenshot"]
    );
    input.await.unwrap().unwrap();
    second.await.unwrap().unwrap();
    assert!(chrome.inbound.try_recv().is_err());
}

#[tokio::test]
async fn browser_cdp_abandoned_capture_holds_the_gate_until_late_reply_or_detach() {
    let mut chrome = fake_chrome().await;
    let page = open_page(&chrome).await;

    let caller = capture(&page, SHORT);
    let late = next_request(&mut chrome).await;
    assert!(matches!(caller.await.unwrap(), Err(CdpError::Deadline(_))));
    assert!(!page.emulation_gate.is_free());
    let input = press(&page);
    chrome.reply(&late, json!({"result": {"data": ""}}));
    let request = next_request(&mut chrome).await;
    assert_eq!(request["method"], "Input.dispatchMouseEvent");
    chrome.reply(&request, json!({"result": {}}));
    input.await.unwrap().unwrap();

    let caller = capture(&page, SHORT);
    let wedged = next_request(&mut chrome).await;
    assert_eq!(wedged["method"], "Page.captureScreenshot");
    assert!(matches!(caller.await.unwrap(), Err(CdpError::Deadline(_))));
    assert!(!page.emulation_gate.is_free());
    let input = press(&page);
    chrome
        .outbound
        .send(Message::text(
            json!({"method": "Target.detachedFromTarget", "params": {"sessionId": "S"}})
                .to_string(),
        ))
        .unwrap();
    let request = next_request(&mut chrome).await;
    assert_eq!(request["method"], "Input.dispatchMouseEvent");
    chrome.reply(&request, json!({"result": {}}));
    input.await.unwrap().unwrap();
}

#[tokio::test]
async fn browser_cdp_exclusive_commands_never_pipeline_in_a_batch() {
    let chrome = fake_chrome().await;
    let page = open_page(&chrome).await;
    let batched = page
        .send_batch(vec![
            ("Input.dispatchMouseEvent", json!({"type": "mouseMoved"})),
            ("Page.captureScreenshot", json!({})),
        ])
        .await;
    assert!(
        matches!(batched, Err(CdpError::Malformed(_))),
        "{batched:?}"
    );
    assert!(page.emulation_gate.is_free());
}
