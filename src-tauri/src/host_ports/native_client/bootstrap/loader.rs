//! A helper Windows cannot load dies before its first instruction, so its cause exists only
//! as an exit status and the executable's own import table.

use std::path::Path;

const STATUS_ACCESS_VIOLATION: u32 = 0xC000_0005;
const STATUS_INVALID_IMAGE_FORMAT: u32 = 0xC000_007B;
const STATUS_DLL_NOT_FOUND: u32 = 0xC000_0135;
const STATUS_ENTRYPOINT_NOT_FOUND: u32 = 0xC000_0139;
const STATUS_DLL_INIT_FAILED: u32 = 0xC000_0142;

/// Without this, a missing DLL raises a modal system dialog and the child never exits.
pub(super) fn fail_loads_without_dialogs() {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Diagnostics::Debug::{
            GetErrorMode, SetErrorMode, SEM_FAILCRITICALERRORS,
        };
        SetErrorMode(GetErrorMode() | SEM_FAILCRITICALERRORS);
    }
}

pub(super) fn describe_exit(code: i32, missing: &[String]) -> Option<String> {
    let status = code as u32;
    let cause = match status {
        STATUS_DLL_NOT_FOUND => "a required DLL is missing (STATUS_DLL_NOT_FOUND)",
        STATUS_ENTRYPOINT_NOT_FOUND => "a DLL is too old (STATUS_ENTRYPOINT_NOT_FOUND)",
        STATUS_INVALID_IMAGE_FORMAT => {
            "a DLL does not match this system (STATUS_INVALID_IMAGE_FORMAT)"
        }
        STATUS_DLL_INIT_FAILED => "a DLL failed to initialize (STATUS_DLL_INIT_FAILED)",
        STATUS_ACCESS_VIOLATION => "it crashed (STATUS_ACCESS_VIOLATION)",
        _ => return None,
    };
    let mut text = format!("exit 0x{status:08X}: {cause}");
    if status == STATUS_DLL_NOT_FOUND && !missing.is_empty() {
        text.push_str(": ");
        text.push_str(&missing.join(", "));
    }
    Some(text)
}

pub(super) fn explain_exit(executable: &Path, code: i32) -> Option<String> {
    let missing = if code as u32 == STATUS_DLL_NOT_FOUND {
        missing_imports(executable)
    } else {
        Vec::new()
    };
    describe_exit(code, &missing)
}

fn missing_imports(executable: &Path) -> Vec<String> {
    let Some(imports) = std::fs::read(executable)
        .ok()
        .and_then(|bytes| pe_imports(&bytes))
    else {
        return Vec::new();
    };
    let system = std::env::var_os("SystemRoot").map(|root| Path::new(&root).join("System32"));
    imports
        .into_iter()
        .filter(|name| {
            let lower = name.to_ascii_lowercase();
            !lower.starts_with("api-ms-")
                && !lower.starts_with("ext-ms-")
                && !executable.with_file_name(name).exists()
                && system.as_ref().is_some_and(|dir| !dir.join(name).exists())
        })
        .collect()
}

fn pe_imports(bytes: &[u8]) -> Option<Vec<String>> {
    let u16_at = |at: usize| {
        Some(u16::from_le_bytes(bytes.get(at..at.checked_add(2)?)?.try_into().ok()?) as usize)
    };
    let u32_at = |at: usize| {
        Some(u32::from_le_bytes(bytes.get(at..at.checked_add(4)?)?.try_into().ok()?) as usize)
    };
    if bytes.get(..2)? != b"MZ" {
        return None;
    }
    let pe = u32_at(0x3c)?;
    if bytes.get(pe..pe.checked_add(4)?)? != b"PE\0\0" {
        return None;
    }
    let sections = u16_at(pe + 6)?;
    let optional = pe + 24;
    let table = optional + u16_at(pe + 20)?;
    let directories = optional + if u16_at(optional)? == 0x20b { 112 } else { 96 };
    let offset = |rva: usize| {
        (0..sections).find_map(|index| {
            let row = table + index * 40;
            let address = u32_at(row + 12)?;
            let size = u32_at(row + 8)?.max(u32_at(row + 16)?);
            if rva < address || rva - address >= size {
                return None;
            }
            Some(rva - address + u32_at(row + 20)?)
        })
    };
    let mut names = Vec::new();
    let imports = u32_at(directories + 8)?;
    if imports == 0 {
        return Some(names);
    }
    let mut row = offset(imports)?;
    loop {
        let name = u32_at(row + 12)?;
        if name == 0 || names.len() >= 512 {
            return Some(names);
        }
        let start = offset(name)?;
        let length = bytes.get(start..)?.iter().position(|byte| *byte == 0)?;
        names.push(String::from_utf8_lossy(&bytes[start..start + length]).into_owned());
        row += 20;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_missing_dll_exit_names_the_status_and_the_dll() {
        let text = describe_exit(0xC000_0135_u32 as i32, &["opaque.dll".into()]).unwrap();
        assert!(text.contains("0xC0000135") && text.ends_with(": opaque.dll"));
        assert_eq!(describe_exit(1, &[]), None);
    }

    #[cfg(windows)]
    #[test]
    fn the_import_table_of_a_real_image_is_read() {
        let bytes = std::fs::read(std::env::current_exe().unwrap()).unwrap();
        assert!(pe_imports(&bytes)
            .unwrap()
            .iter()
            .any(|name| name.eq_ignore_ascii_case("kernel32.dll")));
    }
}
