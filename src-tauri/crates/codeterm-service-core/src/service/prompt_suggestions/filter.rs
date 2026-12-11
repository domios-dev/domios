use regex::Regex;
use std::sync::LazyLock;

const ALLOWED_SINGLE_WORDS: &[&str] = &[
    "yes",
    "yeah",
    "yep",
    "yea",
    "yup",
    "sure",
    "ok",
    "okay",
    "push",
    "commit",
    "deploy",
    "stop",
    "continue",
    "check",
    "exit",
    "quit",
    "no",
    "да",
    "ок",
    "погнали",
    "пуш",
    "коммит",
    "давай",
    "нет",
    "дальше",
    "проверь",
];

const EVALUATIVE_PATTERNS: &[&str] = &[
    "thanks",
    "thank you",
    "looks good",
    "sounds good",
    "that works",
    "that worked",
    "that's all",
    "nice",
    "great",
    "perfect",
    "makes sense",
    "awesome",
    "excellent",
    "спасибо",
    "отлично",
    "супер",
    "выглядит хорошо",
    "всё отлично",
    "все отлично",
];

const ASSISTANT_VOICE_PREFIXES: &[&str] = &[
    "let me",
    "i'll",
    "i've",
    "i'm",
    "i can",
    "i would",
    "i think",
    "i notice",
    "here's",
    "here is",
    "here are",
    "that's",
    "this is",
    "this will",
    "you can",
    "you should",
    "you could",
    "sure,",
    "of course",
    "certainly",
    "delegated task",
    "давайте я",
    "я могу",
    "я сделаю",
    "я проверю",
    "вы можете",
];

const ERROR_PREFIXES: &[&str] = &[
    "api error:",
    "prompt is too long",
    "request timed out",
    "invalid api key",
    "image was too large",
];

static SILENCE_PHRASE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bsilence is\b|\bstay(s|ing)? silent\b").unwrap());
static BARE_SILENCE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\W*silence\W*$").unwrap());
static PREFIXED_LABEL_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\w+:\s").unwrap());
static MULTI_SENTENCE_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"[.!?]\s+\p{Lu}").unwrap());

fn strip_think_prefix(mut text: &str) -> &str {
    loop {
        text = text.trim();
        let Some(rest) = text.strip_prefix("<think>") else {
            return text;
        };
        let Some((_, after)) = rest.split_once("</think>") else {
            return "";
        };
        text = after;
    }
}

fn strip_surrounding_quotes(raw: &str) -> String {
    let mut text = strip_think_prefix(raw).trim();
    loop {
        let stripped = text
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .or_else(|| text.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')))
            .or_else(|| text.strip_prefix('«').and_then(|s| s.strip_suffix('»')))
            .or_else(|| text.strip_prefix('`').and_then(|s| s.strip_suffix('`')));
        match stripped {
            Some(inner) => text = inner.trim(),
            None => return text.to_string(),
        }
    }
}

fn is_meta_text(lower: &str) -> bool {
    lower == "nothing found"
        || lower == "nothing found."
        || lower.starts_with("nothing to suggest")
        || lower.starts_with("no suggestion")
        || lower.starts_with("нет предложений")
        || lower.starts_with("ничего не найдено")
        || SILENCE_PHRASE_RE.is_match(lower)
        || BARE_SILENCE_RE.is_match(lower)
}

fn is_meta_wrapped(text: &str) -> bool {
    (text.starts_with('(') && text.ends_with(')')) || (text.starts_with('[') && text.ends_with(']'))
}

pub fn accept_suggestion(raw: &str) -> Option<String> {
    let cleaned = strip_surrounding_quotes(raw);
    if cleaned.is_empty() {
        return None;
    }
    if cleaned.contains('\n') || cleaned.contains('\r') || cleaned.contains('*') {
        return None;
    }
    let lower = cleaned.to_lowercase();
    if lower == "done" || lower == "none" {
        return None;
    }
    if is_meta_text(&lower) || is_meta_wrapped(&cleaned) {
        return None;
    }
    if ERROR_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
    {
        return None;
    }
    if PREFIXED_LABEL_RE.is_match(&cleaned) {
        return None;
    }
    let word_count = cleaned.split_whitespace().count();
    if word_count == 0 || word_count > 12 {
        return None;
    }
    if word_count == 1
        && !cleaned.starts_with('/')
        && !ALLOWED_SINGLE_WORDS.contains(&lower.as_str())
    {
        return None;
    }
    if cleaned.chars().count() >= 100 {
        return None;
    }
    if MULTI_SENTENCE_RE.is_match(&cleaned) {
        return None;
    }
    if EVALUATIVE_PATTERNS
        .iter()
        .any(|pattern| lower.contains(pattern))
    {
        return None;
    }
    if ASSISTANT_VOICE_PREFIXES
        .iter()
        .any(|prefix| lower.starts_with(prefix))
    {
        return None;
    }
    Some(cleaned)
}
