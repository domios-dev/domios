use super::super::TranscriptRange;
use super::training_log::{Decision, OpenTab, RoutingInput, UnreadRow};

pub(super) const OVERRIDE_IGNORED_RATIONALE: &str =
    "Model wanted to ignore; sent anyway because you pressed Send";
const OVERRIDE_WAIT_RATIONALE: &str = "Model wanted to wait; sent anyway because you pressed Send";
const OVERRIDE_ACTION_RATIONALE: &str =
    "Model returned an invalid action; sent anyway because you pressed Send";
const OVERRIDE_RANGE_RATIONALE: &str =
    "Model returned a range outside unread speech; sent all unread speech because you pressed Send";
const OVERRIDE_RATIONALE_RANGE_MISMATCH: &str =
    "Model rationale range did not match unread speech; sent all unread speech because you pressed Send";
const OVERRIDE_EMPTY_MESSAGE_RATIONALE: &str =
    "Model returned an empty message; sent all unread speech because you pressed Send";

pub(super) struct ExplicitTriggerOutcome {
    pub decision: Decision,
    pub overridden: bool,
    pub original_decision: Option<Decision>,
}

pub(super) fn strip_unk_tokens(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if i + 5 <= bytes.len() && bytes[i..i + 5].eq_ignore_ascii_case(b"<unk>") {
            i += 5;
        } else if let Some(ch) = text[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub(super) fn join_unread_rows(rows: &[UnreadRow]) -> String {
    rows.iter()
        .map(|row| strip_unk_tokens(&row.text))
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

fn has_alnum(text: &str) -> bool {
    text.chars().any(char::is_alphanumeric)
}

fn parse_u64_prefix(s: &str) -> Option<(u64, &str)> {
    let end = s.bytes().take_while(u8::is_ascii_digit).count();
    if end == 0 {
        return None;
    }
    let value = s[..end].parse::<u64>().ok()?;
    Some((value, &s[end..]))
}

fn parse_range_end(rest: &str) -> Option<u64> {
    let trimmed = rest.trim_start();
    let after_sep = if let Some(after) = trimmed.strip_prefix("..=") {
        after.trim_start()
    } else if let Some(after) = trimmed.strip_prefix("..") {
        after.trim_start()
    } else if let Some(after) = trimmed.strip_prefix('-') {
        after.trim_start()
    } else if let Some(after) = trimmed.strip_prefix('\u{2013}') {
        after.trim_start()
    } else if let Some(after) = trimmed.strip_prefix('\u{2014}') {
        after.trim_start()
    } else if rest.starts_with(char::is_whitespace)
        && trimmed.len() >= 3
        && trimmed.as_bytes()[..2].eq_ignore_ascii_case(b"to")
        && trimmed[2..].starts_with(char::is_whitespace)
    {
        trimmed[2..].trim_start()
    } else {
        return None;
    };
    parse_u64_prefix(after_sep).map(|(to, _)| to)
}

/// Validates any explicit row-range claims in `rationale` (e.g. "Rows 1..7", "Rows 5-7",
/// "Rows 5 to 7", or a leading "Row 2:") against `selected`.
pub(super) fn rationale_ranges_consistent(rationale: &str, selected: TranscriptRange) -> bool {
    let trimmed = rationale.trim();
    let bytes = trimmed.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let word_start = i == 0
            || trimmed[..i]
                .chars()
                .next_back()
                .is_none_or(|ch| !ch.is_alphanumeric());
        if word_start && i + 3 <= bytes.len() && bytes[i..i + 3].eq_ignore_ascii_case(b"row") {
            let mut j = i + 3;
            if j < bytes.len() && bytes[j].eq_ignore_ascii_case(&b's') {
                j += 1;
            }
            if j < bytes.len() && trimmed[j..].starts_with(char::is_whitespace) {
                let after_ws = trimmed[j..].trim_start();
                if let Some((from, after_from)) = parse_u64_prefix(after_ws) {
                    if let Some(to) = parse_range_end(after_from) {
                        if from != selected.from_seq || to != selected.to_seq {
                            return false;
                        }
                    } else if i == 0
                        && after_from.trim_start().starts_with(':')
                        && (from != selected.from_seq || from != selected.to_seq)
                    {
                        return false;
                    }
                }
            }
        }
        if let Some(ch) = trimmed[i..].chars().next() {
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    true
}

pub(super) fn apply_explicit_trigger_policy(
    input: &RoutingInput,
    model_decision: Decision,
) -> ExplicitTriggerOutcome {
    let (Some(unread_first), Some(unread_last)) = (
        input.unread_rows.first().map(|row| row.seq),
        input.unread_rows.last().map(|row| row.seq),
    ) else {
        return ExplicitTriggerOutcome {
            decision: Decision {
                rationale: "No unread speech to send.".into(),
                action: "ignore".into(),
                target_tab_id: None,
                message: None,
                source_range: None,
            },
            overridden: false,
            original_decision: None,
        };
    };
    let unread_range = TranscriptRange {
        from_seq: unread_first,
        to_seq: unread_last,
    };
    let fallback_text = join_unread_rows(&input.unread_rows);

    let override_reason: Option<&'static str> = if model_decision.action != "send" {
        Some(match model_decision.action.as_str() {
            "ignore" => OVERRIDE_IGNORED_RATIONALE,
            "wait" => OVERRIDE_WAIT_RATIONALE,
            _ => OVERRIDE_ACTION_RATIONALE,
        })
    } else {
        match model_decision.source_range {
            Some(sr)
                if sr.from_seq >= unread_first
                    && sr.to_seq <= unread_last
                    && sr.from_seq <= sr.to_seq
                    && input
                        .unread_rows
                        .iter()
                        .any(|row| sr.from_seq <= row.seq && row.seq <= sr.to_seq)
                    && !input.overlaps_forwarded(sr) =>
            {
                if !rationale_ranges_consistent(&model_decision.rationale, sr) {
                    Some(OVERRIDE_RATIONALE_RANGE_MISMATCH)
                } else {
                    let cleaned = model_decision
                        .message
                        .as_deref()
                        .map(strip_unk_tokens)
                        .unwrap_or_default();
                    if cleaned.is_empty() || (has_alnum(&fallback_text) && !has_alnum(&cleaned)) {
                        Some(OVERRIDE_EMPTY_MESSAGE_RATIONALE)
                    } else {
                        return ExplicitTriggerOutcome {
                            decision: Decision {
                                rationale: model_decision.rationale,
                                action: "send".into(),
                                target_tab_id: model_decision.target_tab_id,
                                message: Some(cleaned),
                                source_range: Some(sr),
                            },
                            overridden: false,
                            original_decision: None,
                        };
                    }
                }
            }
            _ => Some(OVERRIDE_RANGE_RATIONALE),
        }
    };

    if fallback_text.is_empty() {
        return ExplicitTriggerOutcome {
            decision: Decision {
                rationale: "Unread speech contained only unrecognized tokens.".into(),
                action: "ignore".into(),
                target_tab_id: None,
                message: None,
                source_range: None,
            },
            overridden: false,
            original_decision: None,
        };
    }

    ExplicitTriggerOutcome {
        decision: Decision {
            rationale: override_reason.unwrap_or(OVERRIDE_IGNORED_RATIONALE).into(),
            action: "send".into(),
            target_tab_id: None,
            message: Some(fallback_text),
            source_range: Some(unread_range),
        },
        overridden: true,
        original_decision: Some(model_decision),
    }
}

fn transliterate_token(token: &str) -> String {
    let mut out = String::with_capacity(token.len());
    for ch in token.chars().flat_map(char::to_lowercase) {
        match ch {
            'а' => out.push('a'),
            'б' => out.push('b'),
            'в' => out.push('v'),
            'г' => out.push('g'),
            'д' => out.push('d'),
            'е' | 'ё' | 'э' => out.push('e'),
            'ж' => out.push_str("zh"),
            'з' => out.push('z'),
            'и' => out.push('i'),
            'й' | 'ы' => out.push('y'),
            'к' => out.push('k'),
            'л' => out.push('l'),
            'м' => out.push('m'),
            'н' => out.push('n'),
            'о' => out.push('o'),
            'п' => out.push('p'),
            'р' => out.push('r'),
            'с' => out.push('s'),
            'т' => out.push('t'),
            'у' => out.push('u'),
            'ф' => out.push('f'),
            'х' => out.push('h'),
            'ц' => out.push_str("ts"),
            'ч' => out.push_str("ch"),
            'ш' => out.push_str("sh"),
            'щ' => out.push_str("shch"),
            'ю' => out.push_str("yu"),
            'я' => out.push_str("ya"),
            'ъ' | 'ь' => {}
            other if other.is_alphanumeric() => out.push(other),
            _ => {}
        }
    }
    out.replace("ph", "f")
}

fn tokenize_normalized(text: &str) -> Vec<String> {
    text.split(|ch: char| !ch.is_alphanumeric())
        .map(transliterate_token)
        .filter(|token| !token.is_empty())
        .collect()
}

fn is_inflection_suffix(suffix: &str) -> bool {
    matches!(
        suffix,
        "a" | "e"
            | "i"
            | "o"
            | "s"
            | "u"
            | "y"
            | "am"
            | "ed"
            | "em"
            | "es"
            | "ev"
            | "ey"
            | "om"
            | "ov"
            | "oy"
            | "ah"
            | "uh"
    )
}

fn first_chars_compatible(a: char, b: char) -> bool {
    a == b
        || matches!(
            (a, b),
            ('w', 'v') | ('v', 'w') | ('c', 'k') | ('k', 'c') | ('f', 'p') | ('p', 'f')
        )
}

fn edit_distance(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b.len()).collect();
    let mut curr = vec![0; b.len() + 1];
    for (i, ca) in a.iter().enumerate() {
        curr[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let cost = usize::from(ca != cb);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[b.len()]
}

fn token_exact_or_inflected(title: &str, speech: &str) -> bool {
    if speech == title {
        return true;
    }
    title.chars().count() >= 4 && speech.strip_prefix(title).is_some_and(is_inflection_suffix)
}

fn strip_trailing_inflection(speech: &str, target_len: usize) -> &str {
    let speech_len = speech.chars().count();
    if speech_len <= target_len {
        return speech;
    }
    for suffix in [
        "om", "em", "am", "oy", "ey", "ov", "ev", "es", "ed", "a", "u", "e", "y", "i", "s",
    ] {
        if let Some(stem) = speech.strip_suffix(suffix) {
            if stem.chars().count() >= target_len.saturating_sub(1) {
                return stem;
            }
        }
    }
    speech
}

fn token_fuzzy_match(title: &str, speech: &str) -> bool {
    if token_exact_or_inflected(title, speech) {
        return true;
    }
    let title_len = title.chars().count();
    if title_len < 5 {
        return false;
    }
    let (Some(tf), Some(sf)) = (title.chars().next(), speech.chars().next()) else {
        return false;
    };
    if !first_chars_compatible(tf, sf) {
        return false;
    }
    let max_dist = if title_len >= 8 { 2 } else { 1 };
    let candidates = [speech, strip_trailing_inflection(speech, title_len)];
    candidates.into_iter().any(|candidate| {
        let len = candidate.chars().count();
        len.abs_diff(title_len) <= max_dist && edit_distance(title, candidate) <= max_dist
    })
}

/// Deterministically matches an explicitly spoken open tab title in `text`.
/// Returns `None` if no non-owner open tab matches or if multiple tabs tie.
pub(super) fn match_spoken_target_tab<'a>(
    text: &str,
    owner: &str,
    open_tabs: &'a [OpenTab],
) -> Option<&'a OpenTab> {
    let speech_tokens = tokenize_normalized(text);
    if speech_tokens.is_empty() {
        return None;
    }
    let mut best: Option<((u8, usize), &'a OpenTab)> = None;
    let mut tied = false;

    for tab in open_tabs {
        if tab.id == owner {
            continue;
        }
        let title_tokens = tokenize_normalized(&tab.title);
        if title_tokens.is_empty() {
            continue;
        }
        let total_chars: usize = title_tokens.iter().map(|t| t.chars().count()).sum();
        if title_tokens.len() == 1 && total_chars < 3 {
            continue;
        }
        if speech_tokens.len() < title_tokens.len() {
            continue;
        }
        let mut tab_tier: Option<u8> = None;
        for window in speech_tokens.windows(title_tokens.len()) {
            let exact = title_tokens
                .iter()
                .zip(window.iter())
                .all(|(t, s)| token_exact_or_inflected(t, s));
            if exact {
                tab_tier = Some(0);
                break;
            }
            let fuzzy = title_tokens
                .iter()
                .zip(window.iter())
                .all(|(t, s)| token_fuzzy_match(t, s));
            if fuzzy {
                tab_tier = Some(1);
            }
        }
        let Some(tier) = tab_tier else {
            continue;
        };
        let score = (u8::MAX - tier, title_tokens.len());
        match best {
            None => {
                best = Some((score, tab));
                tied = false;
            }
            Some((best_score, _)) if score > best_score => {
                best = Some((score, tab));
                tied = false;
            }
            Some((best_score, _)) if score == best_score => {
                tied = true;
            }
            _ => {}
        }
    }

    if tied {
        None
    } else {
        best.map(|(_, tab)| tab)
    }
}
