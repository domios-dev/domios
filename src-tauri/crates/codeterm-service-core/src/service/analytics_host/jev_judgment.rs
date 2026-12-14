use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use crate::agent::chat_types::ChatMsg;
use codeterm_decision::{
    DecisionAnswer, DecisionModel, DecisionQuestion, DecisionQuestionsRequest,
    NamedDecisionQuestion,
};
use codeterm_plan::service_plan::state::analytics::{
    JevUnitJudgment, OwnerMessageUnit, TaskContinuity,
};
use serde_json::json;

const MIN_CONFIDENCE: f64 = 0.80;
pub(super) const BOUNCE_QUESTION: &str = "bounce";
pub(super) const TASK_QUESTION: &str = "task";

/// Definitions and examples measurably raise Jev's confident-and-correct rate; ids alone do not.
const BOUNCE_INSTRUCTIONS: &str = "Decide whether the OWNER MESSAGE sends earlier agent work back. A bounce is a correction, complaint, scolding, or a request to redo or fix what the agent just did or claimed. Examples of bounce: 'that is wrong, redo it', 'you ignored what I asked', 'still broken, fix it'. Not a bounce: a fresh request, a question, an approval, or extra detail that continues the work without criticising it.";
const TASK_INSTRUCTIONS: &str = "Decide whether the OWNER MESSAGE starts a new task or continues the same task as the PREVIOUS OWNER MESSAGE. Same task: follow-up, correction, clarification, approval, or next step of the same work. New task: a different goal or subject unrelated to the previous work. Examples of new task: 'now add a CSV export', 'different thing: rename the module'. Examples of same task: 'also handle the empty case', 'that failed, try again'.";

/// Largest excerpts (in chars) handed to Jev: this unit's owner message, the owner
/// message before it, and the agent's last reply before this one.
const MESSAGE_CHARS: usize = 400;
const PRIOR_OWNER_CHARS: usize = 400;
const PRIOR_REPLY_CHARS: usize = 400;
/// How far a transcript message may sit from the ledger's send time and still be the same send.
const SEND_MATCH_SECS: i64 = 300;

/// Owner text read from the tab's own transcript at judging time. Lives only for one
/// request; never stored.
#[derive(Debug, PartialEq, Eq)]
pub(super) struct UnitContext {
    message: String,
    prior_owner: Option<String>,
    prior_reply: Option<String>,
}

fn excerpt(text: &str, max_chars: usize) -> String {
    let text = text.trim();
    match text.char_indices().nth(max_chars) {
        Some((end, _)) => format!("{}…", &text[..end]),
        None => text.to_string(),
    }
}

/// Transcript stamps are RFC 3339 text, or bare epoch seconds/millis when a provider
/// row carries only a numeric time.
fn message_secs(msg: &ChatMsg) -> Option<i64> {
    let stamp = msg.timestamp.as_deref()?.trim();
    if let Ok(t) = chrono::DateTime::parse_from_rfc3339(stamp) {
        return Some(t.timestamp());
    }
    let n: i64 = stamp.parse().ok()?;
    Some(if n > 100_000_000_000 { n / 1000 } else { n })
}

/// The unit's owner message is the transcript user message nearest the send time; the
/// excerpts before it are the previous owner message and the agent reply that followed it.
pub(super) fn context_from_transcript(messages: &[ChatMsg], unit_ts: u64) -> Option<UnitContext> {
    let (at, target) = messages
        .iter()
        .enumerate()
        .filter(|(_, m)| m.kind == "user" && !m.content.trim().is_empty())
        .filter_map(|(i, m)| Some((i, m, (message_secs(m)? - unit_ts as i64).abs())))
        .filter(|(_, _, gap)| *gap <= SEND_MATCH_SECS)
        .min_by_key(|(_, _, gap)| *gap)
        .map(|(i, m, _)| (i, m))?;
    let before = &messages[..at];
    let prior_owner_at = before
        .iter()
        .rposition(|m| m.kind == "user" && !m.content.trim().is_empty());
    let prior_reply = before[prior_owner_at.map_or(0, |i| i + 1)..]
        .iter()
        .rev()
        .find(|m| m.kind == "assistant" && !m.content.trim().is_empty())
        .map(|m| excerpt(&m.content, PRIOR_REPLY_CHARS));
    Some(UnitContext {
        message: excerpt(&target.content, MESSAGE_CHARS),
        prior_owner: prior_owner_at.map(|i| excerpt(&before[i].content, PRIOR_OWNER_CHARS)),
        prior_reply,
    })
}

/// Every transcript that can hold a tab's messages: the provider transcript of each session
/// the tab was bound to (the file outlives the tab), then the live tab's own chat as the
/// fallback for a tab with no bound transcript. Read on demand, newest session first.
pub(super) fn tab_transcripts(
    svc: &crate::service::ServiceContext,
    ledger: &crate::agent::kpi_ledger::KpiLedger,
    tab_id: &str,
    unit_ts: u64,
) -> Vec<Vec<ChatMsg>> {
    let floor = unit_ts as i64 - SEND_MATCH_SECS;
    let reaches_floor = |page: &[ChatMsg]| {
        page.iter()
            .filter_map(message_secs)
            .min()
            .is_some_and(|oldest| oldest <= floor)
    };
    let mut transcripts = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for binding in ledger
        .usage_bindings(Some(tab_id))
        .unwrap_or_default()
        .iter()
        .rev()
    {
        if !seen.insert((binding.provider.clone(), binding.session_id.clone())) {
            continue;
        }
        let meta = svc.agent_registry.find_session(&binding.session_id);
        // The tail snapshot keeps only the last MiB; a unit older than that needs a paged read.
        let paged = meta
            .as_ref()
            .map(|meta| std::path::PathBuf::from(&meta.file_path))
            .filter(|path| path.is_file())
            .and_then(|path| {
                crate::service::tab_chat::session_window::messages_back_until(
                    &svc.agent_registry,
                    &binding.provider,
                    &path,
                    &reaches_floor,
                )
                .ok()
            });
        if let Some(messages) = paged.filter(|messages| !messages.is_empty()) {
            transcripts.push(messages);
            continue;
        }
        let cwd = meta.and_then(|meta| meta.project_path).unwrap_or_default();
        if let Ok((messages, _)) = crate::service::tab_chat::session_chat_snapshot(
            svc,
            &binding.provider,
            &cwd,
            &binding.session_id,
            0,
        ) {
            transcripts.push(messages);
        }
    }
    if let Ok((messages, _)) = crate::service::tab_chat::tab_chat_snapshot(svc, tab_id, 0) {
        transcripts.push(messages);
    }
    transcripts
}

pub(super) fn unit_judgment_request(
    unit: &OwnerMessageUnit,
    context: &UnitContext,
) -> DecisionQuestionsRequest {
    let mut questions = BTreeMap::new();
    questions.insert(
        BOUNCE_QUESTION.to_string(),
        NamedDecisionQuestion {
            instructions: BOUNCE_INSTRUCTIONS.into(),
            question: DecisionQuestion::Choice {
                options: BTreeMap::from([
                    (
                        "yes".into(),
                        "Bounce: corrects, criticises or sends back earlier work".into(),
                    ),
                    ("no".into(), "Not a bounce".into()),
                ]),
            },
        },
    );
    questions.insert(
        TASK_QUESTION.to_string(),
        NamedDecisionQuestion {
            instructions: TASK_INSTRUCTIONS.into(),
            question: DecisionQuestion::Choice {
                options: BTreeMap::from([
                    ("new".into(), "New task: different goal".into()),
                    (
                        "same".into(),
                        "Same task: continues the previous one".into(),
                    ),
                ]),
            },
        },
    );
    DecisionQuestionsRequest {
        state: json!({
            "unit_id": unit.unit_id,
            "tab_id": unit.tab_id,
            "provider": unit.provider,
            "model": unit.model,
            "role": unit.role,
            "ts": unit.ts,
            "owner_message": context.message,
            "previous_owner_message": context.prior_owner,
            "agent_last_reply": context.prior_reply,
        }),
        questions,
    }
}

pub(super) fn judgment_from_answers(
    answers: &BTreeMap<String, DecisionAnswer>,
) -> Option<JevUnitJudgment> {
    let bounce = answers.get(BOUNCE_QUESTION).and_then(choice_yes_no);
    let continuity =
        answers
            .get(TASK_QUESTION)
            .and_then(choice_label)
            .and_then(|label| match label.as_str() {
                "new" => Some(TaskContinuity::New),
                "same" => Some(TaskContinuity::Same),
                _ => None,
            });
    (bounce.is_some() || continuity.is_some()).then_some(JevUnitJudgment { bounce, continuity })
}

fn choice_label(answer: &DecisionAnswer) -> Option<String> {
    let DecisionAnswer::Choice {
        choice, confidence, ..
    } = answer
    else {
        return None;
    };
    if confidence.unwrap_or(0.0) < MIN_CONFIDENCE {
        return None;
    }
    Some(choice.clone())
}

fn choice_yes_no(answer: &DecisionAnswer) -> Option<bool> {
    match choice_label(answer)?.as_str() {
        "yes" => Some(true),
        "no" => Some(false),
        _ => None,
    }
}

/// What judging one unit produced: the stored answers, a stored reason, or a transport
/// failure that stores nothing so a later pass tries the unit again.
pub(super) enum UnitOutcome {
    Judged(JevUnitJudgment),
    NoAnswer(&'static str),
    /// No owner message was found; stores nothing so a later pass retries the unit.
    NoContext,
}

pub(super) fn judge_unit(
    adapter: &dyn DecisionModel,
    deadline_ms: u64,
    unit: &OwnerMessageUnit,
    read_transcripts: &dyn Fn(&str, u64) -> Vec<Vec<ChatMsg>>,
) -> Result<UnitOutcome, String> {
    let Some(context) = read_transcripts(&unit.tab_id, unit.ts)
        .iter()
        .find_map(|messages| context_from_transcript(messages, unit.ts))
    else {
        return Ok(UnitOutcome::NoContext);
    };
    let deadline = Instant::now() + Duration::from_millis(deadline_ms.max(1));
    let response = adapter
        .decide_questions(&unit_judgment_request(unit, &context), deadline)
        .map_err(|e| e.to_string())?;
    Ok(match judgment_from_answers(&response.answers) {
        Some(judgment) => UnitOutcome::Judged(judgment),
        None => UnitOutcome::NoAnswer("no confident answer"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use codeterm_decision::{DecisionPrimitives, DecisionResponse, TokenMode};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    struct FixtureAdapter {
        calls: AtomicUsize,
    }

    impl DecisionModel for FixtureAdapter {
        fn supports_question_batch(&self) -> bool {
            true
        }
        fn id(&self) -> &str {
            "fixture-jev"
        }
        fn token_mode(&self) -> TokenMode {
            TokenMode::None
        }
        fn primitives(&self) -> DecisionPrimitives {
            DecisionPrimitives {
                choice: true,
                noul: true,
                score: false,
            }
        }
        fn decide(
            &self,
            _: &codeterm_decision::DecisionRequest,
            _: Instant,
        ) -> Result<DecisionAnswer, codeterm_decision::DecisionError> {
            Err(codeterm_decision::DecisionError::Unsupported)
        }
        fn decide_questions(
            &self,
            request: &DecisionQuestionsRequest,
            _: Instant,
        ) -> Result<DecisionResponse, codeterm_decision::DecisionError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            assert!(request.questions.contains_key(BOUNCE_QUESTION));
            assert!(request.questions.contains_key(TASK_QUESTION));
            let mut answers = BTreeMap::new();
            answers.insert(
                BOUNCE_QUESTION.to_string(),
                DecisionAnswer::Choice {
                    choice: "yes".into(),
                    probabilities: BTreeMap::from([("yes".into(), 0.9), ("no".into(), 0.1)]),
                    confidence: Some(0.91),
                },
            );
            answers.insert(
                TASK_QUESTION.to_string(),
                DecisionAnswer::Choice {
                    choice: "new".into(),
                    probabilities: BTreeMap::from([("new".into(), 0.88), ("same".into(), 0.12)]),
                    confidence: Some(0.88),
                },
            );
            Ok(DecisionResponse {
                answers,
                usage: None,
            })
        }
    }

    #[test]
    fn adapter_records_bounce_and_new_task_judgment() {
        let adapter = Arc::new(FixtureAdapter {
            calls: AtomicUsize::new(0),
        });
        let unit = OwnerMessageUnit {
            unit_id: "owner:1".into(),
            tab_id: "tab".into(),
            provider: "grok".into(),
            role: Some("orchestrator".into()),
            ts: 100,
            ..Default::default()
        };
        let transcript = vec![
            msg("user", "first ask", 10),
            msg("assistant", "done", 20),
            msg("user", "that is wrong, redo", 100),
        ];
        let outcome = judge_unit(adapter.as_ref(), 3000, &unit, &|_, _| {
            vec![transcript.clone()]
        })
        .unwrap();
        assert_eq!(adapter.calls.load(Ordering::SeqCst), 1);
        assert!(matches!(
            outcome,
            UnitOutcome::Judged(JevUnitJudgment {
                bounce: Some(true),
                continuity: Some(TaskContinuity::New),
            })
        ));
    }

    fn msg(kind: &str, content: &str, secs: i64) -> ChatMsg {
        ChatMsg {
            kind: kind.into(),
            content: content.into(),
            timestamp: Some(
                chrono::DateTime::from_timestamp(secs, 0)
                    .unwrap()
                    .to_rfc3339(),
            ),
            ..Default::default()
        }
    }

    #[test]
    fn context_is_bounded_and_picks_the_send_and_what_precedes_it() {
        let long = "x".repeat(5000);
        let messages = vec![
            msg("user", "older", 10),
            msg("assistant", "reply a", 20),
            msg("assistant", &long, 30),
            msg("user", &long, 100),
            msg("assistant", "later", 200),
        ];
        let ctx = context_from_transcript(&messages, 101).unwrap();
        assert_eq!(ctx.message.chars().count(), MESSAGE_CHARS + 1);
        assert_eq!(ctx.prior_owner.as_deref(), Some("older"));
        assert_eq!(
            ctx.prior_reply.unwrap().chars().count(),
            PRIOR_REPLY_CHARS + 1
        );
    }

    #[test]
    fn closed_tab_transcript_serves_the_context_when_the_live_chat_is_empty() {
        let adapter = FixtureAdapter {
            calls: AtomicUsize::new(0),
        };
        let unit = OwnerMessageUnit {
            tab_id: "closed-tab".into(),
            ts: 100,
            ..Default::default()
        };
        let bound = vec![
            msg("user", "first ask", 10),
            msg("assistant", "done", 20),
            msg("user", "redo it", 100),
        ];
        let outcome = judge_unit(&adapter, 3000, &unit, &|tab, ts| {
            assert_eq!((tab, ts), ("closed-tab", 100));
            vec![Vec::new(), bound.clone()]
        })
        .unwrap();
        assert!(matches!(outcome, UnitOutcome::Judged(_)));
        assert_eq!(adapter.calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn unit_without_a_matching_transcript_message_is_not_sent_to_jev() {
        let adapter = FixtureAdapter {
            calls: AtomicUsize::new(0),
        };
        let unit = OwnerMessageUnit {
            ts: 5000,
            ..Default::default()
        };
        let far = vec![msg("user", "hello", 10)];
        let outcome = judge_unit(&adapter, 3000, &unit, &|_, _| vec![far.clone()]).unwrap();
        assert!(matches!(outcome, UnitOutcome::NoContext));
        assert_eq!(adapter.calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn numeric_epoch_stamps_match_the_send_time() {
        let at = |kind: &str, stamp: &str| ChatMsg {
            kind: kind.into(),
            content: "synthetic".into(),
            timestamp: Some(stamp.into()),
            ..Default::default()
        };
        let seconds = [at("assistant", "1796576000"), at("user", "1796576240")];
        let millis = [at("user", "1796576240123")];
        assert!(context_from_transcript(&seconds, 1796576241).is_some());
        assert!(context_from_transcript(&millis, 1796576241).is_some());
        assert!(context_from_transcript(&millis, 1796579999).is_none());
    }

    #[test]
    fn unconfident_part_is_unknown_and_the_confident_part_is_kept() {
        let mut answers = BTreeMap::new();
        answers.insert(
            BOUNCE_QUESTION.to_string(),
            DecisionAnswer::Choice {
                choice: "yes".into(),
                probabilities: BTreeMap::from([("yes".into(), 0.6), ("no".into(), 0.4)]),
                confidence: Some(0.55),
            },
        );
        answers.insert(
            TASK_QUESTION.to_string(),
            DecisionAnswer::Choice {
                choice: "new".into(),
                probabilities: BTreeMap::from([("new".into(), 0.9), ("same".into(), 0.1)]),
                confidence: Some(0.9),
            },
        );
        assert_eq!(
            judgment_from_answers(&answers),
            Some(JevUnitJudgment {
                bounce: None,
                continuity: Some(TaskContinuity::New),
            })
        );
        answers.insert(
            BOUNCE_QUESTION.to_string(),
            DecisionAnswer::Choice {
                choice: "yes".into(),
                probabilities: BTreeMap::from([("yes".into(), 0.95), ("no".into(), 0.05)]),
                confidence: Some(0.95),
            },
        );
        answers.insert(
            TASK_QUESTION.to_string(),
            DecisionAnswer::Choice {
                choice: "same".into(),
                probabilities: BTreeMap::from([("new".into(), 0.5), ("same".into(), 0.5)]),
                confidence: Some(0.5),
            },
        );
        assert_eq!(
            judgment_from_answers(&answers),
            Some(JevUnitJudgment {
                bounce: Some(true),
                continuity: None,
            })
        );
        answers.insert(
            BOUNCE_QUESTION.to_string(),
            DecisionAnswer::Choice {
                choice: "yes".into(),
                probabilities: BTreeMap::new(),
                confidence: Some(0.1),
            },
        );
        assert_eq!(judgment_from_answers(&answers), None);
    }

    #[test]
    fn request_carries_bounded_context_keys_and_both_instructed_questions() {
        let unit = OwnerMessageUnit::default();
        let long = "x".repeat(5000);
        let context = UnitContext {
            message: excerpt(&long, MESSAGE_CHARS),
            prior_owner: Some(excerpt(&long, PRIOR_OWNER_CHARS)),
            prior_reply: Some(excerpt(&long, PRIOR_REPLY_CHARS)),
        };
        let request = unit_judgment_request(&unit, &context);
        for key in [
            "owner_message",
            "previous_owner_message",
            "agent_last_reply",
        ] {
            let text = request.state[key].as_str().unwrap();
            assert!(text.chars().count() <= 410, "{key} must stay bounded");
        }
        for name in [BOUNCE_QUESTION, TASK_QUESTION] {
            assert!(!request.questions[name].instructions.is_empty());
        }
        assert_eq!(request.questions.len(), 2);
    }
}
