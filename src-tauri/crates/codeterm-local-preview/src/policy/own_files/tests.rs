use super::*;

fn homes() -> Vec<(String, String)> {
    let home = if cfg!(windows) {
        "c:/users/ann"
    } else {
        "/home/ann"
    };
    vec![(home.into(), home.into())]
}

fn grantable(path: &str) -> bool {
    let home = if cfg!(windows) {
        "C:/Users/Ann"
    } else {
        "/home/ann"
    };
    let path: PathBuf = Path::new(home).join(path).components().collect();
    is_grantable(&path, &path, &[], &homes())
}

#[test]
fn a_private_folder_is_judged_by_its_place_in_the_home_folder() {
    for path in [
        "repo",
        "repo/.claude/skills",
        "repo/.config",
        "repo/services/gcloud",
        "repo/.aws",
        "worktrees/fix-secrets",
        "token-service",
        ".claude/worktrees/fix",
        ".codex/worktrees/1a2b/repo",
        ".domios/provisioned-workspaces/studio",
    ] {
        assert!(grantable(path), "{path}");
    }
    for path in [
        "",
        ".ssh",
        ".aws",
        ".claude",
        ".claude/skills",
        ".claude/worktrees",
        ".codex/sessions",
        ".config/gh",
        ".domios",
        ".domios/logs",
        ".domios/provisioned-workspaces",
        ".domios-dev/runtime/agent-pads",
        "repo/.git",
        "repo/.git/hooks",
    ] {
        assert!(!grantable(path), "{path}");
    }
}

#[cfg(windows)]
#[test]
fn a_mapped_share_is_a_project_root_but_a_whole_disk_or_the_home_is_not() {
    let grants = |root: &str, spelled: &str, homes: &[(String, String)]| {
        is_grantable(Path::new(root), Path::new(spelled), &[], homes)
    };
    let local = homes();
    assert!(grants(r"\\?\UNC\server\projects\", r"Z:\", &local));
    assert!(grants(r"\\?\UNC\server\projects\repo", r"Z:\repo", &local));
    for hidden in ["c$", "ADMIN$", "backup$"] {
        let root = format!(r"\\?\UNC\server\{hidden}\");
        assert!(!grants(&root, r"Z:\", &local), "{hidden}");
    }
    assert!(!grants(r"\\?\D:\", r"D:\", &local));

    let network = [("h:/".to_owned(), "unc/server/ann".to_owned())];
    assert!(!grants(r"\\?\UNC\server\ann\", r"H:\", &network));
    assert!(!grants(r"\\?\UNC\server\ann\", r"Z:\", &network));
    assert!(!grants(r"\\?\UNC\server\ann\.ssh", r"H:\.ssh", &network));
    assert!(grants(r"\\?\UNC\server\ann\repo", r"H:\repo", &network));
}

#[cfg(windows)]
#[test]
fn network_folders_keep_the_drive_letter_and_local_ones_use_the_resolved_path() {
    let share = OwnFolder::new(
        PathBuf::from(r"\\?\UNC\server\projects\"),
        &[Path::new(r"Z:\")],
        Vec::new(),
    );
    assert_eq!(share.locate(Path::new("Z:/shots/a.png")), None);
    let linked = OwnFolder::new(
        PathBuf::from(r"\\?\D:\Real\Repo"),
        &[Path::new(r"C:\Link\Repo")],
        Vec::new(),
    );
    assert_eq!(
        linked.locate(Path::new("c:/link/repo/Shots/A.png")),
        Some(PathBuf::from(r"D:\Real\Repo\Shots\A.png"))
    );
    assert_eq!(linked.locate(Path::new("D:/Real/Repo/A.png")), None);
}

#[cfg(windows)]
#[test]
fn the_host_may_name_a_network_home_but_a_request_may_not() {
    let home = Path::new(r"\\server\people\ann");
    assert_eq!(super::super::known_root(home).unwrap(), home);
    assert!(checked_path(r"\\server\people\ann\shot.png").is_err());
    for refused in [
        r"\\server\people\..\ann",
        r"people\ann",
        r"C:\people\..\ann",
    ] {
        assert!(super::super::known_root(Path::new(refused)).is_err());
    }
}
