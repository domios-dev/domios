use std::path::Path;

/// Canvas files share the 200,000-byte bound used by their chat representation.
pub const CANVAS_FILE_LIMIT: u64 = 200_000;

pub fn is_canvas_file(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.len() > 12 && name.to_ascii_lowercase().ends_with(".canvas.json"))
}

#[cfg(test)]
mod tests;
