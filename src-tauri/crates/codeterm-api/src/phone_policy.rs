use axum::http::Method;

/// Central default-deny allow-list for authenticated paired-phone tokens (`dph_...`).
/// Matches the exact source-verified endpoint set of `domios-mobile-core` (commit `b9c0054`).
/// Every route outside this list is refused by default with `403 Forbidden`.
pub(crate) fn is_phone_route_allowed(method: &Method, path: &str) -> bool {
    if *method == Method::GET {
        return matches!(
            path,
            "/api/health"
                | "/api/mux/state"
                | "/api/agents/providers"
                | "/api/events/stream"
                | "/api/notifications"
        ) || is_tab_path(path, &["chat-send"])
            || is_tab_media_lease_read(path);
    }
    if *method == Method::POST {
        if matches!(path, "/api/attachments/upload" | "/api/dictation/start") {
            return true;
        }
        return is_tab_path(path, &["chat-raw", "start"])
            || is_tab_path(path, &["chat-raw", "stop"])
            || is_tab_path(path, &["chat-raw", "backfill"])
            || is_tab_path(path, &["chat-raw", "history"])
            || is_tab_path(path, &["chat-raw", "resume"])
            || is_tab_path(path, &["chat-send"])
            || is_tab_path(path, &["chat-send", "admissions"])
            || is_tab_path(path, &["stop"])
            || is_tab_path(path, &["prompt", "respond"])
            || is_tab_path(path, &["agent", "switch-provider"])
            || is_tab_path(path, &["agent", "restart"])
            || is_tab_path(path, &["media", "lease"])
            || is_tab_runtime_question_answer(path)
            || is_notification_answer(path)
            || is_dictation_session_path(path);
    }
    false
}

fn valid_segment(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value != "."
        && value != ".."
        && !value.contains(['/', '\\', '%'])
        && !value.chars().any(char::is_control)
}

fn valid_u32_segment(value: &str) -> bool {
    !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit()) && value.parse::<u32>().is_ok()
}

fn is_tab_path(path: &str, suffix: &[&str]) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() != 4 + suffix.len() {
        return false;
    }
    parts[0].is_empty()
        && parts[1] == "api"
        && parts[2] == "tabs"
        && valid_segment(parts[3])
        && parts[4..] == *suffix
}

fn is_tab_runtime_question_answer(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    parts.len() == 9
        && parts[0].is_empty()
        && parts[1] == "api"
        && parts[2] == "tabs"
        && valid_segment(parts[3])
        && parts[4] == "agent"
        && parts[5] == "runtime"
        && parts[6] == "questions"
        && valid_segment(parts[7])
        && parts[8] == "answer"
}

fn is_notification_answer(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    parts.len() == 5
        && parts[0].is_empty()
        && parts[1] == "api"
        && parts[2] == "notifications"
        && valid_segment(parts[3])
        && parts[4] == "answer"
}

fn is_dictation_session_path(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() == 5 {
        return parts[0].is_empty()
            && parts[1] == "api"
            && parts[2] == "dictation"
            && valid_segment(parts[3])
            && parts[4] == "cancel";
    }
    if parts.len() == 6 {
        return parts[0].is_empty()
            && parts[1] == "api"
            && parts[2] == "dictation"
            && valid_segment(parts[3])
            && matches!(parts[4], "frame" | "finish")
            && valid_u32_segment(parts[5]);
    }
    false
}

fn is_tab_media_lease_read(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    parts.len() == 6
        && parts[0].is_empty()
        && parts[1] == "api"
        && parts[2] == "tabs"
        && valid_segment(parts[3])
        && parts[4] == "media"
        && crate::tab_media_routes::valid_lease_token(parts[5])
}

#[cfg(test)]
mod tests;
