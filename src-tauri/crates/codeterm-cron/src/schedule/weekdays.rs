use std::collections::BTreeSet;

fn day(value: &str) -> Option<u32> {
    match value.to_ascii_uppercase().as_str() {
        "SUN" | "SUNDAY" => Some(0),
        "MON" | "MONDAY" => Some(1),
        "TUE" | "TUESDAY" => Some(2),
        "WED" | "WEDNESDAY" => Some(3),
        "THU" | "THURSDAY" => Some(4),
        "FRI" | "FRIDAY" => Some(5),
        "SAT" | "SATURDAY" => Some(6),
        numeric if !numeric.is_empty() && numeric.bytes().all(|byte| byte.is_ascii_digit()) => {
            numeric.parse::<u32>().ok().filter(|value| *value <= 7)
        }
        _ => None,
    }
}

pub(super) fn for_crate(field: &str) -> Result<String, String> {
    if matches!(field, "*" | "?") {
        return Ok(field.to_owned());
    }
    let invalid = || {
        format!("schedule: invalid weekday field '{field}': expected days 0-7 or weekday names with lists, ascending ranges and positive steps")
    };
    let mut days = BTreeSet::new();
    for member in field.split(',') {
        let mut segments = member.split('/');
        let base = segments.next().ok_or_else(invalid)?;
        let step = segments.next();
        if segments.next().is_some() {
            return Err(invalid());
        }
        let stride = match step {
            Some(value) if !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit()) => {
                value
                    .parse::<u32>()
                    .ok()
                    .filter(|value| *value > 0)
                    .ok_or_else(invalid)?
            }
            Some(_) => return Err(invalid()),
            None => 1,
        };
        let (start, end) = if base == "*" {
            (0, 6)
        } else if let Some((start, end)) = base.split_once('-') {
            (
                day(start).ok_or_else(invalid)?,
                day(end).ok_or_else(invalid)?,
            )
        } else {
            let start = day(base).ok_or_else(invalid)?;
            (start, if step.is_some() { start.max(6) } else { start })
        };
        if start > end {
            return Err(invalid());
        }
        for value in start..=end {
            if (value - start) % stride == 0 {
                days.insert(value % 7 + 1);
            }
        }
    }
    Ok(days
        .into_iter()
        .map(|value| value.to_string())
        .collect::<Vec<_>>()
        .join(","))
}
