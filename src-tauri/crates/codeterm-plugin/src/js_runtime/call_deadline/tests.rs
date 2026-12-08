use super::*;

#[test]
fn every_plugin_call_gets_the_standard_minute_and_transcription_outlasts_it() {
    assert_eq!(
        super::super::host_exec::wait_bound("call-deadline-fixture"),
        STANDARD
    );
    assert_eq!(LongCall::Transcription.bound(), Duration::from_secs(300));
    assert!(LongCall::Transcription.bound() > STANDARD);
    assert_eq!(LongCall::Compaction.bound(), Duration::from_secs(300));
    assert!(LongCall::Compaction.bound() > STANDARD);
    let now = Instant::now();
    for call in [LongCall::Transcription, LongCall::Compaction] {
        let (cancellation, deadline) = call.interrupt_from(now);
        assert_eq!(deadline, now + call.bound());
        assert!(!cancellation.is_cancelled());
    }
}
