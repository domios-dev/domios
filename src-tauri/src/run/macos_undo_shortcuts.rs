use block2::RcBlock;
use objc2::{ffi, MainThreadMarker};
use objc2_app_kit::{NSApplication, NSEvent, NSEventMask, NSEventModifierFlags};
use objc2_foundation::ns_string;
use objc2_web_kit::WKWebView;
use std::ptr::{self, NonNull};

static FORWARDED_KEY: u8 = 0;

pub(super) fn install() {
    let handler = RcBlock::new(handle_key_down);
    // SAFETY: The handler returns the incoming event pointer or null.
    let monitor = unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &handler)
    };
    if monitor.is_none() {
        log::debug!("[desktop] failed to install macOS undo shortcut monitor");
    }
}

fn handle_key_down(event: NonNull<NSEvent>) -> *mut NSEvent {
    let Some(main_thread) = MainThreadMarker::new() else {
        return event.as_ptr();
    };
    // SAFETY: AppKit supplies a live event for this callback.
    let key_down = unsafe { event.as_ref() };
    let modifiers = key_down.modifierFlags();
    if !modifiers.contains(NSEventModifierFlags::Command) {
        return event.as_ptr();
    }

    let event_object = event.as_ptr().cast();
    let association = ptr::addr_of!(FORWARDED_KEY).cast();
    // SAFETY: The event is live and the association key has a unique static address.
    if !unsafe { ffi::objc_getAssociatedObject(event_object, association) }.is_null() {
        return ptr::null_mut();
    }

    let character = key_down.charactersByApplyingModifiers(NSEventModifierFlags::Command);
    if !character.is_some_and(|character| is_undo_shortcut(&character.to_string(), modifiers)) {
        return event.as_ptr();
    }

    let webview = NSApplication::sharedApplication(main_thread)
        .keyWindow()
        .and_then(|window| window.firstResponder())
        .and_then(|responder| responder.downcast::<WKWebView>().ok());

    let Some(webview) = non_editable_webview(webview, |view| view.inputContext().is_some()) else {
        return event.as_ptr();
    };

    // WebKit can resend an unhandled keydown to AppKit, where the menu could consume it.
    let marker = ptr::from_ref(ns_string!("forwarded undo keydown"))
        .cast_mut()
        .cast();
    // SAFETY: The live event retains the marker until it is released.
    unsafe {
        ffi::objc_setAssociatedObject(
            event_object,
            association,
            marker,
            ffi::OBJC_ASSOCIATION_RETAIN_NONATOMIC,
        );
    }
    webview.keyDown(key_down);
    ptr::null_mut()
}

fn is_undo_shortcut(character: &str, modifiers: NSEventModifierFlags) -> bool {
    use NSEventModifierFlags as Flags;

    let chord = modifiers
        & (Flags::Command | Flags::Shift | Flags::Control | Flags::Option | Flags::Function);
    character.eq_ignore_ascii_case("z")
        && (chord == Flags::Command || chord == (Flags::Command | Flags::Shift))
}

fn non_editable_webview<T>(
    webview: Option<T>,
    has_text_input_context: impl FnOnce(&T) -> bool,
) -> Option<T> {
    webview.filter(|view| !has_text_input_context(view))
}

#[cfg(test)]
mod tests;
