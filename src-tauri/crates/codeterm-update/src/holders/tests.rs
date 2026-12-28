use super::*;

#[test]
fn live_shell_ancestry_survives_new_children_at_every_scan_and_rejects_foreign_reuse() {
    let approved = HolderTab {
        process: HolderProcess {
            pid: 42,
            created: 123,
        },
        shell: Some(HolderProcess {
            pid: 7,
            created: 100,
        }),
        owned_processes: Vec::new(),
        tab_id: "build".into(),
        title: "Build".into(),
        workspace: "Art Engine".into(),
        command: "cargo build".into(),
        busy: true,
        pty_id: "shell".into(),
        pty_generation: 1,
        input_revision: 3,
    };
    for (index, phase) in ["refresh", "preflight", "reservation", "exit scan"]
        .into_iter()
        .enumerate()
    {
        let subject = HolderProcess {
            pid: 50 + index as u32,
            created: 200 + index as u64,
        };
        let table = std::collections::HashMap::from([
            (7, (100, 0)),
            (8, (150, 7)),
            (subject.pid, (subject.created, 8)),
        ]);
        let mut current = approved.clone();
        current.process = subject.clone();
        assert!(
            validate_refreshed_tabs(std::slice::from_ref(&approved), &[current]).is_ok(),
            "{phase}"
        );
        assert!(
            owns_process(&approved, &subject, |pid| table.get(&pid).copied()),
            "{phase}"
        );
        assert!(!table.contains_key(&approved.process.pid));
    }
    let reused_owned = HolderProcess {
        pid: 42,
        created: 900,
    };
    let live_owned =
        std::collections::HashMap::from([(42, (900, 8)), (8, (150, 7)), (7, (100, 0))]);
    let mut refreshed = approved.clone();
    refreshed.process = reused_owned.clone();
    assert!(validate_refreshed_tabs(std::slice::from_ref(&approved), &[refreshed]).is_ok());
    assert!(owns_process(&approved, &reused_owned, |pid| live_owned
        .get(&pid)
        .copied()));
    let foreign = std::collections::HashMap::from([(42, (900, 99)), (99, (800, 0)), (7, (100, 0))]);
    assert!(!owns_process(&approved, &approved.process, |pid| foreign
        .get(&pid)
        .copied()));
    assert!(!owns_process(
        &approved,
        &HolderProcess {
            pid: 42,
            created: 900
        },
        |pid| foreign.get(&pid).copied()
    ));
    let reused_parent =
        std::collections::HashMap::from([(50, (200, 8)), (8, (201, 7)), (7, (100, 0))]);
    assert!(!owns_process(
        &approved,
        &HolderProcess {
            pid: 50,
            created: 200
        },
        |pid| reused_parent.get(&pid).copied()
    ));
    let detached = HolderProcess {
        pid: 60,
        created: 300,
    };
    let detached_table = std::collections::HashMap::from([(60, (300, 59))]);
    assert!(!owns_process(&approved, &detached, |pid| detached_table
        .get(&pid)
        .copied()));
    let mut recorded = approved.clone();
    recorded.owned_processes.push(detached.clone());
    assert!(owns_process(&recorded, &detached, |pid| detached_table
        .get(&pid)
        .copied()));
    let reused_detached = std::collections::HashMap::from([(60, (301, 59))]);
    assert!(!owns_process(
        &recorded,
        &HolderProcess {
            pid: 60,
            created: 301
        },
        |pid| reused_detached.get(&pid).copied()
    ));
}

#[test]
fn refresh_accepts_changed_children_but_refuses_reused_pids_and_unseen_shells() {
    let original = HolderTab {
        process: HolderProcess {
            pid: 42,
            created: 123,
        },
        shell: Some(HolderProcess {
            pid: 7,
            created: 100,
        }),
        owned_processes: Vec::new(),
        tab_id: "build".into(),
        title: "Build".into(),
        workspace: "Art Engine".into(),
        command: "cargo build".into(),
        busy: true,
        pty_id: "shell".into(),
        pty_generation: 1,
        input_revision: 3,
    };
    for (case, allowed) in [
        ("child", true),
        ("gone", true),
        ("reused", false),
        ("tab", false),
        ("shell", false),
        ("generation", false),
        ("input", false),
    ] {
        let mut current = original.clone();
        match case {
            "child" => {
                current.process.pid += 1;
                current.process.created += 1;
            }
            "reused" => current.shell.as_mut().unwrap().created += 1,
            "tab" => current.tab_id = "unseen-build".into(),
            "shell" => current.pty_id = "another-shell".into(),
            "generation" => current.pty_generation += 1,
            "input" => current.input_revision += 1,
            _ => {}
        }
        let actual = if case == "gone" {
            Vec::new()
        } else {
            vec![original.clone(), current.clone()]
        };
        let result = validate_refreshed_tabs(std::slice::from_ref(&original), &actual);
        assert_eq!(result.is_ok(), allowed, "{case}");
        if !allowed {
            assert_eq!(result.unwrap_err(), changed_tab(&current));
        }
    }
}

#[test]
fn refusal_names_busy_tabs_and_preserves_idle_tabs() {
    let tab = BusyTab {
        tab_id: "utility-1".into(),
        title: "Build".into(),
        workspace: "Project".into(),
        command: "node long-task.js".into(),
    };
    let message = refusal([tab]).unwrap();
    assert!(message.contains("Build in Project: node long-task.js"));
    assert!(message.contains(r#""tab_id":"utility-1""#));
    assert!(refusal([]).is_none());
}
