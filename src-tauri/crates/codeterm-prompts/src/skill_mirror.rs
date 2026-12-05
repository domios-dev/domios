pub fn extract_revision(content: &str) -> u32 {
    content
        .lines()
        .find_map(|l| {
            let trimmed = l.trim();
            if trimmed.starts_with("<!-- revision:") && trimmed.ends_with("-->") {
                let inner = trimmed
                    .trim_start_matches("<!-- revision:")
                    .trim_end_matches("-->")
                    .trim();
                inner.parse().ok()
            } else {
                None
            }
        })
        .unwrap_or(0)
}

fn find_bundled_skills_dir() -> std::path::PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        let exe_dir = exe.parent().unwrap_or(std::path::Path::new("."));
        if let Some(dir) = bundled_skills_dir_in(exe_dir) {
            return dir;
        }
    }
    std::path::PathBuf::from("skills")
}

fn bundled_skills_dir_in(exe_dir: &std::path::Path) -> Option<std::path::PathBuf> {
    let adjacent = exe_dir.join("skills");
    if adjacent.exists() {
        return Some(adjacent);
    }
    // The Windows installer puts the server in `domios-server/` beside the bundled resources.
    #[cfg(windows)]
    let parents = ["../skills", "../../../skills", "../../../../skills"];
    #[cfg(target_os = "macos")]
    let parents = [
        "../Resources/skills",
        "../../../skills",
        "../../../../skills",
    ];
    #[cfg(not(any(windows, target_os = "macos")))]
    let parents = ["../../../skills", "../../../../skills"];
    parents.into_iter().find_map(|relative| {
        let dir = exe_dir.join(relative);
        let bundled = if relative == "../skills" {
            dir.join(DOMIOS_SKILL_ID).is_dir()
        } else {
            dir.exists()
        };
        bundled.then(|| dir.canonicalize().unwrap_or(dir))
    })
}

const DOMIOS_SKILL_ID: &str = "domios";
const LEGACY_CODETERM_SKILL_ID: &str = "codeterm";
const PROVIDER_OWNERSHIP_FILE: &str = ".codeterm-owner";

/// Placeholder → the one semantic source that fills it. Shared fragments also
/// reach coordinating prompts, so the skill file carries no second copy.
fn codeterm_skill_render_map() -> [(&'static str, &'static str); 2] {
    [
        ("{codeterm_version}", codeterm_build_info::version()),
        ("{agent_pad_rule}", crate::prompts::AGENT_PAD_RULE.trim()),
    ]
}

fn render_bundled_skill(id: &std::ffi::OsStr, content: &str) -> String {
    if id != std::ffi::OsStr::new(DOMIOS_SKILL_ID) {
        return content.to_string();
    }
    codeterm_skill_render_map()
        .into_iter()
        .fold(content.to_string(), |body, (slot, source)| {
            body.replace(slot, source)
        })
}

pub fn seed_bundled_skills() {
    seed_bundled_skills_into(
        &find_bundled_skills_dir(),
        &codeterm_paths::data_dir().join("skills"),
    );
}

/// Pure inner implementation — injectable paths let tests exercise the real
/// render and gate without touching the machine's data dir.
fn seed_bundled_skills_into(bundled: &std::path::Path, canonical: &std::path::Path) {
    let _ = std::fs::create_dir_all(canonical);

    let Ok(entries) = std::fs::read_dir(bundled) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            continue;
        }
        let id = entry.file_name();
        let src_dir = entry.path();
        let dst_dir = canonical.join(&id);

        if !should_copy_skill(&id, &src_dir, &dst_dir) {
            continue;
        }

        let _ = std::fs::create_dir_all(&dst_dir);
        if let Err(e) = copy_skill_rendered(&id, &src_dir, &dst_dir) {
            log::warn!("[skills] Failed to seed {:?}: {}", id, e);
            continue;
        }
        log::info!("[skills] Seeded {:?} to canonical dir", id);
    }

    if !bundled.join(LEGACY_CODETERM_SKILL_ID).exists() {
        prune_legacy_canonical_codeterm_skill(canonical);
    }
}

fn canonical_legacy_codeterm_owned(path: &std::path::Path) -> bool {
    if !path.is_dir() {
        return false;
    }
    if provider_entry_owned(path) {
        return true;
    }
    std::fs::read_to_string(path.join("SKILL.md"))
        .map(|content| content.contains("<!-- codeterm-version:") && extract_revision(&content) > 0)
        .unwrap_or(false)
}

fn prune_legacy_canonical_codeterm_skill(canonical: &std::path::Path) {
    if !canonical.join(DOMIOS_SKILL_ID).join("SKILL.md").exists() {
        return;
    }
    let legacy = canonical.join(LEGACY_CODETERM_SKILL_ID);
    if !canonical_legacy_codeterm_owned(&legacy) {
        return;
    }
    log::info!(
        "[skills] pruning legacy owned canonical skill: {}",
        legacy.display()
    );
    if let Err(e) = std::fs::remove_dir_all(&legacy) {
        log::warn!("[skills] failed to remove {}: {}", legacy.display(), e);
    }
}

/// Copy when the destination is missing or differs from the rendered source anywhere
/// in the tree. Revision is a never-downgrade guard, never the copy decision.
fn should_copy_skill(
    id: &std::ffi::OsStr,
    src_dir: &std::path::Path,
    dst_dir: &std::path::Path,
) -> bool {
    if !src_dir.join("SKILL.md").exists() {
        return false;
    }
    if destination_is_newer(&src_dir.join("SKILL.md"), &dst_dir.join("SKILL.md")) {
        return false;
    }
    skill_tree_differs(id, src_dir, dst_dir)
}

fn destination_is_newer(src_skill: &std::path::Path, dst_skill: &std::path::Path) -> bool {
    let (Ok(src), Ok(dst)) = (
        std::fs::read_to_string(src_skill),
        std::fs::read_to_string(dst_skill),
    ) else {
        return false;
    };
    extract_revision(&dst) > extract_revision(&src)
}

/// Render-aware because the source is pre-render and the destination post-render;
/// directory-scoped because SKILL.md alone hides an edited `references/` file.
fn skill_tree_differs(
    id: &std::ffi::OsStr,
    src_dir: &std::path::Path,
    dst_dir: &std::path::Path,
) -> bool {
    let Ok(entries) = std::fs::read_dir(src_dir) else {
        return false;
    };
    for entry in entries.flatten() {
        let src_path = entry.path();
        let dst_path = dst_dir.join(entry.file_name());
        if src_path.is_dir() {
            if skill_tree_differs(id, &src_path, &dst_path) {
                return true;
            }
            continue;
        }
        let Ok(src) = std::fs::read(&src_path) else {
            continue;
        };
        let Ok(dst) = std::fs::read(&dst_path) else {
            return true;
        };
        let differs = match (std::str::from_utf8(&src), std::str::from_utf8(&dst)) {
            (Ok(src_text), Ok(dst_text)) => render_bundled_skill(id, src_text) != dst_text,
            _ => src != dst,
        };
        if differs {
            return true;
        }
    }
    false
}

/// Copies through the same render the gate compares against, so a copied tree
/// compares equal on the next start instead of reseeding forever.
fn copy_skill_rendered(
    id: &std::ffi::OsStr,
    src: &std::path::Path,
    dst: &std::path::Path,
) -> Result<(), String> {
    for entry in std::fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
        let src_path = entry.path();
        let dst_path = dst.join(entry.file_name());
        if src_path.is_dir() {
            std::fs::create_dir_all(&dst_path).map_err(|e| e.to_string())?;
            copy_skill_rendered(id, &src_path, &dst_path)?;
            continue;
        }
        match std::fs::read_to_string(&src_path) {
            Ok(text) => std::fs::write(&dst_path, render_bundled_skill(id, &text))
                .map_err(|e| e.to_string())?,
            Err(_) => {
                std::fs::copy(&src_path, &dst_path).map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(())
}

/// Mirror CodeTerm's owned skill entries into the shared `~/.agents/skills`
/// root plus any provider-declared skill mirror directories.
pub fn mirror_skills_to_providers<I>(provider_targets: I)
where
    I: IntoIterator<Item = std::path::PathBuf>,
{
    let canonical = codeterm_paths::data_dir().join("skills");
    let mut targets = Vec::new();
    if let Some(home) = dirs::home_dir() {
        targets.push(home.join(".agents").join("skills"));
    }
    for dir in provider_targets {
        if !targets.contains(&dir) {
            targets.push(dir);
        }
    }
    mirror_into_providers_if_allowed(
        &canonical,
        &targets,
        codeterm_plugin::global_writes::machine_global_write_allowed(),
    );
}

fn mirror_into_providers_if_allowed(
    canonical: &std::path::Path,
    targets: &[std::path::PathBuf],
    allowed: bool,
) {
    if !allowed {
        log::info!("[skills] skipped global provider mirror for non-owner instance");
        return;
    }
    mirror_into_providers(canonical, targets);
}

/// Pure inner implementation — injectable paths make this testable without touching real home dirs.
fn mirror_into_providers(canonical: &std::path::Path, targets: &[std::path::PathBuf]) {
    prune_legacy_canonical_codeterm_skill(canonical);
    let codeterm_src = canonical.join(DOMIOS_SKILL_ID);
    let codeterm_id = std::ffi::OsStr::new(DOMIOS_SKILL_ID);
    if !codeterm_src.join("SKILL.md").is_file() {
        log::warn!(
            "[skills] provider mirror skipped: the seeded domios skill is missing at {}",
            codeterm_src.display()
        );
        return;
    }
    for target in targets {
        let codeterm_dst = target.join(DOMIOS_SKILL_ID);
        let source_revision = read_skill_revision(&codeterm_src);
        if (vacant_entry(&codeterm_dst) || provider_entry_owned(&codeterm_dst))
            && should_write_provider_entry(&codeterm_src, &codeterm_dst, source_revision)
        {
            let _ = std::fs::create_dir_all(&codeterm_dst);
            remove_unbundled_entries(&codeterm_src, &codeterm_dst, true);
            match copy_skill_rendered(codeterm_id, &codeterm_src, &codeterm_dst) {
                Ok(()) => {
                    let _ = write_provider_ownership(&codeterm_dst, source_revision);
                    log::info!("[skills] mirrored domios -> {}", codeterm_dst.display());
                }
                Err(e) => log::warn!(
                    "[skills] mirror domios -> {} failed: {}",
                    codeterm_dst.display(),
                    e
                ),
            }
        }

        let Ok(entries) = std::fs::read_dir(target) else {
            continue;
        };
        for entry in entries.flatten() {
            if !entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            let path = entry.path();
            if path.file_name() == Some(codeterm_id) {
                continue;
            }
            if !provider_entry_prunable(&path) {
                continue;
            }
            log::info!("[skills] pruning owned provider entry: {}", path.display());
            if let Err(e) = std::fs::remove_dir_all(&path) {
                log::warn!("[skills] failed to remove {}: {}", path.display(), e);
            }
        }
    }
}

/// Missing, or an empty directory an earlier failed mirror left without ownership.
fn vacant_entry(path: &std::path::Path) -> bool {
    match std::fs::read_dir(path) {
        Ok(mut entries) => entries.next().is_none(),
        Err(_) => !path.exists(),
    }
}

fn provider_entry_owned(path: &std::path::Path) -> bool {
    provider_metadata(path).is_some()
}

fn provider_entry_prunable(path: &std::path::Path) -> bool {
    let source_channel = if cfg!(debug_assertions) {
        "dev"
    } else {
        "prod"
    };
    provider_metadata(path).is_some_and(|(_, installed_channel, _)| {
        installed_channel != "prod" || source_channel == "prod"
    })
}

fn read_skill_revision(path: &std::path::Path) -> u32 {
    std::fs::read_to_string(path.join("SKILL.md"))
        .map(|content| extract_revision(&content))
        .unwrap_or_default()
}

fn provider_metadata(path: &std::path::Path) -> Option<(u32, String, String)> {
    let data = std::fs::read_to_string(path.join(PROVIDER_OWNERSHIP_FILE)).ok()?;
    let mut lines = data.lines();
    if lines.next()? != "codeterm" {
        return None;
    }
    let revision = lines.next()?.parse().ok()?;
    let channel = lines.next()?.to_string();
    let hash = lines.next()?.to_string();
    if !matches!(channel.as_str(), "dev" | "prod")
        || hash.len() != 64
        || !hash.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return None;
    }
    Some((revision, channel, hash))
}

fn should_write_provider_entry(
    src: &std::path::Path,
    dst: &std::path::Path,
    revision: u32,
) -> bool {
    if vacant_entry(dst) {
        return true;
    }
    let source_hash = provider_skill_hash(src, true);
    let Some((installed_revision, installed_channel, installed_hash)) = provider_metadata(dst)
    else {
        return false;
    };
    let source_channel = if cfg!(debug_assertions) {
        "dev"
    } else {
        "prod"
    };
    if installed_channel == "prod" && source_channel == "dev" {
        return false;
    }
    if installed_channel == source_channel && installed_revision > revision {
        return false;
    }
    installed_hash != source_hash
        || provider_skill_hash(dst, false) != installed_hash
        || installed_revision != revision
        || installed_channel != source_channel
}

fn provider_skill_hash(path: &std::path::Path, render: bool) -> String {
    use sha2::Digest;
    let mut files = Vec::new();
    fn collect(
        path: &std::path::Path,
        root: &std::path::Path,
        render: bool,
        files: &mut Vec<(String, Vec<u8>)>,
    ) {
        let Ok(entries) = std::fs::read_dir(path) else {
            return;
        };
        for entry in entries.flatten() {
            let item = entry.path();
            if item.is_dir() {
                collect(&item, root, render, files);
            } else if item
                .file_name()
                .is_some_and(|name| name != PROVIDER_OWNERSHIP_FILE)
            {
                if let Ok(mut bytes) = std::fs::read(&item) {
                    if render && item == root.join("SKILL.md") {
                        if let Ok(text) = String::from_utf8(bytes.clone()) {
                            bytes =
                                render_bundled_skill(std::ffi::OsStr::new(DOMIOS_SKILL_ID), &text)
                                    .into_bytes();
                        }
                    }
                    files.push((
                        item.strip_prefix(root)
                            .unwrap_or(&item)
                            .display()
                            .to_string(),
                        bytes,
                    ));
                }
            }
        }
    }
    collect(path, path, render, &mut files);
    files.sort_by(|a, b| a.0.cmp(&b.0));
    let mut digest = sha2::Sha256::new();
    for (name, bytes) in files {
        digest.update(name.as_bytes());
        digest.update([0]);
        digest.update(bytes);
    }
    format!("{:x}", digest.finalize())
}

fn remove_unbundled_entries(src: &std::path::Path, dst: &std::path::Path, root: bool) {
    let Ok(entries) = std::fs::read_dir(dst) else {
        return;
    };
    for entry in entries.flatten() {
        let destination = entry.path();
        let name = entry.file_name();
        if root && name == PROVIDER_OWNERSHIP_FILE {
            continue;
        }
        let source = src.join(&name);
        if !source.exists() || source.is_dir() != destination.is_dir() {
            if destination.is_dir() {
                let _ = std::fs::remove_dir_all(destination);
            } else {
                let _ = std::fs::remove_file(destination);
            }
        } else if source.is_dir() && destination.is_dir() {
            remove_unbundled_entries(&source, &destination, false);
        }
    }
}

fn write_provider_ownership(path: &std::path::Path, revision: u32) -> Result<(), String> {
    let channel = if cfg!(debug_assertions) {
        "dev"
    } else {
        "prod"
    };
    std::fs::write(
        path.join(PROVIDER_OWNERSHIP_FILE),
        format!(
            "codeterm\n{revision}\n{channel}\n{}\n",
            provider_skill_hash(path, false)
        ),
    )
    .map_err(|error| error.to_string())
}

/// Copy if the provider copy is missing, or differs from canonical anywhere in the
/// skill directory — a changed `references/` file counts. Never downgrades.
#[cfg(test)]
fn should_mirror_skill(src_dir: &std::path::Path, dst_dir: &std::path::Path) -> bool {
    should_copy_skill(std::ffi::OsStr::new(DOMIOS_SKILL_ID), src_dir, dst_dir)
}

#[cfg(test)]
mod skills_seed_tests {
    use super::*;

    #[test]
    fn rendered_domios_skill_is_slim_stub_without_duplicated_manuals() {
        const SKILL_SOURCE: &str = include_str!("../../../../skills/domios/SKILL.md");
        let rendered = render_bundled_skill(std::ffi::OsStr::new(DOMIOS_SKILL_ID), SKILL_SOURCE);
        let plan_fragment = crate::prompts::PLAN_TASK_FLAGS.trim();
        let pad_rule = crate::prompts::AGENT_PAD_RULE.trim();
        assert!(
            !plan_fragment.is_empty(),
            "an empty fragment proves nothing"
        );
        assert!(!pad_rule.is_empty(), "an empty pad rule proves nothing");
        assert!(
            rendered.len() < 4_096,
            "rendered domios SKILL.md must stay under 4 KB, got {} bytes",
            rendered.len()
        );
        assert_eq!(rendered.matches(pad_rule).count(), 1);
        assert!(rendered.contains(&format!(
            "<!-- codeterm-version: {} -->",
            codeterm_build_info::version()
        )));
        assert!(rendered.contains("domios docs CLI-GUIDE"));
        assert!(rendered.contains("domios docs CHILD-PTY"));
        assert!(!rendered.contains(crate::prompts::CODETERM_CLI));
        assert!(!rendered.contains(crate::prompts::INTERACTIVE_CHILD_PTY_OPERATION.trim()));
        assert!(!rendered.contains(plan_fragment));
        for slot in [
            "{codeterm_version}",
            "{agent_pad_rule}",
            "{codeterm_cli}",
            "{interactive_child_pty_operation}",
        ] {
            assert!(
                !rendered.contains(slot),
                "unsubstituted placeholder remains: {slot}"
            );
        }
    }

    const BUNDLED_SKILL: &str = concat!(
        "# Domios\n\n",
        "<!-- codeterm-version: {codeterm_version} -->\n\n",
        "{agent_pad_rule}\n\n",
        "<!-- revision: 7 -->\n",
    );

    /// A bundled fixture carrying its render slots, plus one `references/` file
    /// so the directory-scoped rungs have something to compare beyond SKILL.md.
    fn bundled_fixture(root: &std::path::Path, skill_body: &str, reference: &str) {
        let dir = root.join(DOMIOS_SKILL_ID);
        std::fs::create_dir_all(dir.join("references")).unwrap();
        std::fs::write(dir.join("SKILL.md"), skill_body).unwrap();
        std::fs::write(dir.join("references").join("mem.md"), reference).unwrap();
    }

    fn canonical_skill(canonical: &std::path::Path) -> String {
        std::fs::read_to_string(canonical.join(DOMIOS_SKILL_ID).join("SKILL.md")).unwrap()
    }

    /// Round-trip through substitution: the rule arrives because the constant was
    /// substituted, and no placeholder residue survives. The fragment is an opaque
    /// token here — its wording belongs to `agent_pad_rule.md`.
    #[test]
    fn seed_renders_shared_codeterm_fragments_from_constants() {
        let tmp = tempfile::tempdir().unwrap();
        let bundled = tmp.path().join("bundled");
        let canonical = tmp.path().join("canonical");
        bundled_fixture(&bundled, BUNDLED_SKILL, "mem reference v1");

        seed_bundled_skills_into(&bundled, &canonical);

        let rendered = canonical_skill(&canonical);
        let rule = crate::prompts::AGENT_PAD_RULE.trim();
        assert!(!rule.is_empty(), "an empty fragment proves nothing");
        assert_eq!(
            rendered.matches(rule).count(),
            1,
            "the rendered skill must carry the AgentPad rule exactly once"
        );
        assert!(rendered.contains(&format!(
            "<!-- codeterm-version: {} -->",
            codeterm_build_info::version()
        )));
        for (slot, _) in codeterm_skill_render_map() {
            assert!(
                !rendered.contains(slot),
                "unsubstituted placeholder remains: {slot}"
            );
        }

        // Gate and copy must agree, or every start reseeds the same bytes.
        assert!(
            !should_copy_skill(
                std::ffi::OsStr::new(DOMIOS_SKILL_ID),
                &bundled.join(DOMIOS_SKILL_ID),
                &canonical.join(DOMIOS_SKILL_ID),
            ),
            "a freshly seeded tree must compare equal to its rendered source"
        );
    }

    /// The gate, not the copy. Revisions are equal by construction, so a
    /// revision-only gate skips and the stale rendering survives; only a
    /// render-aware content compare reseeds.
    #[test]
    fn fragment_edit_reseeds_at_same_revision() {
        let tmp = tempfile::tempdir().unwrap();
        let bundled = tmp.path().join("bundled");
        let canonical = tmp.path().join("canonical");
        bundled_fixture(&bundled, BUNDLED_SKILL, "mem reference v1");
        seed_bundled_skills_into(&bundled, &canonical);
        let fresh = canonical_skill(&canonical);

        // Same revision, rendering from an older fragment.
        let stale = fresh.replace(crate::prompts::AGENT_PAD_RULE.trim(), "STALE_FRAGMENT");
        assert_ne!(stale, fresh, "the fixture must actually go stale");
        let dst_skill = canonical.join(DOMIOS_SKILL_ID).join("SKILL.md");
        std::fs::write(&dst_skill, &stale).unwrap();
        assert_eq!(
            extract_revision(&std::fs::read_to_string(&dst_skill).unwrap()),
            extract_revision(
                &std::fs::read_to_string(bundled.join(DOMIOS_SKILL_ID).join("SKILL.md")).unwrap()
            ),
            "the equal-revision branch is what this test exercises"
        );

        seed_bundled_skills_into(&bundled, &canonical);

        assert_eq!(canonical_skill(&canonical), fresh);
        assert!(!canonical_skill(&canonical).contains("STALE_FRAGMENT"));
    }

    /// SKILL.md is identical, so the earlier rung is satisfied-equal by
    /// construction and only a directory-scoped compare reaches the changed
    /// reference file.
    #[test]
    fn mirror_fires_on_reference_change_at_equal_revision() {
        let tmp = tempfile::tempdir().unwrap();
        let canonical = tmp.path().join("canonical");
        let provider = tmp.path().join("provider");
        let skill = "# CodeTerm\n\nno placeholders\n\n<!-- revision: 7 -->\n";
        bundled_fixture(&canonical, skill, "mem reference v2");
        bundled_fixture(&provider, skill, "mem reference v1");

        let src_dir = canonical.join(DOMIOS_SKILL_ID);
        let dst_dir = provider.join(DOMIOS_SKILL_ID);
        let channel = if cfg!(debug_assertions) {
            "dev"
        } else {
            "prod"
        };
        let hash = provider_skill_hash(&dst_dir, false);
        std::fs::write(
            dst_dir.join(PROVIDER_OWNERSHIP_FILE),
            format!("codeterm\n7\n{channel}\n{hash}\n"),
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(src_dir.join("SKILL.md")).unwrap(),
            std::fs::read_to_string(dst_dir.join("SKILL.md")).unwrap(),
            "SKILL.md must be equal so the later rung is the one under test"
        );
        assert!(should_mirror_skill(&src_dir, &dst_dir));

        mirror_into_providers(&canonical, &[provider.clone()]);

        assert_eq!(
            std::fs::read_to_string(dst_dir.join("references").join("mem.md")).unwrap(),
            "mem reference v2"
        );
        assert!(!should_mirror_skill(&src_dir, &dst_dir));
    }

    /// Never-downgrade stays the revision tag's only job.
    #[test]
    fn seed_never_downgrades_a_newer_canonical_copy() {
        let tmp = tempfile::tempdir().unwrap();
        let bundled = tmp.path().join("bundled");
        let canonical = tmp.path().join("canonical");
        bundled_fixture(&bundled, BUNDLED_SKILL, "mem reference v1");
        let newer = "# Newer\n\nhand-edited\n\n<!-- revision: 99 -->\n";
        bundled_fixture(&canonical, newer, "mem reference newer");

        seed_bundled_skills_into(&bundled, &canonical);

        assert_eq!(canonical_skill(&canonical), newer);
    }

    /// A non-`domios` skill has no render map: its bytes seed verbatim,
    /// placeholder-looking text included.
    #[test]
    fn other_bundled_skills_are_copied_without_substitution() {
        let tmp = tempfile::tempdir().unwrap();
        let bundled = tmp.path().join("bundled");
        let canonical = tmp.path().join("canonical");
        let body = "# Other\n\n{agent_pad_rule}\n\n<!-- revision: 1 -->\n";
        std::fs::create_dir_all(bundled.join("other")).unwrap();
        std::fs::write(bundled.join("other").join("SKILL.md"), body).unwrap();

        seed_bundled_skills_into(&bundled, &canonical);

        assert_eq!(
            std::fs::read_to_string(canonical.join("other").join("SKILL.md")).unwrap(),
            body
        );
    }
}

#[cfg(test)]
mod mirror_tests {
    use super::*;

    fn write_skill(dir: &std::path::Path, body: &str) {
        std::fs::create_dir_all(dir).unwrap();
        std::fs::write(dir.join("SKILL.md"), body).unwrap();
    }

    #[test]
    fn mirror_decision_respects_revision_and_content() {
        let tmp = tempfile::tempdir().unwrap();
        let src_dir = tmp.path().join("src");
        let dst_dir = tmp.path().join("dst");
        write_skill(&src_dir, "a\n<!-- revision: 5 -->");

        assert!(
            should_mirror_skill(&src_dir, &dst_dir),
            "missing provider copy -> mirror"
        );

        write_skill(&dst_dir, "a\n<!-- revision: 5 -->");
        assert!(
            !should_mirror_skill(&src_dir, &dst_dir),
            "identical -> skip"
        );

        write_skill(&dst_dir, "OLD\n<!-- revision: 5 -->");
        assert!(
            should_mirror_skill(&src_dir, &dst_dir),
            "same rev, changed content -> mirror"
        );

        write_skill(&dst_dir, "x\n<!-- revision: 9 -->");
        assert!(
            !should_mirror_skill(&src_dir, &dst_dir),
            "provider newer -> never downgrade"
        );
    }

    #[test]
    fn skills_mirror_prunes_only_owned_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let canonical = tmp.path().join("canonical");
        let provider = tmp.path().join("provider");

        // Canonical has the Domios skill + another skill (atlassian stays in canonical only).
        write_skill(
            &canonical.join(DOMIOS_SKILL_ID),
            "domios skill body\n<!-- revision: 2 -->",
        );
        write_skill(&canonical.join("atlassian"), "atlassian skill body");

        write_skill(&provider.join("synced"), "provider-managed");
        write_skill(&provider.join("qa-foreign"), "foreign");
        write_skill(&provider.join("codeterm-owned-old"), "obsolete");
        std::fs::write(
            provider
                .join("codeterm-owned-old")
                .join(PROVIDER_OWNERSHIP_FILE),
            "codeterm\n1\ndev\n0000000000000000000000000000000000000000000000000000000000000000\n",
        )
        .unwrap();
        for owned in [DOMIOS_SKILL_ID, "codeterm"] {
            write_skill(&provider.join(owned), "stale owned copy");
            std::fs::write(
                provider.join(owned).join(PROVIDER_OWNERSHIP_FILE),
                "codeterm\n1\ndev\n0000000000000000000000000000000000000000000000000000000000000000\n",
            )
            .unwrap();
        }

        mirror_into_providers(&canonical, &[provider.clone()]);

        assert!(
            provider.join(DOMIOS_SKILL_ID).join("SKILL.md").exists(),
            "domios SKILL.md must be present after mirror"
        );
        assert!(provider.join("synced").exists());
        assert!(provider.join("qa-foreign").exists());
        assert!(!provider.join("codeterm-owned-old").exists());
        assert!(
            !provider.join("codeterm").exists(),
            "the owned copy under the old skill name is pruned"
        );
        assert!(
            provider
                .join(DOMIOS_SKILL_ID)
                .join(PROVIDER_OWNERSHIP_FILE)
                .exists(),
            "owned marker must remain inside the mirrored entry"
        );
        assert!(
            !provider.join("atlassian").exists(),
            "non-domios canonical skill must not appear in provider dir"
        );
    }

    #[test]
    fn unseeded_canonical_skill_creates_no_provider_entry_and_empty_leftovers_recover() {
        let tmp = tempfile::tempdir().unwrap();
        let canonical = tmp.path().join("canonical");
        let fresh = tmp.path().join("home").join(".agents").join("skills");
        let leftover = tmp.path().join("leftover");
        std::fs::create_dir_all(leftover.join(DOMIOS_SKILL_ID)).unwrap();

        mirror_into_providers(&canonical, &[fresh.clone(), leftover.clone()]);
        assert!(
            !fresh.exists(),
            "nothing is created without a seeded source"
        );

        write_skill(
            &canonical.join(DOMIOS_SKILL_ID),
            "body\n<!-- revision: 3 -->",
        );
        mirror_into_providers(&canonical, &[fresh.clone(), leftover.clone()]);
        for target in [&fresh, &leftover] {
            let entry = target.join(DOMIOS_SKILL_ID);
            assert!(entry.join("SKILL.md").is_file(), "{}", entry.display());
            assert!(provider_entry_owned(&entry), "{}", entry.display());
        }
    }

    #[cfg(windows)]
    #[test]
    fn installed_server_finds_bundled_skills_beside_its_directory() {
        let tmp = tempfile::tempdir().unwrap();
        let server = tmp.path().join("domios-server");
        std::fs::create_dir_all(&server).unwrap();
        assert_eq!(bundled_skills_dir_in(&server), None);
        write_skill(&tmp.path().join("skills").join(DOMIOS_SKILL_ID), "body");
        let found = bundled_skills_dir_in(&server).expect("bundled skills");
        assert!(found.join(DOMIOS_SKILL_ID).join("SKILL.md").is_file());
    }

    #[test]
    fn dev_instance_skips_machine_global_writes() {
        let tmp = tempfile::tempdir().unwrap();
        let canonical = tmp.path().join("canonical");
        let provider = tmp.path().join("provider");
        write_skill(&canonical.join(DOMIOS_SKILL_ID), "new global skill");
        write_skill(&provider.join(DOMIOS_SKILL_ID), "existing bytes");
        let before = std::fs::read(provider.join(DOMIOS_SKILL_ID).join("SKILL.md")).unwrap();

        mirror_into_providers_if_allowed(&canonical, &[provider.clone()], false);

        assert_eq!(
            std::fs::read(provider.join(DOMIOS_SKILL_ID).join("SKILL.md")).unwrap(),
            before
        );
    }

    #[test]
    fn global_write_only_on_content_change() {
        let tmp = tempfile::tempdir().unwrap();
        let source = tmp.path().join("source");
        let target = tmp.path().join("target");
        write_skill(&source, "body\n<!-- revision: 5 -->");
        write_skill(&target, "body\n<!-- revision: 5 -->");
        let channel = if cfg!(debug_assertions) {
            "dev"
        } else {
            "prod"
        };
        let hash = provider_skill_hash(&target, false);
        std::fs::write(
            target.join(PROVIDER_OWNERSHIP_FILE),
            format!("codeterm\n5\n{channel}\n{hash}\n"),
        )
        .unwrap();
        assert!(!should_write_provider_entry(&source, &target, 5));
        std::fs::write(target.join(PROVIDER_OWNERSHIP_FILE), format!("codeterm\n5\n{channel}\n0000000000000000000000000000000000000000000000000000000000000000\n")).unwrap();
        assert!(should_write_provider_entry(&source, &target, 5));
        std::fs::write(target.join(PROVIDER_OWNERSHIP_FILE), "codeterm\n99\nprod\n0000000000000000000000000000000000000000000000000000000000000000\n").unwrap();
        assert!(!should_write_provider_entry(&source, &target, 5));
    }

    #[test]
    fn legacy_owned_codeterm_skill_is_pruned_in_canonical_and_providers_without_touching_custom() {
        let tmp = tempfile::tempdir().unwrap();
        let canonical = tmp.path().join("canonical");
        let provider_dir = tmp.path().join("provider_skills");
        let shared_dir = tmp.path().join("agents_skills");
        let owner_marker =
            "codeterm\n1\ndev\n0000000000000000000000000000000000000000000000000000000000000000\n";

        // Canonical has the slim domios skill plus an owned legacy bundled codeterm skill.
        write_skill(
            &canonical.join(DOMIOS_SKILL_ID),
            "<!-- codeterm-version: 1.0.0 -->\n# Domios\n<!-- revision: 95 -->\n",
        );
        write_skill(
            &canonical.join(LEGACY_CODETERM_SKILL_ID),
            "<!-- codeterm-version: 0.9.0 -->\n# Legacy CodeTerm\n<!-- revision: 80 -->\n",
        );

        // Both provider dirs hold an owned legacy codeterm skill.
        for dir in [&provider_dir, &shared_dir] {
            write_skill(&dir.join(LEGACY_CODETERM_SKILL_ID), "legacy provider copy");
            std::fs::write(
                dir.join(LEGACY_CODETERM_SKILL_ID)
                    .join(PROVIDER_OWNERSHIP_FILE),
                owner_marker,
            )
            .unwrap();
        }

        mirror_into_providers(&canonical, &[provider_dir.clone(), shared_dir.clone()]);

        assert!(
            !canonical.join(LEGACY_CODETERM_SKILL_ID).exists(),
            "owned legacy canonical codeterm/ must be pruned"
        );
        assert!(
            !provider_dir.join(LEGACY_CODETERM_SKILL_ID).exists(),
            "owned legacy provider codeterm/ must be pruned"
        );
        assert!(
            !shared_dir.join(LEGACY_CODETERM_SKILL_ID).exists(),
            "owned legacy ~/.agents/skills/codeterm/ must be pruned"
        );
        assert!(provider_dir.join(DOMIOS_SKILL_ID).join("SKILL.md").exists());
        assert!(shared_dir.join(DOMIOS_SKILL_ID).join("SKILL.md").exists());

        // An unowned user-authored codeterm/ skill in canonical or provider dir must survive.
        write_skill(
            &canonical.join(LEGACY_CODETERM_SKILL_ID),
            "# My custom user skill\n",
        );
        write_skill(
            &provider_dir.join(LEGACY_CODETERM_SKILL_ID),
            "# My custom user skill\n",
        );
        mirror_into_providers(&canonical, &[provider_dir.clone(), shared_dir.clone()]);
        assert!(
            canonical
                .join(LEGACY_CODETERM_SKILL_ID)
                .join("SKILL.md")
                .exists(),
            "unowned custom canonical codeterm/ skill must be preserved"
        );
        assert!(
            provider_dir
                .join(LEGACY_CODETERM_SKILL_ID)
                .join("SKILL.md")
                .exists(),
            "unowned custom provider codeterm/ skill must be preserved"
        );
    }
}
