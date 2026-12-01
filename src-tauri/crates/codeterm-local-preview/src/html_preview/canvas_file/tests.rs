use super::*;
use crate::html_preview::{preview_test_root, read_local_preview_file_guarded};

const BOARD: &str = r#"{"format":"domios.canvas/2","items":[{"id":"a","kind":"image","src":"/work/a.png"},{"id":"n","kind":"note","markdown":"agent"}]}"#;

fn board(dir: &Path, name: &str, text: &str) -> String {
    let path = preview_test_root(dir).join(name);
    std::fs::write(&path, text).unwrap();
    path.to_string_lossy().into_owned()
}

fn open(_: &Path, _: Option<&Path>) -> Result<(), String> {
    Ok(())
}

#[test]
fn canvas_files_read_as_bounded_json_only_with_the_canvas_extension() {
    let temp = tempfile::tempdir().unwrap();
    let path = board(temp.path(), "board.canvas.json", BOARD);
    let file = read_local_preview_file_guarded(&path, "canvas", open).unwrap();
    assert_eq!(
        (file.data.as_str(), file.media_type.as_str()),
        (BOARD, "application/json")
    );
    let plain = board(temp.path(), "board.json", BOARD);
    assert_eq!(
        read_local_preview_file_guarded(&plain, "canvas", open).unwrap_err(),
        "Canvas preview source must use .canvas.json"
    );
    let large = board(
        temp.path(),
        "large.canvas.json",
        &" ".repeat(CANVAS_FILE_LIMIT as usize + 1),
    );
    assert!(read_local_preview_file_guarded(&large, "canvas", open)
        .unwrap_err()
        .starts_with("Local preview source exceeds"));
    assert!(!is_canvas_file(Path::new("/work/.canvas.json")));
    assert!(is_canvas_file(Path::new("/work/Board.Canvas.JSON")));
}
