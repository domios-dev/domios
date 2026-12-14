//! What an agent asked, which answers one tap can give, and how a short answer
//! from a terminal or a notification becomes the reply the provider expects.

use serde::Deserialize;
use serde_json::{json, Value};

/// More options than this are read and answered in the tab, not on buttons.
const MAX_TAP_OPTIONS: usize = 10;

/// Its label is also the answer every provider expects, as in the chat.
#[derive(Debug, Clone, Deserialize)]
pub(super) struct QuestionOption {
    pub label: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Question {
    pub id: String,
    pub question: String,
    #[serde(default)]
    pub options: Vec<QuestionOption>,
    #[serde(default)]
    pub multi_select: bool,
    #[serde(default)]
    pub allow_custom: Option<bool>,
    #[serde(default)]
    pub secret: bool,
}

/// One button: the label a person reads and the complete reply it sends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct TapAnswer {
    pub label: String,
    pub reply: String,
}

/// The questions of one open request; `None` for every other kind of request.
pub(super) fn asked(detail: Option<&Value>) -> Option<Vec<Question>> {
    let elicitation = detail?.get("elicitation")?;
    if elicitation.get("mode").and_then(Value::as_str) != Some("questions") {
        return None;
    }
    serde_json::from_value::<Vec<Question>>(elicitation.get("questions")?.clone())
        .ok()
        .filter(|questions| !questions.is_empty())
}

/// Whether a request asks for a password or another secret, in a question or in a form.
pub(super) fn asks_for_secret(detail: Option<&Value>) -> bool {
    let any = |list: &str, secret: fn(&Value) -> bool| {
        detail
            .and_then(|detail| detail.pointer(list))
            .and_then(Value::as_array)
            .is_some_and(|items| items.iter().any(secret))
    };
    any("/elicitation/questions", |question| {
        question.get("secret").and_then(Value::as_bool) == Some(true)
    }) || any("/elicitation/fields", |field| {
        field.get("format").and_then(Value::as_str) == Some("password")
    })
}

fn reply(id: &str, answer: Value) -> String {
    json!({ "action": "answer", "answers": { id: answer } }).to_string()
}

/// The buttons for a request one tap answers completely.
pub(super) fn tap_answers(questions: &[Question]) -> Option<Vec<TapAnswer>> {
    let [question] = questions else {
        return None;
    };
    let options = &question.options;
    if question.multi_select
        || question.secret
        || options.is_empty()
        || options.len() > MAX_TAP_OPTIONS
    {
        return None;
    }
    let distinct = options.iter().enumerate().all(|(index, option)| {
        !option.label.trim().is_empty()
            && options[..index]
                .iter()
                .all(|earlier| earlier.label != option.label)
    });
    distinct.then(|| {
        options
            .iter()
            .map(|option| TapAnswer {
                label: option.label.clone(),
                reply: reply(&question.id, option.label.clone().into()),
            })
            .collect()
    })
}

/// The button a reply equals, whichever surface sent it.
pub(super) fn tapped(questions: &[Question], sent: &str) -> Option<String> {
    let sent: Value = serde_json::from_str(sent).ok()?;
    tap_answers(questions)?
        .into_iter()
        .map(|tap| tap.reply)
        .find(|reply| serde_json::from_str::<Value>(reply).is_ok_and(|reply| reply == sent))
}

/// The shown number wins over a label, because the number is what was offered.
fn option_for<'a>(question: &'a Question, answer: &str) -> Option<&'a QuestionOption> {
    answer
        .parse::<usize>()
        .ok()
        .and_then(|number| question.options.get(number.checked_sub(1)?))
        .or_else(|| {
            question
                .options
                .iter()
                .find(|option| option.label == answer)
        })
        .or_else(|| {
            question
                .options
                .iter()
                .find(|option| option.label.eq_ignore_ascii_case(answer))
        })
}

/// A complete reply passes unchanged. A short answer fits one question only,
/// and a secret is never accepted in plain form. `None` means it cannot answer.
pub(super) fn reply_for(questions: &[Question], answer: &str) -> Option<String> {
    let answer = answer.trim();
    if serde_json::from_str::<Value>(answer).is_ok_and(|value| value.get("action").is_some()) {
        return Some(answer.to_owned());
    }
    let [question] = questions else {
        return None;
    };
    if answer.is_empty() || question.secret {
        return None;
    }
    if question.multi_select {
        let chosen: Option<Vec<String>> = answer
            .split(',')
            .map(|part| option_for(question, part.trim()).map(|option| option.label.clone()))
            .collect();
        if let Some(mut chosen) = chosen {
            let mut seen = std::collections::HashSet::new();
            chosen.retain(|value| seen.insert(value.clone()));
            return Some(reply(&question.id, chosen.into()));
        }
    } else if let Some(option) = option_for(question, answer) {
        return Some(reply(&question.id, option.label.clone().into()));
    }
    if question.allow_custom == Some(false) {
        return None;
    }
    let custom: Value = if question.multi_select {
        json!([answer])
    } else {
        answer.into()
    };
    Some(reply(&question.id, custom))
}

/// The questions without their options, for a notification body.
pub(super) fn question_text(questions: &[Question]) -> String {
    if let [question] = questions {
        return question.question.clone();
    }
    questions
        .iter()
        .enumerate()
        .map(|(index, question)| format!("{}. {}", index + 1, question.question))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The whole request for an agent that has only text and the CLI.
pub(super) fn report_text(questions: &[Question], command: &str) -> String {
    let mut text = String::new();
    for question in questions {
        text.push_str(&question.question);
        if questions.len() > 1 {
            text.push_str(&format!(" (id: {})", question.id));
        }
        for (index, option) in question.options.iter().enumerate() {
            text.push_str(&format!("\n{}. {}", index + 1, option.label));
            if let Some(description) = option
                .description
                .as_deref()
                .filter(|description| !description.trim().is_empty())
            {
                text.push_str(&format!(" - {description}"));
            }
        }
        text.push('\n');
    }
    let how = match questions {
        [question] => {
            let own_words = question.allow_custom != Some(false);
            match (question.options.is_empty(), question.multi_select) {
                (true, _) => format!("Answer: {command} '<your answer>'"),
                (false, true) => format!("Answer with one or more numbers: {command} '1,2'"),
                (false, false) if own_words => {
                    format!("Answer with the number, or with your own words in quotes: {command} 1")
                }
                (false, false) => format!("Answer with the number: {command} 1"),
            }
        }
        _ => {
            let answers: serde_json::Map<String, Value> = questions
                .iter()
                .map(|question| {
                    let sample = if question.multi_select {
                        json!(["..."])
                    } else {
                        json!("...")
                    };
                    (question.id.clone(), sample)
                })
                .collect();
            let sample = json!({ "action": "answer", "answers": answers });
            format!("Answer all of them at once, with the option labels or your own words: {command} '{sample}'")
        }
    };
    text.push_str(&how);
    text
}

#[cfg(test)]
mod tests;
