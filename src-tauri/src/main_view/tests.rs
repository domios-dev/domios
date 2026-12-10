use std::path::{Path, PathBuf};

use tauri::{WebviewUrl, WebviewWindowBuilder};

use super::*;

fn mock_app() -> codeterm_client_shell::app_runtime::App {
    tauri::test::mock_builder()
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .expect("mock app")
}

fn main_window(app: &AppHandle) -> WebviewWindow {
    WebviewWindowBuilder::new(app, MAIN_VIEW_LABEL, WebviewUrl::default())
        .build()
        .expect("main window")
}

#[test]
fn main_view_comes_from_the_kept_handle_and_goes_with_its_window() {
    let app = mock_app();
    let handle = app.handle().clone();
    assert!(main_view(&handle).is_none());
    remember(&main_window(&handle));
    assert_eq!(
        main_view(&handle).map(|window| window.label().to_owned()),
        Some(MAIN_VIEW_LABEL.to_owned())
    );
    forget(&handle);
    assert!(main_view(&handle).is_none());
}

#[cfg(not(windows))]
#[test]
fn a_main_window_holding_an_app_surface_still_resolves() {
    let app = mock_app();
    let handle = app.handle().clone();
    let window = main_window(&handle);
    remember(&window);
    let host: &tauri::Webview<_> = window.as_ref();
    host.window()
        .add_child(
            tauri::webview::WebviewBuilder::new("appsurf-1", WebviewUrl::default()),
            tauri::LogicalPosition::new(0.0, 0.0),
            tauri::LogicalSize::new(1.0, 1.0),
        )
        .expect("app surface child");
    assert!(
        handle.get_webview_window(MAIN_VIEW_LABEL).is_none(),
        "Tauri no longer treats a window with child webviews as a webview window"
    );
    assert!(main_view(&handle).is_some());
}

fn rust_sources(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();
        if path.is_dir() {
            if name != "target" && name != "tests" {
                rust_sources(&path, out);
            }
        } else if name.ends_with(".rs") && name != "tests.rs" && !name.ends_with("_tests.rs") {
            out.push(path);
        }
    }
}

/// Command signatures (attribute to body) that take a `WebviewWindow`.
fn webview_window_commands(source: &str) -> Vec<String> {
    let mut found = Vec::new();
    for (start, _) in source.match_indices("#[tauri::command") {
        let rest = &source[start..];
        let Some(body) = rest.find('{') else {
            continue;
        };
        let signature = &rest[..body];
        if signature.contains("WebviewWindow") {
            found.push(
                signature
                    .lines()
                    .find(|line| line.contains("fn "))
                    .unwrap_or("")
                    .trim()
                    .to_owned(),
            );
        }
    }
    found
}

#[test]
fn the_host_is_never_looked_up_as_a_webview_window() {
    let root = crate::test_support::fixture_manifest_dir();
    let mut sources = Vec::new();
    rust_sources(&root.join("src"), &mut sources);
    rust_sources(&root.join("crates"), &mut sources);
    let seam = root.join("src").join("main_view.rs");
    let lookups = [
        "get_webview_window(\"main\")",
        "get_webview_window(MAIN_VIEW_LABEL)",
        "get_webview_window(crate::main_view::MAIN_VIEW_LABEL)",
    ];
    let mut violations = Vec::new();
    for path in sources.iter().filter(|path| **path != seam) {
        let Ok(source) = std::fs::read_to_string(path) else {
            continue;
        };
        let shown = path
            .strip_prefix(root)
            .unwrap_or(path)
            .display()
            .to_string();
        for lookup in lookups {
            if source.contains(lookup) {
                violations.push(format!(
                    "{shown}: {lookup} (use crate::main_view::main_view)"
                ));
            }
        }
        for command in webview_window_commands(&source) {
            violations.push(format!(
                "{shown}: command `{command}` takes a WebviewWindow (take the calling Webview)"
            ));
        }
    }
    assert!(violations.is_empty(), "{}", violations.join("\n"));
}
