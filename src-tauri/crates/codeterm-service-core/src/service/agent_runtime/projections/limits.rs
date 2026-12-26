use codeterm_plugin::{
    agent_runtime::{validate_rate_limits, RuntimeFailure, RuntimeRateLimit},
    api_contracts::Reading,
};

/// Limits on single models never crowd out the account's own two windows.
const MAX_SCOPED: usize = 6;
/// Matches the plugin web parser (< 86,400 s = session, >= 86,400 s = weekly).
pub(super) const DAY_MINUTES: u64 = 24 * 60;

fn scoped(window: &RuntimeRateLimit) -> bool {
    window.window.starts_with(super::MODEL_WINDOW)
}

fn held_scoped(windows: &[RuntimeRateLimit]) -> usize {
    windows.iter().filter(|window| scoped(window)).count()
}

pub(super) fn select_session_and_weekly<'a>(
    windows: &[&'a RuntimeRateLimit],
) -> (Option<&'a RuntimeRateLimit>, Option<&'a RuntimeRateLimit>) {
    if windows.is_empty() {
        return (None, None);
    }
    let mut session = windows
        .iter()
        .copied()
        .filter(|window| {
            window
                .window_minutes
                .is_some_and(|minutes| minutes > 0 && minutes < DAY_MINUTES)
        })
        .max_by(|a, b| a.used_percent.total_cmp(&b.used_percent));
    let mut weekly = windows
        .iter()
        .copied()
        .filter(|window| {
            window
                .window_minutes
                .is_some_and(|minutes| minutes >= DAY_MINUTES)
        })
        .max_by(|a, b| {
            a.window_minutes
                .cmp(&b.window_minutes)
                .then_with(|| a.used_percent.total_cmp(&b.used_percent))
        });
    let unlengthed: Vec<&'a RuntimeRateLimit> = windows
        .iter()
        .copied()
        .filter(|window| window.window_minutes.is_none_or(|minutes| minutes == 0))
        .collect();
    if unlengthed.is_empty() {
        return (session, weekly);
    }
    let has_named = windows
        .iter()
        .any(|window| matches!(window.window.as_str(), "primary" | "secondary"));
    if has_named {
        if session.is_none() {
            session = unlengthed
                .iter()
                .copied()
                .find(|window| window.window == "primary");
        }
        if weekly.is_none() {
            weekly = unlengthed
                .iter()
                .copied()
                .find(|window| window.window == "secondary");
        }
        return (session, weekly);
    }
    if session.is_none() && weekly.is_none() {
        let highest = unlengthed
            .iter()
            .copied()
            .max_by(|a, b| a.used_percent.total_cmp(&b.used_percent));
        let longest = unlengthed.last().copied();
        let shortest = unlengthed.first().copied();
        let picked_session = if highest == longest {
            shortest
        } else {
            highest
        };
        let picked_weekly = longest.filter(|window| Some(*window) != picked_session);
        return (picked_session, picked_weekly);
    }
    for window in unlengthed {
        if session.is_none() {
            session = Some(window);
        } else if weekly.is_none() {
            weekly = Some(window);
        }
    }
    (session, weekly)
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum WindowClass {
    Session,
    Weekly,
}

fn window_class(window: &RuntimeRateLimit) -> Option<WindowClass> {
    if scoped(window) {
        return None;
    }
    window
        .window_minutes
        .filter(|&minutes| minutes > 0)
        .map(|minutes| {
            if minutes < DAY_MINUTES {
                WindowClass::Session
            } else {
                WindowClass::Weekly
            }
        })
}

pub(super) fn merge(
    previous: Option<Reading<Vec<RuntimeRateLimit>>>,
    incoming: Vec<RuntimeRateLimit>,
    at: u64,
) -> Result<Reading<Vec<RuntimeRateLimit>>, RuntimeFailure> {
    let reported = incoming
        .iter()
        .map(|window| window.window.clone())
        .collect::<std::collections::HashSet<_>>();
    let mut merged = previous.unwrap_or(Reading {
        captured_at: at,
        value: vec![],
    });
    // An update that measured nothing must not make the held percentages look freshly read.
    if at >= merged.captured_at && !incoming.is_empty() {
        for mut window in incoming {
            if let Some(class) = window_class(&window) {
                merged.value.retain(|held| {
                    reported.contains(&held.window) || window_class(held) != Some(class)
                });
            }
            let full = held_scoped(&merged.value) >= MAX_SCOPED;
            match merged
                .value
                .iter_mut()
                .find(|held| held.window == window.window)
            {
                Some(held) => {
                    let same_length = window.window_minutes.is_none()
                        || held.window_minutes.is_none()
                        || window.window_minutes == held.window_minutes;
                    if same_length {
                        window.resets_at = window.resets_at.or(held.resets_at);
                        window.window_minutes = window.window_minutes.or(held.window_minutes);
                    }
                    *held = window;
                }
                None if full && scoped(&window) => {}
                None => merged.value.push(window),
            }
        }
        merged.captured_at = at;
    }
    expire(&mut merged, at);
    if validate_rate_limits(&merged.value).is_err() {
        merged
            .value
            .retain(|window| window.resets_at.is_some() || reported.contains(&window.window));
    }
    validate_rate_limits(&merged.value)?;
    Ok(merged)
}

/// Names a model's limit by how long its window really is.
pub(super) fn scoped_label(name: &str, minutes: Option<u64>) -> String {
    const HOUR: u64 = 60;
    const DAY: u64 = 24 * HOUR;
    let (model, slot) = name.split_once('#').unwrap_or((name, ""));
    let length = match minutes {
        None if slot.is_empty() => "Weekly".to_string(),
        None => return model.to_string(),
        Some(minutes) if minutes == 7 * DAY => "Weekly".to_string(),
        Some(minutes) if minutes % DAY == 0 => format!("{}-day", minutes / DAY),
        Some(minutes) if minutes % HOUR == 0 => format!("{}-hour", minutes / HOUR),
        Some(minutes) => format!("{minutes}-minute"),
    };
    format!("{length} · {model}")
}

/// A window whose reset has passed says nothing about the cycle that follows it.
pub(super) fn expire(reading: &mut Reading<Vec<RuntimeRateLimit>>, now: u64) {
    reading
        .value
        .retain(|window| window.resets_at.is_none_or(|reset| reset > now));
}

#[cfg(test)]
mod tests;
