use std::{fs::File, path::Path};

pub(super) fn inspect(path: &Path, extension: &str) -> Option<((u32, u32), bool)> {
    let mut file = File::open(path).ok()?;
    codeterm_local_preview::html_preview::inspect_image_header(&mut file, extension)
}
