use super::*;

const OLD: &str = "build-old";
const NEW: &str = "build-new";

#[test]
fn a_new_client_meeting_a_half_swapped_install_waits_as_updating_then_attaches() {
    // The installer wrote the client and server but not yet their inventory.
    assert_eq!(
        decide(NEW, Installed::Mismatched),
        InstallDecision::Updating
    );
    assert_eq!(
        decide(NEW, Installed::Unreadable),
        InstallDecision::Updating
    );
    // The inventory lands: the pair now names this client's own build.
    assert_eq!(
        decide(
            NEW,
            Installed::Consistent {
                build: NEW,
                client_replaced: true,
            }
        ),
        InstallDecision::Attach
    );
}

#[test]
fn an_old_client_meeting_a_newer_installed_pair_hands_over_or_waits_never_fails() {
    assert_eq!(
        decide(
            OLD,
            Installed::Consistent {
                build: NEW,
                client_replaced: true,
            }
        ),
        InstallDecision::Handover
    );
    // The newer server landed before the newer client binary.
    assert_eq!(
        decide(OLD, Installed::Mismatched),
        InstallDecision::Updating
    );
}

#[test]
fn the_relaunched_client_attaches_so_hand_over_never_loops() {
    assert_eq!(
        decide(
            NEW,
            Installed::Consistent {
                build: NEW,
                client_replaced: false,
            }
        ),
        InstallDecision::Attach
    );
}

#[test]
fn an_unchanged_client_binary_never_hands_over_to_itself() {
    // A pair naming another build around this very client binary (a DEV pairing) keeps today's attach.
    assert_eq!(
        decide(
            OLD,
            Installed::Consistent {
                build: NEW,
                client_replaced: false,
            }
        ),
        InstallDecision::Attach
    );
    assert_eq!(
        decide(
            UNKNOWN_BUILD,
            Installed::Consistent {
                build: NEW,
                client_replaced: true,
            }
        ),
        InstallDecision::Attach
    );
}

#[test]
fn skewed_verification_errors_become_updating_and_others_stay_refusals() {
    let skewed = startup_failure(&mismatched("opaque mismatch"));
    assert_eq!(skewed.transient(), Some(TransientStart::ServerUpdating));
    assert_eq!(skewed.message(), "opaque mismatch");
    let unread = startup_failure(&unreadable(io::Error::new(
        io::ErrorKind::InvalidData,
        "opaque parse",
    )));
    assert_eq!(unread.transient(), Some(TransientStart::ServerUpdating));
    let plain = startup_failure(&io::Error::new(
        io::ErrorKind::PermissionDenied,
        "opaque refusal",
    ));
    assert_eq!(plain.transient(), None);
}
