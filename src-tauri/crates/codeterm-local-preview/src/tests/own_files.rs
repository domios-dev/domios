use std::path::{Path, PathBuf};

use crate::html_preview::{self, read_local_preview_file_guarded};
use crate::references::path_key;
use crate::{PreviewPolicy, PreviewRoots};

struct Layout {
    _temp: tempfile::TempDir,
    home: PathBuf,
    pads: PathBuf,
    own_pad: PathBuf,
    workspace: PathBuf,
    configured: PathBuf,
}

impl Layout {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let home = html_preview::preview_test_root(temp.path());
        let pads = home.join(".domios/runtime/agent-pads");
        let workspace = home.join("repo");
        let layout = Self {
            own_pad: pads.join("owner"),
            configured: workspace.join("restricted"),
            _temp: temp,
            home,
            pads,
            workspace,
        };
        for dir in [&layout.own_pad, &layout.workspace] {
            std::fs::create_dir_all(dir).unwrap();
        }
        layout
    }

    fn write(&self, path: PathBuf) -> PathBuf {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"fixture").unwrap();
        path
    }

    fn policy(&self, references: &[&Path]) -> PreviewPolicy {
        self.policy_in(&self.workspace, references)
    }

    fn policy_in(&self, workspace: &Path, references: &[&Path]) -> PreviewPolicy {
        PreviewPolicy::for_context(
            references.iter().map(|path| path_key(path)).collect(),
            PreviewRoots {
                configured: vec![self.configured.clone()],
                private: vec![self.home.join(".domios")],
                uploads: Vec::new(),
                own_pad: Some(self.own_pad.clone()),
                agent_pads: Some(self.pads.clone()),
                workspace: Some(workspace.to_path_buf()),
                ssh: Some(self.home.join(".ssh")),
            },
        )
        .unwrap()
    }
}

fn read(policy: &PreviewPolicy, path: &Path) -> Result<(), String> {
    read_local_preview_file_guarded(path.to_str().unwrap(), "document", |path, canonical| {
        policy.authorize(path, canonical)
    })
    .map(drop)
}

#[test]
fn own_pad_and_workspace_files_open_without_a_reference_but_stay_unwritable() {
    let layout = Layout::new();
    let policy = layout.policy(&[]).with_own_files();
    for path in [
        layout.write(layout.own_pad.join("shots/before.png")),
        layout.write(layout.workspace.join("out/after.png")),
    ] {
        assert!(policy.owns_all(&[path.to_string_lossy().into_owned()]));
        assert!(read(&policy, &path).is_ok(), "{}", path.display());
        assert!(html_preview::open_passive_media_file(path.to_str().unwrap(), &policy).is_ok());
        assert!(read(&layout.policy(&[]), &path).is_err());
        let canonical = path.canonicalize().unwrap();
        assert!(policy.authorize_write(&path, Some(&canonical)).is_err());
    }
}

#[test]
fn own_files_never_cover_secrets_private_roots_foreign_pads_or_escapes() {
    let layout = Layout::new();
    let policy = layout.policy(&[]).with_own_files();
    for path in [
        layout.own_pad.join("api-token.png"),
        layout.own_pad.join("secrets/shot.png"),
        layout.workspace.join(".env"),
        layout.workspace.join("credentials.json"),
        layout.configured.join("shot.png"),
        layout.pads.join("foreign/shot.png"),
        layout.pads.join("owner-extra/shot.png"),
        layout.home.join(".domios/config.json"),
        layout.home.join(".ssh/shot.png"),
        layout.home.join("elsewhere/shot.png"),
    ] {
        let path = layout.write(path);
        assert!(!policy.owns_all(&[path.to_string_lossy().into_owned()]));
        assert_eq!(
            read(&policy, &path).unwrap_err(),
            "Preview path is not referenced",
            "{}",
            path.display()
        );
        // A file inside an own root that resolves elsewhere is an escape, whatever its name.
        let inside = layout.own_pad.join("alias.png");
        assert!(policy
            .authorize(&inside, Some(&path.canonicalize().unwrap()))
            .is_err());
    }
    let traversal = format!("{}/../foreign/shot.png", layout.own_pad.display());
    assert!(!policy.owns_all(std::slice::from_ref(&traversal)));
    assert!(read(&policy, Path::new(&traversal)).is_err());
}

#[test]
fn refusals_tell_a_missing_own_file_from_an_unsettled_or_foreign_one() {
    let layout = Layout::new();
    let outside = layout.write(layout.home.join("elsewhere/shot.png"));
    let policy = layout
        .policy(&[])
        .with_own_files()
        .with_unsettled_inventory(Some("indexing".into()));
    assert!(read(&policy, &layout.own_pad.join("gone.png"))
        .unwrap_err()
        .starts_with("Unable to resolve preview file:"));
    assert_eq!(read(&policy, &outside).unwrap_err(), "indexing");
    assert_eq!(
        read(&policy, &layout.pads.join("foreign/gone.png")).unwrap_err(),
        "indexing",
        "the existence of another agent's file is not revealed"
    );
}

#[test]
fn working_directories_that_are_private_or_hold_everything_grant_nothing() {
    let layout = Layout::new();
    let volume = layout.home.ancestors().last().unwrap();
    for folder in [
        ".ssh",
        ".aws",
        ".claude",
        ".claude/projects",
        ".codex",
        ".gemini",
        ".config/gh",
        ".domios",
        ".domios/logs",
        ".domios/runtime",
        ".domios/runtime/agent-pads/foreign",
        ".domios/provisioned-workspaces",
        ".domios-dev",
        ".domios-dev/runtime/agent-pads",
        ".codeterm",
        "repo/.git",
        "repo/client_secrets",
        "repo/credentials",
    ] {
        let path = layout.write(layout.home.join(folder).join("note.md"));
        let policy = layout
            .policy_in(path.parent().unwrap(), &[])
            .with_own_files();
        assert_eq!(
            read(&policy, &path).unwrap_err(),
            "Preview path is not referenced",
            "{folder}"
        );
    }
    let outside = layout.write(layout.home.join("elsewhere/note.md"));
    for root in [volume, layout.home.parent().unwrap(), &layout.home] {
        let policy = layout.policy_in(root, &[]).with_own_files();
        assert!(read(&policy, &outside).is_err(), "{}", root.display());
        // What the chat names still opens from such a directory.
        assert!(read(&layout.policy_in(root, &[&outside]), &outside).is_ok());
    }
}

#[test]
fn the_home_folder_is_refused_even_when_domios_data_lives_elsewhere() {
    let layout = Layout::new();
    let data = layout.home.join("elsewhere/data");
    let note = layout.write(layout.home.join("person/Documents/note.md"));
    let home = layout.home.join("person");
    let roots = |workspace: &Path| PreviewRoots {
        configured: Vec::new(),
        private: vec![data.clone()],
        uploads: Vec::new(),
        own_pad: None,
        agent_pads: None,
        workspace: Some(workspace.to_path_buf()),
        ssh: Some(home.join(".ssh")),
    };
    let policy = |workspace: &Path| {
        PreviewPolicy::for_context(Default::default(), roots(workspace))
            .unwrap()
            .with_own_files()
    };
    assert!(read(&policy(&home), &note).is_err());
    assert!(read(&policy(note.parent().unwrap()), &note).is_ok());
}

#[test]
fn ordinary_checkouts_open_even_under_agent_homes_and_with_sensitive_sounding_names() {
    let layout = Layout::new();
    for folder in [
        ".domios/provisioned-workspaces/studio",
        ".domios-dev/provisioned-workspaces/studio/docs",
        ".codex/worktrees/1a2b/repo",
        "repo/.claude/worktrees/fix",
        "token-service",
        "password-manager",
    ] {
        let path = layout.write(layout.home.join(folder).join("shots/before.png"));
        let root = path.parent().unwrap().parent().unwrap();
        let policy = layout.policy_in(root, &[]).with_own_files();
        assert!(read(&policy, &path).is_ok(), "{folder}");
    }
}

#[test]
fn sensitive_names_need_a_reference_and_then_open_as_before() {
    let layout = Layout::new();
    let own = layout.policy(&[]).with_own_files();
    for name in [
        ".envrc",
        ".env_local",
        "prod.env",
        "prod.env.bak",
        ".git/config",
        "deploy.ppk",
        "signing.asc",
        "backup.age",
        "ssh_host_ed25519_key",
        "deploy_key",
        "apikey.txt",
        "api_key.json",
        "mysecret.json",
        "appsecrets.yaml",
        "private_key.txt",
        "auth.yaml",
        "auth.local.json",
        "oauth2.json",
        ".pgpass",
        ".my.cnf",
        ".gemini/settings.json",
    ] {
        let path = layout.write(layout.workspace.join(name));
        assert!(read(&own, &path).is_err(), "{name}");
        assert!(read(&layout.policy(&[&path]), &path).is_ok(), "{name}");
    }
    let netrc = layout.write(layout.workspace.join(".netrc"));
    assert!(read(&own, &netrc).is_err());
    for name in [
        "keyboard.png",
        "auth-flow.png",
        "environment.md",
        "monkey.md",
    ] {
        let path = layout.write(layout.workspace.join(name));
        assert!(read(&own, &path).is_ok(), "{name}");
    }
}

#[test]
fn foreign_and_short_names_never_learn_whether_a_file_exists() {
    let layout = Layout::new();
    let policy = layout.policy(&[]).with_own_files();
    layout.write(layout.workspace.join("client_secrets/present.md"));
    for path in [
        layout.workspace.join("client_secrets/present.md"),
        layout.workspace.join("client_secrets/absent.md"),
        layout.workspace.join("CLIENT~1/present.md"),
        layout.workspace.join("CLIENT~1/absent.md"),
        layout.workspace.join("CLIENT~9/absent.md"),
        layout.home.join("elsewhere/absent.md"),
    ] {
        assert_eq!(
            read(&policy, &path).unwrap_err(),
            "Preview path is not referenced",
            "{}",
            path.display()
        );
    }
    #[cfg(windows)]
    assert!(!policy.owns_all(&[r"/\server\share\probe.png".into()]));
}

#[cfg(unix)]
#[test]
fn links_inside_own_folders_stay_refused() {
    let layout = Layout::new();
    let target = layout.write(layout.home.join("elsewhere/note.md"));
    let inside = layout.write(layout.workspace.join("real/note.md"));
    let policy = layout.policy(&[]).with_own_files();
    for (name, to) in [
        ("out", target.parent().unwrap()),
        ("in", inside.parent().unwrap()),
    ] {
        let link = layout.workspace.join(name);
        std::os::unix::fs::symlink(to, &link).unwrap();
        assert!(read(&policy, &link.join("note.md")).is_err(), "{name}");
    }
    let hard = layout.workspace.join("hard.md");
    std::fs::hard_link(&target, &hard).unwrap();
    assert!(read(&policy, &hard).is_err());
}
