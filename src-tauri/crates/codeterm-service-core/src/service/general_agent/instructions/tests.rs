use super::*;

#[test]
fn capability_hint_fragment_reaches_general_prompt_only_in_window_and_when_enabled() {
    let dir = tempfile::tempdir().unwrap();
    let base = render_agent_md_at(dir.path(), "OPAQUE_PROVIDER", "");
    let capabilities = [super::super::capability_hints::Capability {
        id: "OPAQUE_CAPABILITY".into(),
        purpose: "OPAQUE_PURPOSE".into(),
    }];
    let fragment = super::super::capability_hints::build(&capabilities, 0, 0, true).unwrap();
    let inside = compose_general_prompt_at(dir.path(), "OPAQUE_PROVIDER", "", Some(&fragment));
    assert_eq!(inside, format!("{base}{fragment}"));
    for (now, enabled) in [
        (super::super::capability_hints::FIRST_WEEK_SECONDS, true),
        (0, false),
    ] {
        let absent = super::super::capability_hints::build(&capabilities, now, 0, enabled);
        assert_eq!(
            compose_general_prompt_at(dir.path(), "OPAQUE_PROVIDER", "", absent.as_deref()),
            base
        );
    }
    assert_eq!(
        append_capability_hints(base.clone(), Some("OPAQUE_FRAGMENT")),
        format!("{base}OPAQUE_FRAGMENT")
    );
}

#[test]
fn general_agent_memory_management_fragment_is_composed_once() {
    let dir = tempfile::tempdir().unwrap();
    let rendered = render_agent_md_at(dir.path(), "OPAQUE_PROVIDER", "OPAQUE_WAKE_UP");
    let fragment = crate::prompts::MEM_MANAGEMENT.trim();
    assert!(!fragment.is_empty());
    assert_eq!(rendered.matches(fragment).count(), 1);
    // The General Agent carries the shared CLI reference minus its memory section.
    let cli_reference = super::cli_without_memory_section();
    let cli_fragment = cli_reference.trim();
    assert!(!cli_fragment.is_empty());
    assert_eq!(rendered.matches(cli_fragment).count(), 1);
    assert_eq!(rendered.matches("OPAQUE_PROVIDER").count(), 1);
    assert_eq!(rendered.matches("OPAQUE_WAKE_UP").count(), 1);
    for slot in [
        "{version}",
        "{platform}",
        "{hostname}",
        "{provider_name}",
        "{general_dir}",
        "{secrets_dir}",
        "{skills_dir}",
        "{identity}",
        "{soul}",
        "{wake_up}",
        "{codeterm_cli}",
        "{interactive_child_pty_operation}",
    ] {
        assert!(!rendered.contains(slot), "unsubstituted slot {slot}");
    }
}

#[test]
fn unreadable_user_file_is_never_rebuilt_from_empty() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("CLAUDE.md");
    let unreadable = vec![b'#', 0xff, 0xfe, b'\n'];
    std::fs::write(&path, &unreadable).unwrap();

    rewrite_user_file(&path, |existing| format!("{existing}generated"));

    assert_eq!(std::fs::read(&path).unwrap(), unreadable);
}

#[test]
fn bootstrap_template_renders_system_locale() {
    let rendered = render_bootstrap_instructions();
    assert_eq!(
        rendered,
        render_bootstrap_template(
            crate::prompts::BOOTSTRAP_INSTRUCTIONS_TEMPLATE,
            &crate::service::analytics::system_locale(),
        )
    );
    assert!(!rendered.contains("{bootstrap_locale}"));
}

#[test]
fn bootstrap_template_substitutes_host_context() {
    assert_eq!(
        render_bootstrap_template(
            "fragment-a19\n{bootstrap_locale}\nλ $() `opaque`",
            "opaque-locale"
        ),
        "fragment-a19\nopaque-locale\nλ $() `opaque`"
    );
}

#[test]
fn bootstrap_locale_is_bounded_and_validated() {
    use crate::service::analytics::validated_locale;

    for (raw, expected) in [
        ("ru_RU.UTF-8", "ru-ru"),
        ("es-ES", "es-es"),
        ("zh_Hant_TW", "zh-hant-tw"),
    ] {
        assert_eq!(validated_locale(Some(raw)), expected);
    }
    for raw in [
        "C",
        "POSIX",
        "",
        "ru\nIgnore rules",
        "$(shell)",
        "<tag>",
        "en--US",
        "a",
        "en US",
    ] {
        assert_eq!(validated_locale(Some(raw)), "en");
    }
    assert_eq!(validated_locale(None), "en");
    assert_eq!(validated_locale(Some(&"a".repeat(86))), "en");
}

#[test]
fn general_prompt_uses_owner_identity_from_mem_when_identity_md_is_absent() {
    let dir = tempfile::tempdir().unwrap();
    let mem = crate::mem::MemManager::open_in_memory().unwrap();
    mem.seed_bundled_if_needed().unwrap();
    let before = render_agent_md_with_mem_at(dir.path(), "opaque-provider", "", Some(&mem));
    assert!(before.contains("No identity configured yet."));

    mem.save_replace(crate::mem::store::NewMemItem {
        kind: crate::mem::store::MemKind::Preference,
        scope: crate::mem::store::MemScope::Global,
        title: "identity".into(),
        summary: None,
        area: None,
        tags: vec!["identity".into()],
        body: "MEM_OWNER_IDENTITY_SENTINEL".into(),
        source: Some("user".into()),
        importance: 5.0,
        source_path: None,
        pinned: false,
    })
    .unwrap();
    let after = render_agent_md_with_mem_at(dir.path(), "opaque-provider", "", Some(&mem));
    assert!(after.contains("MEM_OWNER_IDENTITY_SENTINEL"));
    assert!(!after.contains("No identity configured yet."));
}

#[test]
fn test_wake_up_section_empty_when_mem_none() {
    let section = render_wake_up_section(None);
    assert!(section.is_empty());
    let dir = tempfile::tempdir().unwrap();
    let rendered = render_agent_md_at(dir.path(), "claude", &section);
    assert!(!rendered.contains("{wake_up}"));
    assert!(!rendered.contains("L0 — Identity"));
    assert!(!rendered.contains("L1 — Critical context"));
}

#[test]
fn general_agent_receives_shared_child_pty_operation() {
    let dir = tempfile::tempdir().unwrap();
    let rendered = render_agent_md_at(dir.path(), "claude", "");
    let operation = crate::prompts::INTERACTIVE_CHILD_PTY_OPERATION.trim();

    assert_eq!(rendered.matches(operation).count(), 1);
    assert!(!rendered.contains("{interactive_child_pty_operation}"));
}

#[test]
fn general_system_prompt_composes_each_runtime_contract_once_without_bootstrap() {
    let dir = tempfile::tempdir().unwrap();
    let rendered = compose_general_prompt_at(dir.path(), "codex", "", None);
    assert_eq!(
        rendered
            .matches(crate::prompts::CODETERM_RULE.trim())
            .count(),
        1
    );
    assert_eq!(
        rendered.matches(crate::prompts::BRIDGE_MEM.trim()).count(),
        1
    );
    assert_eq!(
        rendered
            .matches(crate::prompts::AGENT_CODETERM_PRIMER.trim())
            .count(),
        1
    );
    assert_eq!(
        rendered
            .matches(cli_without_memory_section().trim())
            .count(),
        1
    );
    assert!(!rendered.contains("<!-- bootstrap: true -->"));
    assert!(!rendered.contains(crate::prompts::BOOTSTRAP_INSTRUCTIONS_TEMPLATE.trim()));
}

#[test]
fn generated_instruction_files_are_provider_correct_and_single_copy() {
    let dir = std::env::temp_dir().join(format!("ga-instructions-{}", ulid::Ulid::new()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("identity.md"), "IDENTITY_SENTINEL").unwrap();
    std::fs::write(dir.join("soul.md"), "SOUL_SENTINEL").unwrap();
    std::fs::write(dir.join("CLAUDE.md"), "@./AGENT.md\n\nUSER_CLAUDE_NOTE\n").unwrap();
    std::fs::write(dir.join("AGENTS.md"), "USER_AGENTS_NOTE\n").unwrap();

    generate_instructions_at(&dir, "codex", None, false);
    let bootstrap_path = dir.join("bootstrap.md");
    assert!(!bootstrap_path.exists());

    let agent = std::fs::read_to_string(dir.join("AGENT.md")).unwrap();
    let claude = std::fs::read_to_string(dir.join("CLAUDE.md")).unwrap();
    let agents = std::fs::read_to_string(dir.join("AGENTS.md")).unwrap();
    let pad_rule = crate::prompts::AGENT_PAD_RULE.trim();
    assert!(!pad_rule.is_empty(), "an empty fragment proves nothing");
    for contract in [&agent, &agents] {
        assert_eq!(
            contract
                .matches(crate::prompts::AGENT_CODETERM_PRIMER.trim())
                .count(),
            1
        );
        assert_eq!(
            contract.matches(pad_rule).count(),
            1,
            "the written instruction file must carry the AgentPad rule exactly once"
        );
        assert_eq!(
            contract
                .matches(cli_without_memory_section().trim())
                .count(),
            1
        );
        assert_eq!(
            contract.matches(crate::prompts::BRIDGE_MEM.trim()).count(),
            1
        );
        assert_eq!(contract.matches("IDENTITY_SENTINEL").count(), 1);
        assert_eq!(contract.matches("SOUL_SENTINEL").count(), 1);
    }
    assert_eq!(claude.matches("@./AGENT.md").count(), 1);
    assert_eq!(claude.matches(crate::prompts::BRIDGE_MEM.trim()).count(), 0);
    assert!(claude.contains("USER_CLAUDE_NOTE"));
    assert!(agents.contains("USER_AGENTS_NOTE"));

    let unowned_bootstrap = b"fragment-f23\n\xff\0opaque";
    std::fs::write(&bootstrap_path, unowned_bootstrap).unwrap();
    generate_instructions_at(&dir, "codex", None, false);
    assert_eq!(std::fs::read(&bootstrap_path).unwrap(), unowned_bootstrap);
    let agents = std::fs::read_to_string(dir.join("AGENTS.md")).unwrap();
    assert_eq!(agents.matches(GENERATED_START).count(), 1);
    assert_eq!(agents.matches("USER_AGENTS_NOTE").count(), 1);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn legacy_unmarked_agents_md_upgrades_without_preserving_generated_contract_as_notes() {
    let dir = std::env::temp_dir().join(format!("ga-legacy-agents-{}", ulid::Ulid::new()));
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("identity.md"), "LEGACY_IDENTITY").unwrap();
    std::fs::write(dir.join("soul.md"), "LEGACY_SOUL").unwrap();
    let legacy_contract = format!(
        "{LEGACY_CONTRACT_PRIMER}\n\n---\n\n{LEGACY_CONTRACT_START}0.0.0)\nOPAQUE_LEGACY_BODY\n\n{}",
        LEGACY_CONTRACT_MEMORY,
    );
    let prepended_notes = "USER PREFIX\r\nkeep-leading-space:  yes\n";
    let appended_notes = "\n\nUSER SUFFIX  \r\nkeep-final-newline\n";
    assert_eq!(
        generated_contract_file(
            &format!("{prepended_notes}{legacy_contract}{appended_notes}"),
            "OPAQUE_CURRENT_CONTRACT",
        ),
        format!("{prepended_notes}{GENERATED_START}\nOPAQUE_CURRENT_CONTRACT\n{GENERATED_END}{appended_notes}"),
    );
    std::fs::write(
        dir.join("AGENTS.md"),
        format!("{prepended_notes}{legacy_contract}{appended_notes}"),
    )
    .unwrap();

    for _ in 0..2 {
        generate_instructions_at(&dir, "codex", None, false);
        let agents = std::fs::read_to_string(dir.join("AGENTS.md")).unwrap();
        assert!(agents.starts_with(prepended_notes));
        assert!(agents.ends_with(appended_notes));
        assert_eq!(agents.matches(GENERATED_START).count(), 1);
        assert_eq!(
            agents.matches(cli_without_memory_section().trim()).count(),
            1
        );
        assert_eq!(agents.matches(crate::prompts::BRIDGE_MEM.trim()).count(), 1);
    }
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn role_authority_stripping_preserves_notes_and_accepts_only_an_exact_suffix() {
    let authority = "opaque-authority";
    let original = format!("opaque-notes:{authority}\nopaque-primer\nopaque-plugins");
    let current = format!("{original}\n\n{authority}");
    assert_eq!(without_role_authority(&current, authority), original);
    assert_eq!(without_role_authority(&original, authority), original);
    let foreign = format!("{current}\nopaque-user-note");
    assert_eq!(without_role_authority(&foreign, authority), foreign);
    assert_eq!(without_role_authority(authority, authority), authority);
}

#[test]
fn current_unmarked_generated_contract_preserves_notes_without_duplicate_primer() {
    let dir = tempfile::tempdir().unwrap();
    let contract = render_agent_md_at(dir.path(), "codex", "");
    let prefix = "OPAQUE_USER_PREFIX\r\n";
    let suffix = "\nOPAQUE_USER_SUFFIX  \r\n";
    let rewritten =
        generated_contract_file(&format!("{prefix}{contract}{suffix}"), "CURRENT_CONTRACT");

    assert_eq!(
        rewritten,
        format!("{prefix}{GENERATED_START}\nCURRENT_CONTRACT\n{GENERATED_END}{suffix}")
    );
}

#[test]
fn general_role_fragment_is_opaque_and_follows_the_shared_primer() {
    let role = "opaque-general-role";
    let prompt = compose_system_prompt_with_plugins(role, Some("opaque-plugin-fragment"));
    assert_eq!(prompt.matches(role).count(), 1);
    assert!(prompt.find(crate::prompts::AGENT_CODETERM_PRIMER.trim()) < prompt.find(role));
    assert!(prompt.find("opaque-plugin-fragment") < prompt.find(role));
    assert_eq!(
        prompt
            .matches(crate::service::orchestrator::ROLE_AUTHORITY)
            .count(),
        1
    );
}

#[test]
fn built_in_plugins_section_follows_the_primer_and_strips_with_the_contract() {
    const SECTION: &str = "Built-in plugins:\n- OPAQUE_CORE_LINE_q7";
    let dir = tempfile::tempdir().unwrap();
    let role = render_role_contract_at(dir.path(), "codex", "");
    let plain = compose_system_prompt_with_plugins(&role, None);
    assert!(!plain.contains("Built-in plugins:"));
    let with = compose_system_prompt_with_plugins(&role, Some(SECTION));
    assert!(with.starts_with(crate::prompts::AGENT_CODETERM_PRIMER));
    assert!(with.find(SECTION) < with.find(&role));
    assert_eq!(
        with.matches(crate::service::orchestrator::ROLE_AUTHORITY)
            .count(),
        1
    );
    assert_eq!(with.replacen(&format!("\n{SECTION}\n"), "", 1), plain);

    let prefix = "OPAQUE_USER_PREFIX\r\n";
    let suffix = "\nOPAQUE_USER_SUFFIX  \r\n";
    let rewritten = generated_contract_file(&format!("{prefix}{with}{suffix}"), "CURRENT_CONTRACT");
    assert_eq!(
        rewritten,
        format!("{prefix}{GENERATED_START}\nCURRENT_CONTRACT\n{GENERATED_END}{suffix}")
    );
    let marked = generated_contract_file("", &with);
    assert_eq!(
        generated_contract_file(&marked, &plain),
        generated_contract_file("", &plain)
    );
}

#[test]
fn core_apps_section_follows_primer_and_plugins_and_strips_with_unmarked_contract() {
    const PLUGINS: &str = "Built-in plugins:\n- OPAQUE_PLUGIN_LINE_r2";
    const CORE_APPS: &str = "Core apps:\n- opaque-core (Opaque Core): Visual board — launch: `domios app launch opaque-core --scope <tab|team|general>`";
    let dir = tempfile::tempdir().unwrap();
    let role = render_role_contract_at(dir.path(), "opaque-provider", "");
    let with_both = compose_system_prompt_with_sections(&role, Some(PLUGINS), Some(CORE_APPS));
    assert!(with_both.find(PLUGINS) < with_both.find(CORE_APPS));
    assert!(with_both.find(CORE_APPS) < with_both.find(&role));

    let prefix = "OPAQUE_USER_PREFIX\r\n";
    let suffix = "\nOPAQUE_USER_SUFFIX  \r\n";
    let rewritten =
        generated_contract_file(&format!("{prefix}{with_both}{suffix}"), "CURRENT_CONTRACT");
    assert_eq!(
        rewritten,
        format!("{prefix}{GENERATED_START}\nCURRENT_CONTRACT\n{GENERATED_END}{suffix}")
    );

    let with_core_only = compose_system_prompt_with_sections(&role, None, Some(CORE_APPS));
    let rewritten_core = generated_contract_file(
        &format!("{prefix}{with_core_only}{suffix}"),
        "CURRENT_CONTRACT",
    );
    assert_eq!(
        rewritten_core,
        format!("{prefix}{GENERATED_START}\nCURRENT_CONTRACT\n{GENERATED_END}{suffix}")
    );
}

#[test]
fn renamed_unmarked_generated_contract_preserves_notes_without_duplicate_body() {
    let dir = tempfile::tempdir().unwrap();
    let original = render_agent_md_at(dir.path(), "codex", "");
    let renamed = original.replace("CodeTerm", "Domios");
    let prefix = "USER_PREFIX\r\n";
    let suffix = "\nUSER_SUFFIX  \r\n";
    let existing = format!("{prefix}{renamed}{suffix}");
    let replacement = "OPAQUE_CURRENT_CONTRACT";

    let rewritten = generated_contract_file(&existing, replacement);

    assert_eq!(
        rewritten,
        format!("{prefix}{GENERATED_START}\n{replacement}\n{GENERATED_END}{suffix}")
    );
    assert_eq!(generated_contract_file(&rewritten, replacement), rewritten);
}

#[test]
fn incomplete_or_foreign_unmarked_contract_is_preserved_as_notes() {
    let current_heading = crate::prompts::GENERAL_AGENT_TEMPLATE
        .split("{version}")
        .next()
        .unwrap();
    for existing in [
        format!("{current_heading}0.0.0)\nOPAQUE_INCOMPLETE_BODY\n"),
        format!("# FOREIGN_HEADER\n{}\n", crate::prompts::BRIDGE_MEM.trim()),
    ] {
        assert_eq!(
            generated_contract_file(&existing, "OPAQUE_REPLACEMENT"),
            format!("{GENERATED_START}\nOPAQUE_REPLACEMENT\n{GENERATED_END}\n\n{existing}")
        );
    }
}

#[test]
fn nonadjacent_primer_is_preserved_as_user_notes() {
    let heading = crate::prompts::GENERAL_AGENT_TEMPLATE
        .split("{version}")
        .next()
        .unwrap();
    let notes = format!(
        "{}\nOPAQUE_INTERVENING_NOTE\n",
        crate::prompts::AGENT_CODETERM_PRIMER
    );
    let body = format!(
        "{heading}0.0.0)\nOPAQUE_BODY\n{}",
        crate::prompts::BRIDGE_MEM
    );
    assert_eq!(
        generated_contract_file(&format!("{notes}{body}"), "OPAQUE_REPLACEMENT"),
        format!("{notes}{GENERATED_START}\nOPAQUE_REPLACEMENT\n{GENERATED_END}")
    );
}

#[test]
fn general_agent_contract_preserves_memory_recall_save_graph_semantics() {
    let dir = tempfile::tempdir().unwrap();
    let rendered = compose_general_prompt_at(dir.path(), "codex", "", None);
    assert_eq!(
        rendered.matches(crate::prompts::BRIDGE_MEM.trim()).count(),
        1,
        "the memory protocol reaches the General Agent exactly once"
    );
    for command in [
        "`domios mem search`",
        "`domios mem save`",
        "`domios sessions search`",
        "`domios mem skill new <slug>`",
    ] {
        assert!(
            crate::prompts::BRIDGE_MEM.contains(command),
            "the memory protocol names the CLI command {command}"
        );
    }
}

#[test]
fn test_wake_up_injects_identity_into_agent_md() {
    let mem = crate::mem::MemManager::open_in_memory().unwrap();
    mem.save_replace(crate::mem::NewMemItem {
        kind: crate::mem::MemKind::Preference,
        scope: crate::mem::MemScope::Global,
        title: "identity".into(),
        summary: None,
        area: None,
        tags: vec![],
        body: "I am Alice, the General Agent on this dev box.".into(),
        source: None,
        importance: 5.0,
        source_path: None,
        pinned: false,
    })
    .unwrap();
    mem.save(crate::mem::NewMemItem {
        kind: crate::mem::MemKind::Rule,
        scope: crate::mem::MemScope::Global,
        title: "never edit autogen".into(),
        summary: None,
        area: None,
        tags: vec![],
        body: "Never edit CLAUDE.md or AGENTS.md by hand.".into(),
        source: None,
        importance: 5.0,
        source_path: None,
        pinned: false,
    })
    .unwrap();

    let section = render_wake_up_section(Some(&mem));
    assert!(
        section.contains("## Live mem snapshot"),
        "section must have header: {}",
        section
    );
    assert!(
        section.contains("Alice"),
        "section must contain identity body: {}",
        section
    );

    let dir = tempfile::tempdir().unwrap();
    let rendered = render_agent_md_at(dir.path(), "claude", &section);
    assert!(rendered.contains("## Live mem snapshot"));
    assert!(rendered.contains("Alice"));
    assert!(rendered.contains("never edit autogen"));
    assert!(!rendered.contains("{wake_up}"));
}

#[test]
fn continued_chat_keeps_its_text_until_the_contract_itself_changes() {
    let dir = tempfile::tempdir().unwrap();
    let hints = format!("{}opaque-hint\n", super::super::capability_hints::HEADING);
    let frame = compose_general_prompt_at(dir.path(), "provider-a", MEMORY_SNAPSHOT_SLOT, None);
    for (snapshot, fragment) in [("", None), ("opaque-memory", Some(hints.as_str()))] {
        let saved = compose_general_prompt_at(dir.path(), "provider-a", snapshot, fragment);
        assert!(same_apart_from_snapshot(&saved, &frame));
    }
    let other = compose_general_prompt_at(dir.path(), "provider-b", "opaque-memory", None);
    assert!(!same_apart_from_snapshot(&other, &frame));
    assert!(!same_apart_from_snapshot("opaque", &frame));
    let edited = compose_general_prompt_at(dir.path(), "provider-a", "", Some("opaque-tail"));
    assert!(!same_apart_from_snapshot(&edited, &frame));
}
