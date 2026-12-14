use codeterm_plugin::{
    agent_runtime::{validate_rate_limits, RuntimeFailure, RuntimeRateLimit},
    api_contracts::Reading,
};

/// Limits on single models never crowd out the account's own two windows.
const MAX_SCOPED: usize = 6;

fn scoped(window: &RuntimeRateLimit) -> bool {
    window.window.starts_with(super::MODEL_WINDOW)
}

fn held_scoped(windows: &[RuntimeRateLimit]) -> usize {
    windows.iter().filter(|window| scoped(window)).count()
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
            let full = held_scoped(&merged.value) >= MAX_SCOPED;
            match merged
                .value
                .iter_mut()
                .find(|held| held.window == window.window)
            {
                Some(held) => {
                    window.resets_at = window.resets_at.or(held.resets_at);
                    window.window_minutes = window.window_minutes.or(held.window_minutes);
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
