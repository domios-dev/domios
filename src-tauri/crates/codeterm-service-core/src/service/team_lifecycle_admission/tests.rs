use super::*;
use std::sync::mpsc;
use std::time::Duration;

#[test]
fn admission_excludes_the_same_team_but_allows_another() {
    let admissions = Arc::new(TeamAdmissions::default());
    let (held_tx, held_rx) = mpsc::channel();
    let (release_tx, release_rx) = mpsc::channel();
    let first = {
        let admissions = Arc::clone(&admissions);
        std::thread::spawn(move || {
            admissions
                .with_teams(&["team_a"], || {
                    held_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                })
                .unwrap();
        })
    };
    held_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    let same_team = admissions
        .entries
        .lock()
        .get("team_a")
        .unwrap()
        .upgrade()
        .unwrap();
    assert!(same_team.try_lock().is_none());
    admissions.with_teams(&["team_b"], || ()).unwrap();
    let (entered_tx, entered_rx) = mpsc::channel();
    let second = {
        let admissions = Arc::clone(&admissions);
        std::thread::spawn(move || {
            admissions
                .with_teams(&["team_a"], || entered_tx.send(()).unwrap())
                .unwrap();
        })
    };
    assert!(entered_rx.try_recv().is_err());
    release_tx.send(()).unwrap();
    entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();
    first.join().unwrap();
    second.join().unwrap();
}

#[test]
fn admission_rejects_missing_or_untrimmed_ids() {
    let admissions = TeamAdmissions::default();
    assert!(admissions.with_teams(&[], || ()).is_err());
    assert!(admissions.with_teams(&[""], || ()).is_err());
    assert!(admissions.with_teams(&[" team_a"], || ()).is_err());
    assert_eq!(
        admissions.with_teams(&["team_a", "team_a"], || 7),
        Ok(7)
    );
}
