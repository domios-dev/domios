use super::*;

const ACTIVE: &str = "53817\n/devtools/browser/5c1a3b9e-8f0d-4f8e-9f41-2b1c0e6d7a10";

#[test]
fn browser_readiness_quick_zero_exit_with_live_tree_is_a_handoff() {
    assert_eq!(root_exit(Some(0), true, 2), RootExit::Handoff);
    for (code, awaiting_port, live) in [
        (Some(0), true, 0),
        (Some(1), true, 2),
        (None, true, 2),
        (Some(0), false, 2),
    ] {
        assert_eq!(
            root_exit(code, awaiting_port, live),
            RootExit::Exited,
            "{code:?} {awaiting_port} {live}"
        );
    }
}

#[test]
fn browser_readiness_comes_from_a_fresh_port_file() {
    let endpoint = "ws://127.0.0.1:53817/devtools/browser/5c1a3b9e-8f0d-4f8e-9f41-2b1c0e6d7a10";
    assert_eq!(
        port_file_endpoint(None, Some(ACTIVE)).as_deref(),
        Some(endpoint)
    );
    assert_eq!(
        port_file_endpoint(Some("1\nstale"), Some(ACTIVE)).as_deref(),
        Some(endpoint)
    );
    assert_eq!(port_file_endpoint(Some(ACTIVE), Some(ACTIVE)), None);
    assert_eq!(port_file_endpoint(None, Some("53817\n")), None);
    assert_eq!(port_file_endpoint(None, None), None);
}

#[test]
fn browser_readiness_profile_dir_comes_from_the_launch_args() {
    let args = ["--headless=new", "--user-data-dir=/data/p"].map(str::to_string);
    assert_eq!(profile_dir(&args), Some(PathBuf::from("/data/p")));
    assert_eq!(profile_dir(&["--user-data-dir=".to_string()]), None);
}
