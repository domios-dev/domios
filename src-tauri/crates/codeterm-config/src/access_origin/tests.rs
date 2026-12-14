use super::*;
use crate::load::{load_config_cached, ConfigCache};

fn start(root: &Path) -> bool {
    load_config_cached(&root.join("config.toml"), &ConfigCache::default());
    from_agent_settings(root)
}

#[test]
fn only_the_first_start_in_an_unused_folder_makes_a_new_user() {
    let root = tempfile::tempdir().unwrap();
    std::fs::create_dir(root.path().join("logs")).unwrap();
    std::fs::create_dir(root.path().join(CHATS)).unwrap();
    assert!(start(root.path()));
    assert!(start(root.path()), "a restart keeps the answer");

    keep_domios_access(root.path()).unwrap();
    keep_domios_access(root.path()).unwrap();
    assert!(!start(root.path()));
}

#[test]
fn everybody_who_used_domios_before_keeps_their_access() {
    let updated = tempfile::tempdir().unwrap();
    std::fs::write(updated.path().join("config.toml"), "").unwrap();
    assert!(!start(updated.path()), "settings from an earlier version");

    for name in EARLIER_USE {
        let root = tempfile::tempdir().unwrap();
        std::fs::write(root.path().join(name), "").unwrap();
        assert!(!start(root.path()), "deleted settings, {name} is left");
    }
    let chats = tempfile::tempdir().unwrap();
    std::fs::create_dir(chats.path().join(CHATS)).unwrap();
    std::fs::write(chats.path().join(CHATS).join("default.json"), "{}").unwrap();
    assert!(!start(chats.path()), "deleted settings, chats are left");
}
