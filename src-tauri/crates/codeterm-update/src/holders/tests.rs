use super::*;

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
