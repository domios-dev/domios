use super::*;
use std::io::{BufRead, BufReader, Read};
use std::process::Stdio;
use std::sync::mpsc;
use std::time::Duration;

#[test]
fn foreground_cleanup_reaps_child_and_joins_descendant_pipe_readers() {
    let _guard = crate::js_runtime::PROCESS_TEST_LOCK.lock();
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("powershell");
        command.args([
            "-NoProfile", "-Command",
            r#"$p = Start-Process -FilePath powershell -ArgumentList @('-NoProfile','-Command','$null = ([System.Threading.ManualResetEvent]::new($false)).WaitOne()') -NoNewWindow -PassThru; [Console]::Out.WriteLine($p.Id); [Console]::Out.Flush(); $null = ([System.Threading.ManualResetEvent]::new($false)).WaitOne()"#,
        ]);
        command
    };
    #[cfg(unix)]
    let mut command = {
        // dash gives an async list /dev/null stdin even with `<&0`, so a stdin reader exits 0
        // on its own; `tail -f /dev/null` ends only when the cancellation SIGKILLs the group.
        let mut command = Command::new("sh");
        command.args(["-c", "tail -f /dev/null & echo $!; wait"]);
        command
    };
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let mut child = Owned::spawn(&mut command).unwrap();
    let stdout = child.stdout.take().unwrap();
    let (ready_tx, ready_rx) = mpsc::channel();
    let (eof_tx, eof_rx) = mpsc::channel();
    child.add_reader(std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let ready = reader.read_line(&mut line).map(|_| line);
        let _ = ready_tx.send(ready);
        let mut rest = Vec::new();
        let result = reader.read_to_end(&mut rest);
        let _ = eof_tx.send(result);
    }));
    let line = ready_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("descendant must announce readiness")
        .unwrap();
    let descendant: u32 = line.trim().parse().expect("exact descendant pid");
    assert_ne!(descendant, child.id());
    #[cfg(windows)]
    assert!(child
        .target
        .job
        .process_ids()
        .unwrap()
        .contains(&descendant));
    let cancellation = std::sync::Arc::new(super::super::control::Process::default());
    let _scope = super::super::control::Scope::new(cancellation.clone());
    let registration = super::super::control::spawned(child.target());
    cancellation.cancel();
    let status = child.finish().expect("direct child must be reaped");
    assert!(!status.success());
    assert!(child.try_wait().unwrap().is_some());
    assert!(child.readers.is_empty());
    assert!(eof_rx
        .try_recv()
        .expect("joined reader must observe EOF")
        .is_ok());
    #[cfg(windows)]
    assert!(child.target.job.process_ids().unwrap().is_empty());
    drop(registration);
}

#[test]
fn plan_termination_escalates_gracefully_on_unix_and_forces_when_needed() {
    assert_eq!(
        plan_termination(true, false, true),
        TerminationStep::GracefulThenForce
    );
    assert_eq!(
        plan_termination(true, true, true),
        TerminationStep::ForceOnly
    );
    assert_eq!(
        plan_termination(false, false, true),
        TerminationStep::ForceOnly
    );
    assert_eq!(
        plan_termination(false, true, true),
        TerminationStep::ForceOnly
    );
    assert_eq!(
        plan_termination(false, true, false),
        TerminationStep::ReapOnly
    );
    assert_eq!(
        plan_termination(true, true, false),
        TerminationStep::ReapOnly
    );
}

#[test]
fn detached_close_kills_leader_and_descendant_without_survivors() {
    let _guard = crate::js_runtime::PROCESS_TEST_LOCK.lock();
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("powershell");
        command.args([
            "-NoProfile",
            "-Command",
            r#"$p = Start-Process -FilePath powershell -ArgumentList @('-NoProfile','-Command','$null = ([System.Threading.ManualResetEvent]::new($false)).WaitOne()') -NoNewWindow -PassThru; [Console]::Out.WriteLine($p.Id); [Console]::Out.Flush(); $null = ([System.Threading.ManualResetEvent]::new($false)).WaitOne()"#,
        ]);
        command
    };
    #[cfg(unix)]
    let mut command = {
        let mut command = Command::new("sh");
        command.args(["-c", "trap '' TERM; tail -f /dev/null & echo $!; wait"]);
        command
    };
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let detached = Detached::spawn(&mut command, false).unwrap();
    let stdout = detached.take_stdout().unwrap();
    let (ready_tx, ready_rx) = mpsc::channel();
    let (eof_tx, eof_rx) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let ready = reader.read_line(&mut line).map(|_| line);
        let _ = ready_tx.send(ready);
        let mut rest = Vec::new();
        let result = reader.read_to_end(&mut rest);
        let _ = eof_tx.send(result);
    });
    let line = ready_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("descendant must announce readiness")
        .unwrap();
    let descendant: u32 = line.trim().parse().expect("exact descendant pid");
    assert_ne!(descendant, detached.pid());
    #[cfg(windows)]
    assert!(detached
        .target()
        .job
        .process_ids()
        .unwrap()
        .contains(&descendant));

    detached.close_tree(Duration::from_millis(100), FORCED_TERMINATE_TIMEOUT);

    assert!(eof_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("leader and descendant must close stdout on close_tree")
        .is_ok());
    reader.join().unwrap();
    #[cfg(windows)]
    assert!(detached.target().job.process_ids().unwrap().is_empty());
}

#[test]
fn detached_piped_stdin_delivers_data_and_closes_on_close_tree() {
    let _guard = crate::js_runtime::PROCESS_TEST_LOCK.lock();
    #[cfg(windows)]
    let mut command = {
        let mut command = Command::new("powershell");
        command.args([
            "-NoProfile",
            "-Command",
            r#"$line = [Console]::In.ReadLine(); [Console]::Out.WriteLine("got:$line"); [Console]::Out.Flush(); $null = [Console]::In.ReadToEnd()"#,
        ]);
        command
    };
    #[cfg(unix)]
    let mut command = {
        let mut command = Command::new("sh");
        command.args([
            "-c",
            "IFS= read -r line; printf 'got:%s\\n' \"$line\"; cat >/dev/null",
        ]);
        command
    };
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let detached = Detached::spawn(&mut command, true).unwrap();
    let stdout = detached.take_stdout().unwrap();
    let (line_tx, line_rx) = mpsc::channel();
    let (eof_tx, eof_rx) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let first = reader.read_line(&mut line).map(|_| line);
        let _ = line_tx.send(first);
        let mut rest = Vec::new();
        let _ = eof_tx.send(reader.read_to_end(&mut rest));
    });

    assert_eq!(detached.write_stdin(b"hello-pipe\n", false), Ok(11));
    let observed = line_rx
        .recv_timeout(Duration::from_secs(10))
        .expect("child must echo stdin line")
        .unwrap();
    assert_eq!(observed.trim(), "got:hello-pipe");

    detached.close_tree(GRACEFUL_TERMINATE_TIMEOUT, FORCED_TERMINATE_TIMEOUT);
    assert!(eof_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("teardown must close stdin and exit child")
        .is_ok());
    reader.join().unwrap();
    assert_eq!(
        detached.write_stdin(b"after-close\n", false),
        Err(super::super::protocol::ExecWriteErrorCode::ProcessExited)
    );
}
