use super::*;

fn entry(
    slug: &str,
    title: &str,
    description: &str,
    audience: CoreAppAudience,
    cli: Option<(&str, Option<&str>)>,
) -> CoreAppPromptEntry {
    CoreAppPromptEntry {
        slug: slug.to_string(),
        title: title.to_string(),
        description: description.to_string(),
        audience,
        cli: cli.map(|(command, help)| AppCliSpec {
            command: command.to_string(),
            entry: None,
            runtime: None,
            help: help.map(str::to_string),
        }),
    }
}

#[test]
fn empty_or_unmatched_audience_emits_nothing() {
    assert_eq!(
        compose_core_apps_section(&[], PromptAudience::Managers),
        None
    );
    assert_eq!(
        compose_core_apps_section(&[], PromptAudience::Workers),
        None
    );

    let managers_only = [entry(
        "canvas",
        "Canvas",
        "Collaborative multi-agent board",
        CoreAppAudience::Managers,
        None,
    )];
    assert_eq!(
        compose_core_apps_section(&managers_only, PromptAudience::Workers),
        None
    );
    let managers_section =
        compose_core_apps_section(&managers_only, PromptAudience::Managers).expect("managers");
    assert_eq!(
        managers_section,
        "Core apps:\n- canvas (Canvas): Collaborative multi-agent board \u{2014} launch: `domios app launch canvas --scope <tab|team|general>`"
    );
}

#[test]
fn audience_all_reaches_both_managers_and_workers_while_managers_never_leak() {
    let apps = [
        entry(
            "zeta-board",
            "Zeta Board",
            "Manager-only visual board",
            CoreAppAudience::Managers,
            Some(("zeta", Some("zeta --help"))),
        ),
        entry(
            "alpha-pad",
            "Alpha Pad",
            "Shared scratchpad for all agents",
            CoreAppAudience::All,
            Some(("apad", None)),
        ),
        entry(
            LIVE_TRANSCRIPT_SLUG,
            "Live Transcript",
            "Must never enter agent core prompt",
            CoreAppAudience::All,
            None,
        ),
    ];

    let managers = compose_core_apps_section(&apps, PromptAudience::Managers).unwrap();
    let manager_lines: Vec<&str> = managers.lines().collect();
    assert_eq!(manager_lines.len(), 3);
    assert_eq!(manager_lines[0], CORE_APPS_HEADING);
    assert!(manager_lines[1].starts_with("- alpha-pad (Alpha Pad):"));
    assert!(manager_lines[1].contains("; CLI: `apad`"));
    assert!(manager_lines[2].starts_with("- zeta-board (Zeta Board):"));
    assert!(manager_lines[2].contains("; CLI: `zeta`; help: `zeta --help`"));
    assert!(!managers.contains(LIVE_TRANSCRIPT_SLUG));

    let workers = compose_core_apps_section(&apps, PromptAudience::Workers).unwrap();
    let worker_lines: Vec<&str> = workers.lines().collect();
    assert_eq!(worker_lines.len(), 2);
    assert_eq!(worker_lines[0], CORE_APPS_HEADING);
    assert!(worker_lines[1].starts_with("- alpha-pad (Alpha Pad):"));
    assert!(!workers.contains("zeta-board"));
    assert!(!workers.contains(LIVE_TRANSCRIPT_SLUG));
}

#[test]
fn lines_stay_within_200_chars_deduplicated_and_capped() {
    let long_desc = "x".repeat(240);
    let long_entry = entry(
        "long-app",
        "Very Long App Title",
        &long_desc,
        CoreAppAudience::All,
        Some(("long-cli", Some("long-cli --help"))),
    );
    let line = format_core_app_prompt_line(&long_entry).expect("formatted");
    assert!(
        line.chars().count() <= MAX_CORE_APP_PROMPT_LINE_CHARS,
        "line exceeded 200 chars: {} ({line})",
        line.chars().count()
    );
    assert!(line.contains("domios app launch long-app --scope <tab|team|general>"));

    let mut many: Vec<CoreAppPromptEntry> = (0..25)
        .map(|i| {
            entry(
                &format!("app-{i:02}"),
                &format!("App {i}"),
                "Compact description",
                CoreAppAudience::Managers,
                None,
            )
        })
        .collect();
    many.push(entry(
        "app-00",
        "Duplicate",
        "Duplicate slug must dedup",
        CoreAppAudience::Managers,
        None,
    ));

    let section = compose_core_apps_section(&many, PromptAudience::Managers).unwrap();
    let bullet_count = section.lines().filter(|l| l.starts_with("- ")).count();
    assert_eq!(bullet_count, MAX_CORE_APP_PROMPT_ENTRIES);
    assert_eq!(section.matches("- app-00 ").count(), 1);
}
