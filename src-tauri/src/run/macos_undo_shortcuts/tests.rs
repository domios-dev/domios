use super::{is_undo_shortcut, non_editable_webview};
use objc2_app_kit::NSEventModifierFlags as Flags;

#[test]
fn non_editable_webkit_focus_receives_the_event_and_editable_focus_uses_the_menu() {
    let has_text_input_context = |editable: &bool| *editable;
    assert_eq!(
        non_editable_webview(Some(false), has_text_input_context),
        Some(false)
    );
    assert_eq!(
        non_editable_webview(Some(true), has_text_input_context),
        None
    );
    assert_eq!(non_editable_webview(None, has_text_input_context), None);
}

#[test]
fn only_command_z_and_shift_command_z_are_intercepted() {
    assert!(is_undo_shortcut("z", Flags::Command));
    assert!(is_undo_shortcut("z", Flags::Command | Flags::Shift));
    assert!(is_undo_shortcut("Z", Flags::Command | Flags::CapsLock));
    assert!(!is_undo_shortcut("z", Flags::Control));
    assert!(!is_undo_shortcut("z", Flags::Command | Flags::Option));
    assert!(!is_undo_shortcut("z", Flags::Command | Flags::Control));
    assert!(!is_undo_shortcut("z", Flags::Command | Flags::Function));
    assert!(!is_undo_shortcut("w", Flags::Command));
    assert!(!is_undo_shortcut("y", Flags::Command));
}
