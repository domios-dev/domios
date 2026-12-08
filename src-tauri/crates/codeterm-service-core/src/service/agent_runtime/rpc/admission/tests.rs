use super::*;

fn failed() -> Admission {
    Admission::Failed(RuntimeFailure::Deadline)
}

#[test]
fn echo_or_receipt_promotes_a_handed_off_request_whichever_comes_first() {
    for first in [AdmissionInput::OwnEcho, AdmissionInput::Receipt] {
        let handed = admit(&Admission::Pending, AdmissionInput::HandOff).unwrap();
        assert_eq!(handed, Admission::HandedOff);
        let written = admit(&handed, first).unwrap();
        assert_eq!(written, Admission::Written);
        for late in [
            AdmissionInput::Receipt,
            AdmissionInput::OwnEcho,
            AdmissionInput::HandOff,
            AdmissionInput::Failed(RuntimeFailure::PipeEof),
        ] {
            assert_eq!(admit(&written, late), None, "late results are no-ops");
        }
    }
}

#[test]
fn an_echo_never_admits_a_request_that_was_not_handed_off() {
    assert_eq!(admit(&Admission::Pending, AdmissionInput::OwnEcho), None);
    assert_eq!(
        admit(&Admission::Pending, AdmissionInput::Receipt),
        Some(Admission::Written)
    );
}

#[test]
fn failure_keeps_its_first_reason_and_late_proof_still_upgrades_it() {
    let refused = RuntimeFailure::PrewriteRefused("opaque".into());
    assert_eq!(
        admit(&Admission::Pending, AdmissionInput::Failed(refused.clone())),
        Some(Admission::Failed(refused))
    );
    assert_eq!(
        admit(
            &Admission::HandedOff,
            AdmissionInput::Failed(RuntimeFailure::Deadline)
        ),
        Some(failed())
    );
    assert_eq!(
        admit(&failed(), AdmissionInput::Failed(RuntimeFailure::PipeEof)),
        None
    );
    assert_eq!(admit(&failed(), AdmissionInput::HandOff), None);
    assert_eq!(
        admit(&failed(), AdmissionInput::OwnEcho),
        Some(Admission::Written)
    );
}

#[test]
fn only_the_first_prompt_of_a_launch_gets_the_cold_start_bound() {
    assert!(admission_bound(false) > admission_bound(true));
    assert_eq!(admission_bound(true), Duration::from_secs(15));
}

#[test]
fn cold_start_notice_shows_once_while_handed_off_and_clears_on_any_outcome() {
    use ColdStartNotice::*;
    assert_eq!(cold_start_notice(&Admission::Pending, false, false), Keep);
    assert_eq!(cold_start_notice(&Admission::HandedOff, false, false), Show);
    assert_eq!(cold_start_notice(&Admission::HandedOff, false, true), Keep);
    assert_eq!(cold_start_notice(&Admission::HandedOff, true, false), Keep);
    assert_eq!(cold_start_notice(&Admission::Written, false, true), Clear);
    assert_eq!(cold_start_notice(&failed(), false, true), Clear);
    assert_eq!(cold_start_notice(&Admission::Written, false, false), Keep);
}
