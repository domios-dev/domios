//! Native crash (SIGSEGV / SIGABRT / stack overflow / Windows SEH) → minidump + readable sidecar.
//!
//! Two artifacts per crash:
//!   crash-<ts>-native.dmp — binary minidump (open with minidump_stackwalk, MSVC, Sentry)
//!   crash-<ts>-native.txt — human-readable sidecar (signal, version, log tail)
//!
//! The crash callback runs in a compromised context. We do the bare minimum:
//! open two files, write structured strings, write the minidump. No allocator
//! work beyond what the writers themselves do.

use std::fmt::Write;

use crash_handler::{make_crash_event, CrashEventResult, CrashHandler};

use super::dump_record::{self, DumpOutcome};
use super::report;

/// Install the crash handler. The returned handler must be kept alive for the
/// lifetime of the process — we `Box::leak` it from the caller.
pub fn install() -> Option<CrashHandler> {
    let event = unsafe {
        make_crash_event(|ctx: &crash_handler::CrashContext| {
            on_crash(ctx);
            CrashEventResult::Handled(false)
        })
    };

    match CrashHandler::attach(event) {
        Ok(h) => Some(h),
        Err(e) => {
            log::warn!("[crash] failed to attach native handler: {:?}", e);
            None
        }
    }
}

fn on_crash(ctx: &crash_handler::CrashContext) {
    let exception = describe_ctx(ctx);
    let ts = report::timestamp_slug();
    let dir = report::crashes_dir();
    let dmp_path = dir.join(format!("crash-{}-native.dmp", ts));
    let txt_path = dir.join(format!("crash-{}-native.txt", ts));

    let header = report::header("native");
    let log_tail = report::log_tail(200);
    record_native_dump(&exception, &header, &log_tail, &dmp_path, &txt_path, || {
        write_minidump(ctx, &dmp_path)
    });

    crash_handler::write_stderr("\n[crash] native crash written, see ~/.domios/crashes/\n");
}

fn record_native_dump(
    exception: &str,
    header: &str,
    log_tail: &str,
    dmp_path: &std::path::Path,
    txt_path: &std::path::Path,
    write: impl FnOnce() -> bool,
) -> DumpOutcome {
    let compose = |outcome: &DumpOutcome| {
        let mut s = header.to_string();
        let _ = writeln!(s);
        let _ = writeln!(s, "Signal/Exception: {}", exception);
        let _ = writeln!(s);
        let _ = writeln!(s, "{}", outcome.render(dmp_path));
        let _ = writeln!(s);
        let _ = writeln!(s, "Recent log tail (last 200 lines):");
        let _ = writeln!(s, "---");
        let _ = writeln!(s, "{}", log_tail);
        s
    };

    dump_record::record_guarded_dump(dmp_path, txt_path, compose, write)
}

#[cfg(target_os = "macos")]
fn write_minidump(ctx: &crash_handler::CrashContext, path: &std::path::Path) -> bool {
    use minidump_writer::minidump_writer::MinidumpWriter;
    let Ok(mut file) = std::fs::File::create(path) else {
        return false;
    };
    // Rebuild the context (it's not Clone) into a value-owned form for the writer.
    let owned = crash_context::CrashContext {
        task: ctx.task,
        thread: ctx.thread,
        handler_thread: ctx.handler_thread,
        exception: ctx.exception.map(|e| crash_context::ExceptionInfo {
            kind: e.kind,
            code: e.code,
            subcode: e.subcode,
        }),
    };
    MinidumpWriter::with_crash_context(owned)
        .dump(&mut file)
        .is_ok()
}

#[cfg(target_os = "windows")]
fn write_minidump(ctx: &crash_handler::CrashContext, path: &std::path::Path) -> bool {
    use minidump_writer::minidump_writer::MinidumpWriter;
    let Ok(mut file) = std::fs::File::create(path) else {
        return false;
    };
    // `dump_local_context` captures the handler's own thread and zeroes the exception
    // record, so the faulting context has to be threaded through explicitly.
    let crash_context = crash_context::CrashContext {
        // Both crash-context 0.6 and 0.8 bind the Win32 #[repr(C)] EXCEPTION_POINTERS layout.
        exception_pointers: ctx.exception_pointers.cast(),
        exception_code: ctx.exception_code,
        process_id: ctx.process_id,
        thread_id: ctx.thread_id,
    };
    // SAFETY: the SEH filter owns `exception_pointers` for the duration of this call.
    MinidumpWriter::dump_crash_context(crash_context, None, &mut file).is_ok()
}

#[cfg(target_os = "linux")]
fn write_minidump(ctx: &crash_handler::CrashContext, path: &std::path::Path) -> bool {
    use minidump_writer::minidump_writer::MinidumpWriter;
    let Ok(mut file) = std::fs::File::create(path) else {
        return false;
    };
    MinidumpWriter::new(ctx.pid, ctx.tid)
        .dump(&mut file)
        .is_ok()
}

#[cfg(target_os = "macos")]
fn describe_ctx(ctx: &crash_handler::CrashContext) -> String {
    match ctx.exception {
        Some(e) => format!(
            "kind=0x{:x} code=0x{:x} subcode={:?}",
            e.kind, e.code, e.subcode
        ),
        None => "<no exception info>".to_string(),
    }
}

#[cfg(target_os = "windows")]
fn describe_ctx(ctx: &crash_handler::CrashContext) -> String {
    let address = windows_context::exception_address(ctx);
    let module = address.and_then(windows_context::module_at);
    let address = address.map_or_else(|| "unknown".into(), |a| format!("0x{a:x}"));
    let module = module.map_or_else(
        || "unknown module_offset=unknown".into(),
        |(name, offset)| format!("{name} module_offset=0x{offset:x}"),
    );
    format!(
        "exception_code=0x{:x} exception_address={} thread_id={} module={}",
        ctx.exception_code, address, ctx.thread_id, module
    )
}

#[cfg(target_os = "linux")]
fn describe_ctx(ctx: &crash_handler::CrashContext) -> String {
    format!(
        "siginfo.si_signo={} si_code={}",
        ctx.siginfo.ssi_signo, ctx.siginfo.ssi_code
    )
}

#[cfg(target_os = "windows")]
mod windows_context;

#[cfg(all(test, target_os = "windows"))]
mod tests;
