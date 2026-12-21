use super::*;
use crate::service::test_fixture::ServiceFixture;

type Peer = BufReader<DuplexStream>;

pub(super) struct MockTurn {
    peer: Option<Peer>,
    steer: Option<tokio::task::JoinHandle<(Peer, Value)>>,
    busy: Value,
}

async fn request(peer: &mut Peer) -> Value {
    let mut line = String::new();
    assert!(peer.read_line(&mut line).await.unwrap() > 0);
    serde_json::from_str(&line).unwrap()
}

async fn reply(peer: &mut Peer, request: &Value, result: Value) {
    let reply = json!({"id":request["id"], "result":result});
    peer.get_mut()
        .write_all(format!("{reply}\n").as_bytes())
        .await
        .unwrap();
}

fn bounded<T>(work: impl std::future::Future<Output = T>) -> T {
    crate::async_runtime::block_on(async {
        tokio::time::timeout(Duration::from_secs(5), work)
            .await
            .expect("mock turn reaches its next protocol boundary")
    })
}

pub(super) fn track_turn_tasks(fixture: &ServiceFixture) {
    fixture
        .service
        .extensions
        .get_or_init(turn_requests::TestTurnTasks::default);
}

pub(super) fn settle_turn_tasks(fixture: &ServiceFixture, tab: &str, session: &Session) {
    await_owner_idle(fixture, tab);
    fixture
        .service
        .ext::<turn_requests::TestTurnTasks>()
        .0
        .wait(tab, Duration::from_secs(5));
    await_owner_idle(fixture, tab);
    assert!(session.turn_requests.lock().is_empty());
}

impl MockTurn {
    pub(super) fn start(
        fixture: &ServiceFixture,
        tab: &str,
        peer: DuplexStream,
    ) -> (Arc<Session>, Self) {
        track_turn_tasks(fixture);
        let session = submit_busy_turn(&fixture.service, tab);
        let mut peer = BufReader::new(peer);
        let busy = bounded(request(&mut peer));
        (
            session,
            Self {
                peer: Some(peer),
                steer: None,
                busy,
            },
        )
    }

    pub(super) fn expect_steer(&mut self, outcome: &'static str) {
        let mut peer = self.peer.take().unwrap();
        self.steer = Some(crate::async_runtime::spawn(async move {
            let steer = request(&mut peer).await;
            reply(&mut peer, &steer, json!({"outcome":outcome})).await;
            (peer, steer)
        }));
    }

    pub(super) fn joined(&mut self) -> Value {
        let task = self.steer.as_mut().unwrap();
        let result = bounded(task);
        self.steer = None;
        let (peer, steer) = result.unwrap();
        self.peer = Some(peer);
        steer
    }

    pub(super) fn end_busy(&mut self) {
        bounded(reply(
            self.peer.as_mut().unwrap(),
            &self.busy,
            json!({"stopReason":"end_turn"}),
        ));
    }

    pub(super) fn next(&mut self) -> Value {
        bounded(request(self.peer.as_mut().unwrap()))
    }

    pub(super) fn accept(&mut self, request: &Value) {
        self.reply_with(request, json!({}));
    }

    pub(super) fn reply_with(&mut self, request: &Value, result: Value) {
        bounded(reply(self.peer.as_mut().unwrap(), request, result));
    }

    pub(super) fn finish(&mut self, fixture: &ServiceFixture, tab: &str, session: &Session) {
        settle_turn_tasks(fixture, tab, session);
        assert!(queued(&fixture.service, tab).is_empty());
        assert_nothing_written(self.peer.as_mut().unwrap());
    }
}

impl Drop for MockTurn {
    fn drop(&mut self) {
        if let Some(task) = self.steer.take() {
            task.abort();
            let _ = crate::async_runtime::block_on(task);
        }
    }
}
