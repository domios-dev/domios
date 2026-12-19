use super::*;
use std::path::PathBuf;

fn proc_entry(
    pid: u32,
    parent_pid: u32,
    born: u128,
    argv: &[&str],
    cwd: Option<&str>,
) -> ObservedProcess {
    ObservedProcess {
        pid,
        parent_pid,
        born,
        argv: argv.iter().map(|part| (*part).to_owned()).collect(),
        cwd: cwd.map(PathBuf::from),
    }
}

#[test]
fn selects_top_level_command_roots_and_excludes_baseline_mcp_and_console_hosts() {
    let host_mcp = HostMcpFilter {
        command: "/usr/local/bin/domios".into(),
        args: vec![
            "mcp".into(),
            "serve".into(),
            "--tab".into(),
            "tab-1".into(),
            "--binding-nonce".into(),
            "nonce-1".into(),
        ],
    };
    let baseline = vec![(101, 10)];
    let observed = vec![
        proc_entry(100, 1, 1, &["harness", "acp"], Some("/repo")),
        proc_entry(101, 100, 10, &["language-server", "--stdio"], Some("/repo")),
        proc_entry(
            102,
            101,
            20,
            &[
                "/usr/local/bin/domios",
                "mcp",
                "serve",
                "--tab",
                "tab-1",
                "--binding-nonce",
                "nonce-1",
            ],
            Some("/repo"),
        ),
        proc_entry(
            103,
            101,
            30,
            &["npx", "@modelcontextprotocol/server-filesystem", "/repo"],
            Some("/repo"),
        ),
        proc_entry(104, 103, 31, &["node", "server.js"], Some("/repo")),
        proc_entry(
            200,
            101,
            50,
            &[
                "pwsh.exe",
                "-NoProfile",
                "-Command",
                "cargo nextest run -p codeterm-service-core",
            ],
            Some("/repo"),
        ),
        proc_entry(201, 200, 51, &["conhost.exe", "0x4"], Some("/repo")),
        proc_entry(
            202,
            200,
            52,
            &["cargo.exe", "nextest", "run", "-p", "codeterm-service-core"],
            Some("/repo"),
        ),
        proc_entry(
            203,
            202,
            53,
            &["rustc.exe", "--crate-name", "foo"],
            Some("/repo"),
        ),
        proc_entry(
            300,
            101,
            60,
            &["python3", "scripts/build.py", "--watch"],
            None,
        ),
    ];

    let selected =
        select_background_processes(100, &observed, &baseline, &[], Some(&host_mcp), "/repo");
    assert_eq!(
        selected,
        vec![
            SelectedBackgroundProcess {
                pid: 200,
                born: 50,
                parent_pid: None,
                command: "cargo nextest run -p codeterm-service-core".into(),
                cwd: "/repo".into(),
                promoted_child: None,
                children: vec![
                    SelectedBackgroundChild {
                        pid: 202,
                        born: 52,
                        command: "cargo nextest run -p codeterm-service-core".into(),
                    },
                    SelectedBackgroundChild {
                        pid: 203,
                        born: 53,
                        command: "rustc --crate-name foo".into(),
                    },
                ],
            },
            SelectedBackgroundProcess {
                pid: 300,
                born: 60,
                parent_pid: None,
                command: "python3 scripts/build.py --watch".into(),
                cwd: "/repo".into(),
                promoted_child: None,
                children: Vec::new(),
            },
        ]
    );
}

#[test]
fn recycled_baseline_pid_with_new_birth_token_is_not_excluded() {
    let baseline = vec![(200, 10)];
    let observed = vec![proc_entry(
        200,
        100,
        99,
        &["bash", "-lc", "npm test"],
        Some("/repo"),
    )];
    let selected = select_background_processes(100, &observed, &baseline, &[], None, "/repo");
    assert_eq!(selected.len(), 1);
    assert_eq!(selected[0].pid, 200);
    assert_eq!(selected[0].born, 99);
    assert_eq!(selected[0].command, "npm test");
    assert!(selected[0].children.is_empty());
}

#[test]
fn bare_shell_resolves_to_active_child_and_idle_bare_shell_is_skipped() {
    let observed = vec![
        proc_entry(400, 100, 10, &["pwsh.exe", "-NoProfile"], Some("/repo")),
        proc_entry(401, 100, 20, &["bash", "-l"], Some("/repo")),
        proc_entry(402, 401, 21, &["cargo", "test", "--lib"], Some("/repo")),
    ];
    let selected = select_background_processes(100, &observed, &[], &[], None, "/repo");
    assert_eq!(
        selected,
        vec![SelectedBackgroundProcess {
            pid: 401,
            born: 20,
            parent_pid: None,
            command: "cargo test --lib".into(),
            cwd: "/repo".into(),
            promoted_child: Some((402, 21)),
            children: Vec::new(),
        }]
    );
}

#[test]
fn groups_exited_pipeline_siblings_subshells_and_orphaned_sccache_into_one_command() {
    let observed = vec![
        proc_entry(100, 1, 1, &["harness", "acp"], Some("/repo")),
        // Exited launcher shell 900 spawned build.sh | tee -a /tmp/build-check.log
        proc_entry(
            41209,
            900,
            50,
            &["tee", "-a", "/tmp/build-check.log"],
            Some("/repo"),
        ),
        proc_entry(
            41208,
            900,
            50,
            &["bash", "scripts/build.sh", "check"],
            Some("/repo"),
        ),
        proc_entry(
            41231,
            41208,
            51,
            &["bash", "scripts/build.sh", "check"],
            Some("/repo"),
        ),
        // Detached compiler daemon whose short-lived client parent 950 already exited
        proc_entry(40977, 950, 52, &["sccache"], Some("/repo")),
    ];
    let selected = select_background_processes(100, &observed, &[], &[], None, "/repo");
    assert_eq!(selected.len(), 1);
    assert_eq!(selected[0].pid, 41208);
    assert_eq!(selected[0].parent_pid, Some(900));
    assert_eq!(selected[0].command, "bash scripts/build.sh check");
    assert_eq!(
        selected[0]
            .children
            .iter()
            .map(|child| (child.pid, child.command.as_str()))
            .collect::<Vec<_>>(),
        vec![
            (41209, "tee -a /tmp/build-check.log"),
            (41231, "bash scripts/build.sh check"),
            (40977, "sccache"),
        ]
    );
}

#[test]
fn excluded_console_host_between_parent_and_child_does_not_split_the_tree() {
    let observed = vec![
        proc_entry(100, 1, 1, &["harness", "acp"], Some("/repo")),
        proc_entry(
            500,
            100,
            10,
            &["bash", "scripts/build.sh", "check"],
            Some("/repo"),
        ),
        proc_entry(501, 500, 11, &["conhost.exe", "0x4"], Some("/repo")),
        proc_entry(502, 501, 12, &["cargo", "nextest", "run"], Some("/repo")),
    ];
    let selected = select_background_processes(100, &observed, &[], &[], None, "/repo");
    assert_eq!(selected.len(), 1);
    assert_eq!(selected[0].pid, 500);
    assert_eq!(selected[0].children.len(), 1);
    assert_eq!(selected[0].children[0].pid, 502);
}

#[test]
fn a_shell_that_only_launches_a_tool_server_is_not_a_background_command() {
    let server = [
        proc_entry(100, 1, 1, &["harness", "acp"], Some("/repo")),
        proc_entry(
            600,
            100,
            10,
            &["cmd.exe", "/d", "/s", "/c", "npx -y opaque-mcp --stdio"],
            Some("/repo"),
        ),
        proc_entry(601, 600, 11, &["conhost.exe", "0x4"], Some("/repo")),
        proc_entry(
            602,
            600,
            12,
            &["node", "npx-cli.js", "-y", "opaque-mcp"],
            Some("/repo"),
        ),
        proc_entry(603, 602, 13, &["node", "server.js"], Some("/repo")),
    ];
    assert!(select_background_processes(100, &server, &[], &[], None, "/repo").is_empty());

    let mut mixed = server.to_vec();
    mixed.push(proc_entry(604, 600, 14, &["cargo", "test"], Some("/repo")));
    assert_eq!(
        select_background_processes(100, &mixed, &[], &[], None, "/repo").len(),
        1,
        "a shell that also runs a command stays visible"
    );
}

#[test]
fn standalone_orphaned_compiler_daemon_stays_visible_when_root_exited() {
    let observed = vec![
        proc_entry(100, 1, 1, &["harness", "acp"], Some("/repo")),
        proc_entry(40977, 950, 52, &["sccache"], Some("/repo")),
    ];
    let selected = select_background_processes(100, &observed, &[], &[], None, "/repo");
    assert_eq!(selected.len(), 1);
    assert_eq!(selected[0].pid, 40977);
    assert_eq!(selected[0].command, "sccache");
    assert!(selected[0].children.is_empty());
}

#[test]
fn os_process_id_roundtrip_and_invalid_rejection() {
    let encoded = format_os_process_id(4242, 987654321);
    assert_eq!(encoded, "os:4242:987654321");
    assert_eq!(parse_os_process_id(&encoded), Some((4242, 987654321)));
    assert_eq!(parse_os_process_id("os:1:10"), None);
    assert_eq!(parse_os_process_id("os:0:10"), None);
    assert_eq!(parse_os_process_id("bridge:abc"), None);
    assert_eq!(parse_os_process_id("os:notapid:10"), None);
}

#[test]
fn exit_wait_cancel_signals_cleanly() {
    let cancel = ExitWaitCancel::new().expect("create cancel signal");
    cancel.cancel();
    // Repeated cancel must stay idempotent and panic-free.
    cancel.cancel();
}

#[test]
fn late_start_declared_infrastructure_daemon_is_excluded_while_preserving_real_child_work_and_pid_reuse(
) {
    let declared = vec![RuntimeInfrastructureProcess {
        executable: "runtime-pty".into(),
        args_prefix: vec!["daemon".into()],
    }];

    // Idle runtime with only a late-start PTY daemon (spawned after baseline capture):
    // must be classified as infrastructure and never offered as cancellable user work.
    let idle_observed = vec![
        proc_entry(100, 1, 1, &["runtime", "serve"], Some("/repo")),
        proc_entry(149, 100, 49, &["conhost.exe", "0x4"], Some("/repo")),
        proc_entry(
            150,
            149,
            50,
            &[
                "C:/tools/runtime-pty.exe",
                "daemon",
                "--runtime-dir",
                "C:/state/runtime/pty",
                "--name",
                "76e2f9d5-5401-4208-954a-456f9a92425b",
            ],
            Some("/repo"),
        ),
    ];
    let infra = classify_infrastructure_identities(100, &idle_observed, &[], &declared);
    assert!(infra.contains(&(150, 50)));
    assert!(
        select_background_processes(100, &idle_observed, &[], &declared, None, "/repo").is_empty()
    );

    // Real user commands hosted under the same late-start daemon remain separate top-level entries,
    // keep their own descendants and promoted child watch identity, and never expose the daemon.
    let active_observed = vec![
        proc_entry(100, 1, 1, &["runtime", "serve"], Some("/repo")),
        proc_entry(
            150,
            100,
            50,
            &[
                "runtime-pty",
                "daemon",
                "--runtime-dir",
                "/state/pty",
                "--name",
                "abc",
            ],
            Some("/repo"),
        ),
        proc_entry(
            200,
            150,
            60,
            &["pwsh.exe", "-NoProfile", "-Command", "cargo test --lib"],
            Some("/repo"),
        ),
        proc_entry(201, 200, 61, &["cargo.exe", "test", "--lib"], Some("/repo")),
        proc_entry(300, 150, 70, &["bash", "-l"], Some("/repo")),
        proc_entry(301, 300, 71, &["node", "dev-server.mjs"], Some("/repo")),
    ];
    let selected =
        select_background_processes(100, &active_observed, &[], &declared, None, "/repo");
    assert_eq!(
        selected,
        vec![
            SelectedBackgroundProcess {
                pid: 200,
                born: 60,
                parent_pid: None,
                command: "cargo test --lib".into(),
                cwd: "/repo".into(),
                promoted_child: None,
                children: vec![SelectedBackgroundChild {
                    pid: 201,
                    born: 61,
                    command: "cargo test --lib".into(),
                }],
            },
            SelectedBackgroundProcess {
                pid: 300,
                born: 70,
                parent_pid: None,
                command: "node dev-server.mjs".into(),
                cwd: "/repo".into(),
                promoted_child: Some((301, 71)),
                children: Vec::new(),
            },
        ]
    );

    // A user command running the same executable inside a shell or detached from an exited shell
    // is not a direct runtime infrastructure descendant and stays visible as cancellable user work.
    let user_spawned = vec![
        proc_entry(100, 1, 1, &["runtime", "serve"], Some("/repo")),
        proc_entry(150, 100, 50, &["runtime-pty", "daemon"], Some("/repo")),
        proc_entry(
            400,
            150,
            80,
            &["bash", "-lc", "runtime-pty daemon --name user-test"],
            Some("/repo"),
        ),
        proc_entry(
            401,
            400,
            81,
            &["runtime-pty", "daemon", "--name", "user-test"],
            Some("/repo"),
        ),
        proc_entry(
            500,
            999,
            82,
            &["runtime-pty", "daemon", "--name", "detached-user"],
            Some("/repo"),
        ),
    ];
    let user_infra = classify_infrastructure_identities(100, &user_spawned, &[], &declared);
    assert!(user_infra.contains(&(150, 50)));
    assert!(!user_infra.contains(&(401, 81)));
    assert!(!user_infra.contains(&(500, 82)));
    let user_selected =
        select_background_processes(100, &user_spawned, &[], &declared, None, "/repo");
    assert_eq!(user_selected.len(), 2);
    assert_eq!(user_selected[0].pid, 400);
    assert_eq!(user_selected[0].children.len(), 1);
    assert_eq!(user_selected[0].children[0].pid, 401);
    assert_eq!(user_selected[1].pid, 500);

    // If PID 150 exits and is recycled with a new birth token by genuine user work,
    // exact incarnation ownership prevents false exclusion.
    let reused_pid = vec![
        proc_entry(100, 1, 1, &["runtime", "serve"], Some("/repo")),
        proc_entry(150, 100, 99, &["python3", "worker.py"], Some("/repo")),
    ];
    let reused_selected =
        select_background_processes(100, &reused_pid, &[(150, 50)], &declared, None, "/repo");
    assert_eq!(reused_selected.len(), 1);
    assert_eq!(reused_selected[0].pid, 150);
    assert_eq!(reused_selected[0].born, 99);
    assert_eq!(reused_selected[0].command, "python3 worker.py");
}
