#[cfg(windows)]
mod windows_tests {
    use super::super::{
        apply_process_priority, no_window_std_suspended_with_priority, BELOW_NORMAL_PRIORITY_CLASS,
    };
    use crate::windows_job::Job;
    use std::io::{BufRead, BufReader, Read, Write};
    use std::process::{Command, Stdio};
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetPriorityClass, SetPriorityClass, NORMAL_PRIORITY_CLASS,
    };

    const PROBE_ROLE_ENV: &str = "CODETERM_PRIORITY_PROBE_ROLE";
    const PROBE_TEST: &str = "process_util::priority::tests::windows_tests::priority_probe_child";
    const WAIT_TEST: &str = "process_util::priority::tests::windows_tests::priority_wait_child";

    fn parse_u32_field(stdout: &str, prefix: &str) -> u32 {
        stdout
            .lines()
            .find_map(|line| {
                let (_, value) = line.split_once(prefix)?;
                value.trim().parse::<u32>().ok()
            })
            .unwrap_or_else(|| panic!("missing `{prefix}` in output:\n{stdout}"))
    }

    fn spawn_probe(lower: bool) -> String {
        let mut cmd = Command::new(std::env::current_exe().expect("current_exe"));
        cmd.args([
            "--exact",
            PROBE_TEST,
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(PROBE_ROLE_ENV, "child")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        no_window_std_suspended_with_priority(&mut cmd, lower);
        let child = cmd.spawn().expect("spawn probe child");
        let _job = Job::attach_std(&child).expect("attach child to job");
        let output = child.wait_with_output().expect("wait probe child");
        assert!(
            output.status.success(),
            "probe failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    #[test]
    #[ignore = "subprocess helper invoked by priority tests"]
    fn priority_probe_child() {
        let role = std::env::var(PROBE_ROLE_ENV).unwrap_or_default();
        let current = unsafe { GetPriorityClass(GetCurrentProcess()) };
        if role == "grandchild" {
            println!("\nGRANDCHILD={current}");
            let _ = std::io::stdout().flush();
            return;
        }
        println!("\nSELF={current}");
        let mut grandchild = Command::new(std::env::current_exe().expect("current_exe"));
        grandchild
            .args([
                "--exact",
                PROBE_TEST,
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(PROBE_ROLE_ENV, "grandchild")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        crate::process_util::no_window_std(&mut grandchild);
        let output = grandchild.output().expect("spawn grandchild");
        assert!(output.status.success());
        let gc_out = String::from_utf8_lossy(&output.stdout);
        let gc_prio = parse_u32_field(&gc_out, "GRANDCHILD=");
        println!("GRANDCHILD={gc_prio}");

        let raised_ok =
            unsafe { SetPriorityClass(GetCurrentProcess(), NORMAL_PRIORITY_CLASS) != 0 };
        let after_raise = unsafe { GetPriorityClass(GetCurrentProcess()) };
        println!("RAISED_OK={}", u32::from(raised_ok));
        println!("RAISED={after_raise}");
        let _ = std::io::stdout().flush();
    }

    #[test]
    #[ignore = "subprocess helper invoked by priority tests"]
    fn priority_wait_child() {
        let initial = unsafe { GetPriorityClass(GetCurrentProcess()) };
        println!("\nREADY={initial}");
        let _ = std::io::stdout().flush();
        let mut buf = Vec::new();
        let _ = std::io::stdin().read_to_end(&mut buf);
        let final_prio = unsafe { GetPriorityClass(GetCurrentProcess()) };
        println!("\nFINAL={final_prio}");
        let _ = std::io::stdout().flush();
    }

    #[test]
    fn windows_creation_flag_lowers_child_and_grandchild_while_allowing_self_raise() {
        let parent_prio = unsafe { GetPriorityClass(GetCurrentProcess()) };
        let normal_out = spawn_probe(false);
        assert_eq!(parse_u32_field(&normal_out, "SELF="), parent_prio);
        assert_eq!(parse_u32_field(&normal_out, "GRANDCHILD="), parent_prio);

        let lower_out = spawn_probe(true);
        assert_eq!(
            parse_u32_field(&lower_out, "SELF="),
            BELOW_NORMAL_PRIORITY_CLASS
        );
        assert_eq!(
            parse_u32_field(&lower_out, "GRANDCHILD="),
            BELOW_NORMAL_PRIORITY_CLASS
        );
        assert_eq!(parse_u32_field(&lower_out, "RAISED_OK="), 1);
        assert_eq!(
            parse_u32_field(&lower_out, "RAISED="),
            NORMAL_PRIORITY_CLASS
        );
    }

    #[test]
    fn windows_live_toggle_updates_running_child_priority() {
        let mut cmd = Command::new(std::env::current_exe().expect("current_exe"));
        cmd.args([
            "--exact",
            WAIT_TEST,
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        no_window_std_suspended_with_priority(&mut cmd, true);
        let mut child = cmd.spawn().expect("spawn wait child");
        let _job = Job::attach_std(&child).expect("attach wait child");
        let pid = child.id();
        let stdout = child.stdout.take().expect("stdout");
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            let read = reader.read_line(&mut line).expect("read READY");
            assert!(read > 0, "wait child exited before READY");
            if let Some((_, initial)) = line.split_once("READY=") {
                assert_eq!(
                    initial.trim().parse::<u32>().unwrap(),
                    BELOW_NORMAL_PRIORITY_CLASS
                );
                break;
            }
        }

        assert!(apply_process_priority(pid, false));
        assert!(!apply_process_priority(pid, false));
        assert!(apply_process_priority(pid, true));
        assert!(apply_process_priority(pid, false));

        drop(child.stdin.take());
        let mut rest = String::new();
        reader.read_to_string(&mut rest).expect("read FINAL");
        let status = child.wait().expect("wait exit");
        assert!(status.success());
        assert_eq!(parse_u32_field(&rest, "FINAL="), NORMAL_PRIORITY_CLASS);
    }
}

#[cfg(unix)]
mod unix_tests {
    use super::super::{apply_process_priority, lower_current_process_for_agent, AGENT_CHILD_NICE};
    use std::io::{BufRead, BufReader, Read, Write};
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};

    const PROBE_ROLE_ENV: &str = "CODETERM_PRIORITY_PROBE_ROLE";
    const PROBE_TEST: &str = "process_util::priority::tests::unix_tests::priority_probe_child";
    const WAIT_TEST: &str = "process_util::priority::tests::unix_tests::priority_wait_child";

    fn parse_i32_field(stdout: &str, prefix: &str) -> i32 {
        stdout
            .lines()
            .find_map(|line| {
                let (_, value) = line.split_once(prefix)?;
                value.trim().parse::<i32>().ok()
            })
            .unwrap_or_else(|| panic!("missing `{prefix}` in output:\n{stdout}"))
    }

    fn spawn_probe(lower: bool) -> String {
        let mut cmd = Command::new(std::env::current_exe().expect("current_exe"));
        cmd.args([
            "--exact",
            PROBE_TEST,
            "--ignored",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(PROBE_ROLE_ENV, "child")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
        if lower {
            unsafe {
                cmd.pre_exec(|| {
                    lower_current_process_for_agent();
                    Ok(())
                });
            }
        }
        let output = cmd.output().expect("spawn probe child");
        assert!(
            output.status.success(),
            "probe failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).into_owned()
    }

    #[test]
    #[ignore = "subprocess helper invoked by priority tests"]
    fn priority_probe_child() {
        let role = std::env::var(PROBE_ROLE_ENV).unwrap_or_default();
        let current = unsafe { libc::getpriority(libc::PRIO_PROCESS as _, 0) };
        if role == "grandchild" {
            println!("\nGRANDCHILD={current}");
            let _ = std::io::stdout().flush();
            return;
        }
        println!("\nSELF={current}");
        let output = Command::new(std::env::current_exe().expect("current_exe"))
            .args([
                "--exact",
                PROBE_TEST,
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(PROBE_ROLE_ENV, "grandchild")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .expect("spawn grandchild");
        assert!(output.status.success());
        let gc_out = String::from_utf8_lossy(&output.stdout);
        let gc_nice = parse_i32_field(&gc_out, "GRANDCHILD=");
        println!("GRANDCHILD={gc_nice}");
        let _ = std::io::stdout().flush();
    }

    #[test]
    #[ignore = "subprocess helper invoked by priority tests"]
    fn priority_wait_child() {
        let initial = unsafe { libc::getpriority(libc::PRIO_PROCESS as _, 0) };
        println!("\nREADY={initial}");
        let _ = std::io::stdout().flush();
        let mut buf = Vec::new();
        let _ = std::io::stdin().read_to_end(&mut buf);
        let final_nice = unsafe { libc::getpriority(libc::PRIO_PROCESS as _, 0) };
        println!("\nFINAL={final_nice}");
        let _ = std::io::stdout().flush();
    }

    #[test]
    fn unix_pre_exec_lowers_child_and_grandchild_nice_while_normal_keeps_parent_nice() {
        let parent_nice = unsafe { libc::getpriority(libc::PRIO_PROCESS as _, 0) };
        let normal_out = spawn_probe(false);
        assert_eq!(parse_i32_field(&normal_out, "SELF="), parent_nice);
        assert_eq!(parse_i32_field(&normal_out, "GRANDCHILD="), parent_nice);

        let lower_out = spawn_probe(true);
        let expected = parent_nice.max(AGENT_CHILD_NICE);
        assert_eq!(parse_i32_field(&lower_out, "SELF="), expected);
        assert_eq!(parse_i32_field(&lower_out, "GRANDCHILD="), expected);
    }

    #[test]
    fn unix_live_toggle_lowers_running_child_nice() {
        let parent_nice = unsafe { libc::getpriority(libc::PRIO_PROCESS as _, 0) };
        if parent_nice != 0 {
            return;
        }
        let mut child = Command::new(std::env::current_exe().expect("current_exe"))
            .args([
                "--exact",
                WAIT_TEST,
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn wait child");
        let pid = child.id();
        let stdout = child.stdout.take().expect("stdout");
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        loop {
            line.clear();
            let read = reader.read_line(&mut line).expect("read READY");
            assert!(read > 0, "wait child exited before READY");
            if line.contains("READY=") {
                break;
            }
        }
        assert!(apply_process_priority(pid, true));
        drop(child.stdin.take());
        let mut rest = String::new();
        reader.read_to_string(&mut rest).expect("read FINAL");
        let status = child.wait().expect("wait exit");
        assert!(status.success());
        assert_eq!(parse_i32_field(&rest, "FINAL="), AGENT_CHILD_NICE);
    }
}
