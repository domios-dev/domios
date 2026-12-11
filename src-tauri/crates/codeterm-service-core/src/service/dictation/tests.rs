use super::*;
use crate::multiplexer::state::MultiplexerState;
use crate::service::test_fixture::ServiceFixture;
use async_trait::async_trait;
use codeterm_plugin::transcribe::{TranscribeError, Transcriber, TranscriberStatus, Transcript};

struct NativeFixture;

#[async_trait]
impl Transcriber for NativeFixture {
    fn id(&self) -> &str {
        "native"
    }
    fn supports_dictation(&self) -> bool {
        true
    }
    async fn status(&self) -> TranscriberStatus {
        TranscriberStatus::Ready
    }
    async fn start_dictation(&self) -> DictationAdmission {
        DictationAdmission::Ready(Box::new(Self))
    }
    async fn transcribe(
        &self,
        _path: &std::path::Path,
        _language: &str,
    ) -> Result<Transcript, TranscribeError> {
        Err(TranscribeError::Empty)
    }
}

#[async_trait]
impl DictationSession for NativeFixture {
    async fn update(&mut self, pcm: Vec<u8>, finish: bool) -> Result<DictationSegment, String> {
        Ok(if finish {
            DictationSegment {
                committed: "final speech".into(),
                provisional: String::new(),
            }
        } else {
            assert_eq!(pcm, [7, 8]);
            DictationSegment {
                committed: String::new(),
                provisional: "interim speech".into(),
            }
        })
    }

    async fn close(self: Box<Self>) {}
}

#[tokio::test]
async fn native_session_returns_pre_stop_text_and_finishes_once() {
    let (mut mux, _) = MultiplexerState::new();
    let workspace = mux.create_workspace("Fixture".into(), None);
    let tab = mux.create_tab(&workspace.id).unwrap();
    let fixture = ServiceFixture::new(mux);
    let svc = Arc::new(fixture.service.clone());
    svc.ext::<Arc<TranscribeRegistry>>()
        .register("native", Arc::new(NativeFixture));
    assert!(matches!(
        svc.start_dictation(
            "client",
            DictationStart {
                session: "session".into(),
                tab_id: tab.clone(),
                remote_peer_id: None,
            }
        )
        .await,
        DictationStartResult::Ready
    ));
    let sessions = svc.ext::<DictationSessions>();
    assert!(sessions
        .frame("other", "session", 1, vec![7, 8], false)
        .await
        .is_err());
    assert!(sessions
        .frame("client", "session", 2, vec![7, 8], false)
        .await
        .is_err());
    assert!(sessions
        .frame("client", "session", 1, vec![0; MAX_PCM_BYTES + 2], false)
        .await
        .is_err());
    let partial = sessions
        .frame("client", "session", 1, vec![7, 8], false)
        .await
        .unwrap();
    assert_eq!(
        (
            partial.update.session.as_str(),
            partial.update.sequence,
            partial.update.provisional.as_str(),
            partial.update.is_final
        ),
        ("session", 1, "interim speech", false)
    );
    assert!(sessions
        .frame("client", "session", 1, vec![7, 8], false)
        .await
        .is_err());
    let final_update = sessions
        .frame("client", "session", 2, Vec::new(), true)
        .await
        .unwrap();
    assert!(final_update.update.is_final);
    assert_eq!(final_update.update.committed, "final speech");
    assert!(sessions
        .frame("client", "session", 2, Vec::new(), true)
        .await
        .is_err());
}

#[tokio::test]
async fn exact_cancellation_keeps_the_slot_until_its_owner_releases_it() {
    let sessions = DictationSessions::default();
    let mut claim = sessions.claim("client", "old").unwrap();
    sessions.cancel("other", "old");
    sessions.cancel("client", "new");
    assert!(!*claim.cancellation.borrow());
    sessions.cancel("client", "old");
    claim.cancellation.changed().await.unwrap();
    assert!(sessions.claim("client", "new").is_err());
    assert!(sessions
        .frame("client", "old", 1, vec![0, 0], false)
        .await
        .is_err());
    drop(claim);
    let next = sessions.claim("client", "new").unwrap();
    sessions.cancel("client", "old");
    assert!(!*next.cancellation.borrow());
}

#[tokio::test]
async fn remote_peer_dictation_runs_on_local_transcriber_and_tracks_plugin_authority() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = Arc::new(fixture.service.clone());
    svc.ext::<Arc<TranscribeRegistry>>()
        .register("native", Arc::new(NativeFixture));

    assert!(matches!(
        svc.start_dictation(
            "client",
            DictationStart {
                session: "remote-1".into(),
                tab_id: "remote-tab-1".into(),
                remote_peer_id: Some("peer-vps".into()),
            }
        )
        .await,
        DictationStartResult::Ready
    ));
    let sessions = svc.ext::<DictationSessions>();
    let partial = sessions
        .frame("client", "remote-1", 1, vec![7, 8], false)
        .await
        .unwrap();
    assert_eq!(partial.update.provisional, "interim speech");
    let final_update = sessions
        .frame("client", "remote-1", 2, Vec::new(), true)
        .await
        .unwrap();
    assert!(final_update.update.is_final);
    assert_eq!(final_update.update.committed, "final speech");

    // Composite mesh:<peer>/<tab> targets without remote_peer_id also resolve to the local transcriber.
    assert!(matches!(
        svc.start_dictation(
            "client",
            DictationStart {
                session: "remote-2".into(),
                tab_id: "mesh:peer-vps/remote-tab-2".into(),
                remote_peer_id: None,
            }
        )
        .await,
        DictationStartResult::Ready
    ));
    // Replacing the local transcriber still fences an active remote-target dictation session.
    svc.ext::<Arc<TranscribeRegistry>>()
        .register("native", Arc::new(NativeFixture));
    assert!(sessions
        .frame("client", "remote-2", 1, vec![7, 8], false)
        .await
        .is_err());
}

#[tokio::test]
async fn missing_local_tab_and_malformed_remote_targets_are_refused() {
    let (mux, _) = MultiplexerState::new();
    let fixture = ServiceFixture::new(mux);
    let svc = Arc::new(fixture.service.clone());
    svc.ext::<Arc<TranscribeRegistry>>()
        .register("native", Arc::new(NativeFixture));

    let missing_local = svc
        .start_dictation(
            "client",
            DictationStart {
                session: "local-missing".into(),
                tab_id: "closed-local-tab".into(),
                remote_peer_id: None,
            },
        )
        .await;
    assert!(matches!(
        missing_local,
        DictationStartResult::Unavailable { ref reason } if reason.contains("no longer open")
    ));

    for (tab_id, remote_peer_id) in [
        ("tab-1", Some("")),
        ("", Some("peer-vps")),
        ("tab 1", Some("peer-vps")),
        ("tab-1", Some("peer\nvps")),
        ("tab/1", Some("peer-vps")),
        ("mesh:peer-other/tab-1", Some("peer-vps")),
        ("mesh:broken", None),
        ("mesh:/tab-1", None),
        ("mesh:peer-vps/", None),
        ("mesh:peer-vps/tab?x=1", None),
    ] {
        let result = svc
            .start_dictation(
                "client",
                DictationStart {
                    session: "invalid-remote".into(),
                    tab_id: tab_id.into(),
                    remote_peer_id: remote_peer_id.map(str::to_owned),
                },
            )
            .await;
        assert!(
            matches!(result, DictationStartResult::Unavailable { .. }),
            "expected Unavailable for tab_id={tab_id:?}, remote_peer_id={remote_peer_id:?}, got {result:?}"
        );
    }
}
