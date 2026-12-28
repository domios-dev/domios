use super::{code, limit};

#[test]
fn refusals_name_a_reason_without_leaking_details() {
    for (error, expected) in [
        ("Preview references are indexing", "preview_indexing"),
        ("Preview path is not referenced", "preview_unshared"),
        ("Local preview path must be absolute", "preview_bad_path"),
        ("Preview path is private", "preview_private"),
        (
            "Unable to open preview file: gone (os error 2)",
            "preview_missing",
        ),
        (
            "Unable to resolve preview file: gone (os error 2)",
            "preview_missing",
        ),
        (
            "Unable to resolve preview file: denied (os error 5)",
            "preview_unreadable",
        ),
        (
            "Unable to open preview file: Reparse points are forbidden",
            "preview_linked",
        ),
        (
            "Local preview source exceeds 10485760 bytes",
            "preview_too_large",
        ),
        (
            "Image dimensions exceed the safe decoding limit of 100000000 pixels",
            "preview_too_large",
        ),
        (
            "Unsupported local preview file extension",
            "preview_unsupported",
        ),
        ("unexpected C:/sensitive", "preview_failed"),
    ] {
        assert_eq!(code(error), expected, "{error}");
    }
    assert_eq!(
        limit("Local preview source exceeds 10485760 bytes").as_deref(),
        Some("10485760 bytes")
    );
    assert_eq!(limit("Image thumbnail exceeds its size limit"), None);
}

#[test]
fn only_the_owner_and_the_tab_itself_open_own_files_without_a_reference() {
    use super::own_files;
    use crate::auth::{AuthenticatedOrigin, CallerIdentity};
    use codeterm_service_core::{
        mesh::types::{AccessLevel, Permission},
        service::{local_preview::OwnFiles, tab_credentials::TabCaller},
    };

    let agent = |tab: &str| {
        CallerIdentity::Tab(TabCaller {
            tab_id: tab.into(),
            binding_nonce: "nonce".into(),
        })
    };
    let peer = |access_level| CallerIdentity::Peer {
        instance_id: "peer".into(),
        access_level,
        relay_protocol_version: 0,
    };
    let owner = AuthenticatedOrigin::Owner;
    for (caller, origin, expected) in [
        (CallerIdentity::Local, owner, OwnFiles::Open),
        (agent("own"), AuthenticatedOrigin::Agent, OwnFiles::Itself),
        (
            agent("other"),
            AuthenticatedOrigin::Agent,
            OwnFiles::ReferencedOnly,
        ),
        (peer(AccessLevel::Full), owner, OwnFiles::Open),
        (
            peer(AccessLevel::Full),
            AuthenticatedOrigin::Agent,
            OwnFiles::ReferencedOnly,
        ),
        (
            peer(AccessLevel::Full),
            AuthenticatedOrigin::Mesh,
            OwnFiles::ReferencedOnly,
        ),
        (
            peer(AccessLevel::AgentIsolated),
            owner,
            OwnFiles::ReferencedOnly,
        ),
        (
            peer(AccessLevel::Custom(vec![Permission::Admin])),
            owner,
            OwnFiles::ReferencedOnly,
        ),
    ] {
        assert_eq!(own_files("own", Some(&caller), Some(&origin)), expected);
    }
    assert_eq!(own_files("own", None, None), OwnFiles::ReferencedOnly);
}
