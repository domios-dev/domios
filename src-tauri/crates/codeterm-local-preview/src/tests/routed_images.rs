use std::path::{Path, PathBuf};

use codeterm_types::agent::chat_types::ChatMsg;

use crate::html_preview::{self, read_image_artifact_file};
use crate::references::{named_images, path_key, referenced_paths};
use crate::{artifact_directive::serialize_artifact, PreviewPolicy, PreviewRoots};

const NOT_REFERENCED: &str = "Preview path is not referenced";
const PRIVATE: &str = "Preview path is private";

struct Machine {
    _temp: tempfile::TempDir,
    home: PathBuf,
    pads: PathBuf,
}

impl Machine {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let home = html_preview::preview_test_root(temp.path());
        let pads = home.join(".domios/runtime/agent-pads");
        std::fs::create_dir_all(pads.join("owner")).unwrap();
        std::fs::create_dir_all(home.join("repo")).unwrap();
        Self {
            _temp: temp,
            home,
            pads,
        }
    }

    fn file(&self, relative: &str) -> PathBuf {
        let path = self.home.join(relative);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, b"fixture").unwrap();
        path
    }

    /// A chat whose transcript names nothing, with `granted` recorded by the host.
    fn policy(&self, granted: &[&Path]) -> PreviewPolicy {
        PreviewPolicy::for_context(
            Default::default(),
            PreviewRoots {
                configured: vec![self.home.join("restricted")],
                private: vec![self.home.join(".domios")],
                uploads: Vec::new(),
                own_pad: Some(self.pads.join("owner")),
                agent_pads: Some(self.pads.clone()),
                workspace: Some(self.home.join("repo")),
                ssh: Some(self.home.join(".ssh")),
            },
        )
        .unwrap()
        .with_owner_images(granted.iter().map(|path| path_key(path)).collect())
    }
}

/// The spelling a real read resolves to, verbatim-prefixed on Windows.
fn resolved(path: &Path) -> PathBuf {
    path.canonicalize().unwrap()
}

fn read(policy: &PreviewPolicy, path: &Path) -> Result<(), String> {
    policy.authorize_image(path, Some(&resolved(path)))
}

fn tag(kind: &str, path: &str) -> String {
    serialize_artifact(kind, &[path.to_owned()]).unwrap()
}

#[test]
fn a_message_names_its_pictures_only() {
    let machine = Machine::new();
    let text = |name: &str| machine.home.join(name).to_string_lossy().into_owned();
    let compare = serialize_artifact("compare", &[text("before.png"), text("after.jpg")]).unwrap();
    let attachment = format!(
        "<domios type=\"attachment\" kind=\"image\" path=\"{}\" />",
        crate::artifact_directive::escape_attribute(&text("attached.webp"))
    );
    let body = [
        "proof".to_owned(),
        tag("image", &text("shot.png")),
        compare,
        attachment,
        tag("document", &text("notes.md")),
        tag("page", &text("page.html")),
        format!(
            "<domios from=\"telegram\">\n{}\n</domios>",
            tag("image", &text("quoted.png"))
        ),
        format!("```\n{}\n```", tag("image", &text("example.png"))),
    ]
    .join("\n");
    assert_eq!(
        named_images(&body),
        ["shot.png", "before.png", "after.jpg", "attached.webp"]
            .map(|name| path_key(&machine.home.join(name)))
            .into()
    );
}

#[test]
fn a_message_cannot_name_an_escaping_path() {
    let machine = Machine::new();
    let home = machine.home.to_string_lossy().replace('\\', "/");
    for path in [
        format!("{home}/repo/../up.png"),
        format!("{home}/NUL.png"),
        format!("{home}/photo.png:stream.png"),
        "//server/share/shot.png".to_owned(),
        r"\\server\share\shot.png".to_owned(),
        r"\\.\pipe\shot.png".to_owned(),
    ] {
        assert!(named_images(&tag("image", &path)).is_empty(), "{path}");
    }
}

#[test]
fn a_recorded_picture_opens_for_the_owner_only_and_is_never_written() {
    let machine = Machine::new();
    let shot = machine.file("dunebike/work/combined_755.png");
    let pad_shot = machine.file(".domios/runtime/agent-pads/worker/shots/result.png");
    for path in [&shot, &pad_shot] {
        let viewer = machine.policy(&[path]);
        assert_eq!(read(&viewer, path).unwrap_err(), NOT_REFERENCED);
        let owner = machine.policy(&[path]).with_own_files();
        read(&owner, path).unwrap();
        owner
            .authorize_passive_media(path, Some(&resolved(path)))
            .unwrap();
    }
    let owner = machine.policy(&[&shot]).with_own_files();
    assert_eq!(
        owner
            .authorize_write(&shot, Some(&resolved(&shot)))
            .unwrap_err(),
        "Preview path is not writable"
    );
}

#[test]
fn a_record_never_opens_private_secret_or_non_picture_files() {
    let machine = Machine::new();
    for relative in [
        ".ssh/key.png",
        ".aws/console.png",
        ".domios/config/shot.png",
        "project/secrets/shot.png",
        "project/auth-token.png",
        "restricted/shot.png",
    ] {
        let path = machine.file(relative);
        let owner = machine.policy(&[&path]).with_own_files();
        assert_eq!(read(&owner, &path).unwrap_err(), PRIVATE, "{relative}");
    }
    let notes = machine.file("notes.md");
    let owner = machine.policy(&[&notes]).with_own_files();
    assert_eq!(
        owner
            .authorize(&notes, Some(&resolved(&notes)))
            .unwrap_err(),
        NOT_REFERENCED
    );
}

#[test]
fn a_stamped_frame_grants_files_only_when_it_is_from_this_machine() {
    let machine = Machine::new();
    let notes = machine.file("elsewhere/notes.md");
    let body = tag("document", &notes.to_string_lossy());
    let grants = |attrs: &str, stamp: &str| {
        let wire = format!("<domios from=\"{stamp}\" {attrs}>\n{body}\n</domios>");
        let mut row = ChatMsg {
            kind: "user".into(),
            content: wire.clone(),
            inbound_kind: Some(stamp.into()),
            ..Default::default()
        };
        row.refresh_segments_from(&wire);
        referenced_paths(&[row], None)
    };
    for stamp in ["tab", "report", "reminder", "system"] {
        assert_eq!(
            grants("tab=\"worker\"", stamp),
            [path_key(&notes)].into(),
            "{stamp}"
        );
    }
    for (stamp, attrs) in [
        ("telegram", "user=\"1\""),
        ("mesh", "peer=\"studio\""),
        ("plugin", "plugin=\"board\""),
        ("pebble", ""),
        ("app", ""),
        ("tab", "mesh=\"studio\""),
        ("report", "peer=\"studio\""),
        ("tab", "plugin=\"board\""),
        ("tab", "friendship=\"a\""),
    ] {
        assert!(grants(attrs, stamp).is_empty(), "{stamp} {attrs}");
    }
}

#[test]
fn a_record_never_follows_a_link() {
    let machine = Machine::new();
    let target = machine.file("elsewhere/original.png");
    let hard = machine.home.join("hard.png");
    std::fs::hard_link(&target, &hard).unwrap();
    let owner = machine.policy(&[&hard]).with_own_files();
    assert_eq!(
        read_image_artifact_file(hard.to_str().unwrap(), &owner, 1024).unwrap_err(),
        "Local preview source is not a regular single-link file"
    );
    #[cfg(unix)]
    {
        let soft = machine.home.join("soft.png");
        std::os::unix::fs::symlink(machine.file("elsewhere/plain.png"), &soft).unwrap();
        let owner = machine.policy(&[&soft]).with_own_files();
        assert!(read_image_artifact_file(soft.to_str().unwrap(), &owner, 1024).is_err());
    }
}
