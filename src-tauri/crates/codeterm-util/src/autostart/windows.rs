use super::xml_escape;
#[cfg(any(target_os = "windows", test))]
use super::{run, utf16le_with_bom, Step, WINDOWS_TASK};
#[cfg(any(target_os = "windows", test))]
use std::path::Path;

pub const WINDOWS_CONHOST: &str = r"%SystemRoot%\System32\conhost.exe";

pub(super) fn windows_arguments(supervisor_path: &str, app_binary: &str) -> String {
    format!(
        "--headless powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -Command \"$ErrorActionPreference='Stop'; & '{}' system supervise --binary '{}'; exit $LASTEXITCODE\"",
        supervisor_path.replace('\'', "''"),
        app_binary.replace('\'', "''")
    )
}

pub fn build_windows_task_command(supervisor_path: &str, app_binary: &str) -> String {
    format!(
        "{WINDOWS_CONHOST} {}",
        windows_arguments(supervisor_path, app_binary)
    )
}

// conhost --headless suppresses Windows Terminal but exits 0; RestartOnFailure covers launch failures.
pub fn windows_task_xml(user: &str, supervisor: &str, app: &str) -> String {
    let command = xml_escape(WINDOWS_CONHOST);
    let arguments = xml_escape(&windows_arguments(supervisor, app));
    let user = xml_escape(user);
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\n<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">\n<Triggers><LogonTrigger><Enabled>true</Enabled><UserId>{user}</UserId></LogonTrigger></Triggers>\n<Principals><Principal id=\"Author\"><UserId>{user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>\n<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><ExecutionTimeLimit>PT0S</ExecutionTimeLimit><Enabled>true</Enabled><RestartOnFailure><Interval>PT1M</Interval><Count>3</Count></RestartOnFailure></Settings>\n<Actions Context=\"Author\"><Exec><Command>{command}</Command><Arguments>{arguments}</Arguments></Exec></Actions>\n</Task>\n"
    )
}

pub fn windows_task_text(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[b'<', 0]) {
        let bytes = bytes.strip_prefix(&[0xff, 0xfe]).unwrap_or(bytes);
        let words: Vec<_> = bytes
            .as_chunks::<2>()
            .0
            .iter()
            .map(|word| u16::from_le_bytes(*word))
            .collect();
        String::from_utf16_lossy(&words)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    }
}

fn xml_element<'a>(raw: &'a str, tag: &str) -> Option<&'a str> {
    let open = format!("<{tag}>");
    let close = format!("</{tag}>");
    let start = raw.find(&open)? + open.len();
    let end = raw[start..].find(&close)?;
    Some(&raw[start..start + end])
}

fn xml_text(raw: &str, tag: &str) -> Option<String> {
    let value = xml_element(raw, tag)?;
    Some(
        value
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&amp;", "&"),
    )
}

fn windows_executable_name(command: &str) -> &str {
    let trimmed = command.trim().trim_matches('"');
    trimmed.rsplit(['\\', '/']).next().unwrap_or(trimmed)
}

fn is_powershell_command(command: &str) -> bool {
    windows_executable_name(command).eq_ignore_ascii_case("powershell.exe")
}

fn is_conhost_command(command: &str) -> bool {
    windows_executable_name(command).eq_ignore_ascii_case("conhost.exe")
}

fn strip_conhost_headless_powershell(arguments: &str) -> Option<&str> {
    let rest = arguments.trim_start().strip_prefix("--headless")?;
    let rest = rest
        .strip_prefix(|ch: char| ch.is_ascii_whitespace())?
        .trim_start();
    let (exe, after_exe) = if let Some(quoted) = rest.strip_prefix('"') {
        let end = quoted.find('"')?;
        (&quoted[..end], &quoted[end + 1..])
    } else {
        let end = rest.find(|ch: char| ch.is_ascii_whitespace())?;
        (&rest[..end], &rest[end..])
    };
    if !is_powershell_command(exe) {
        return None;
    }
    Some(
        after_exe
            .strip_prefix(|ch: char| ch.is_ascii_whitespace())?
            .trim_start(),
    )
}

fn parse_ps_single_quoted(input: &str) -> Option<(String, &str)> {
    let mut rest = input.strip_prefix('\'')?;
    let mut value = String::new();
    while let Some(idx) = rest.find('\'') {
        value.push_str(&rest[..idx]);
        rest = &rest[idx + 1..];
        if let Some(after_escaped) = rest.strip_prefix('\'') {
            value.push('\'');
            rest = after_escaped;
        } else {
            return Some((value, rest));
        }
    }
    None
}

fn parse_owned_powershell_supervise_targets(
    command: &str,
    arguments: &str,
) -> Option<(String, String)> {
    let ps_args = if is_powershell_command(command) {
        arguments.trim_start()
    } else if is_conhost_command(command) {
        strip_conhost_headless_powershell(arguments)?
    } else {
        return None;
    };
    let idx = ps_args.find("& '")?;
    let (supervisor, rest) = parse_ps_single_quoted(&ps_args[idx + 2..])?;
    let rest = rest.strip_prefix(" system supervise --binary ")?;
    let (app, rest) = parse_ps_single_quoted(rest)?;
    if supervisor.is_empty() || app.is_empty() {
        return None;
    }
    if !rest.starts_with(';') && !rest.starts_with('"') && !rest.is_empty() {
        return None;
    }
    Some((supervisor, app))
}

pub fn parse_windows_task_targets(task_xml: &str) -> Option<(String, String)> {
    let action = xml_element(task_xml, "Exec")?;
    let command = xml_text(action, "Command")?;
    let arguments = xml_text(action, "Arguments")?;
    parse_owned_powershell_supervise_targets(&command, &arguments)
}

fn normalize_windows_path(path: &str) -> String {
    codeterm_paths::strip_verbatim_prefix(path.trim())
        .replace('/', "\\")
        .to_ascii_lowercase()
}

fn command_matches_headless_conhost(command: &str, system_root: Option<&str>) -> bool {
    let trimmed = command.trim().trim_matches('"');
    if trimmed.eq_ignore_ascii_case(WINDOWS_CONHOST) {
        return true;
    }
    if let Some(root) = system_root.filter(|root| !root.trim().is_empty()) {
        let expanded = format!(
            r"{}\System32\conhost.exe",
            root.trim().trim_end_matches(['\\', '/'])
        );
        if normalize_windows_path(trimmed) == normalize_windows_path(&expanded) {
            return true;
        }
    }
    false
}

pub fn refreshed_windows_task_xml(
    existing_xml: &str,
    user: &str,
    app: &str,
    system_root: Option<&str>,
) -> Option<String> {
    let action = xml_element(existing_xml, "Exec")?;
    let command = xml_text(action, "Command")?;
    let arguments = xml_text(action, "Arguments")?;
    let (existing_supervisor, existing_app) =
        parse_owned_powershell_supervise_targets(&command, &arguments)?;
    if normalize_windows_path(&existing_app) != normalize_windows_path(app) {
        return None;
    }
    let desired_arguments = windows_arguments(&existing_supervisor, &existing_app);
    if command_matches_headless_conhost(&command, system_root)
        && arguments.trim() == desired_arguments
    {
        return None;
    }
    Some(windows_task_xml(user, &existing_supervisor, &existing_app))
}

#[cfg(any(target_os = "windows", test))]
pub(super) fn refresh_steps(task_file: &Path, updated_xml: &str) -> Vec<Step> {
    vec![
        Step::Write(task_file.into(), utf16le_with_bom(updated_xml)),
        run(
            "schtasks",
            &[
                "/Create",
                "/TN",
                WINDOWS_TASK,
                "/XML",
                &task_file.to_string_lossy(),
                "/F",
            ],
            true,
        ),
        Step::Remove(task_file.into()),
    ]
}

#[cfg(target_os = "windows")]
pub fn refresh_windows_task(data: &Path, app: &Path) -> Result<(), String> {
    use super::{current_windows_user, execute, is_disabled, WINDOWS_OPERATIONS};

    let _operation = WINDOWS_OPERATIONS.lock();
    if is_disabled(data) {
        return Ok(());
    }
    let mut query = std::process::Command::new("schtasks");
    query.args(["/Query", "/TN", WINDOWS_TASK, "/XML"]);
    crate::process_util::no_window_std(&mut query);
    let output = query
        .output()
        .map_err(|error| format!("schtasks: {error}"))?;
    if !output.status.success() || output.stdout.is_empty() {
        return Ok(());
    }
    let existing = windows_task_text(&output.stdout);
    let user = current_windows_user()?;
    let system_root = std::env::var("SystemRoot").ok();
    let Some(updated) = refreshed_windows_task_xml(
        &existing,
        &user,
        &app.to_string_lossy(),
        system_root.as_deref(),
    ) else {
        return Ok(());
    };
    let task_file = std::env::temp_dir().join(format!(
        "{WINDOWS_TASK}-refresh-{}.xml",
        uuid::Uuid::new_v4()
    ));
    execute(refresh_steps(&task_file, &updated))
}
