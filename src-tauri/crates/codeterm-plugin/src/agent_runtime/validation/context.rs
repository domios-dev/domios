use super::*;

const MAX_SAFE_INT: u64 = 9_007_199_254_740_991;

fn validate_context_counters(
    used_tokens: Option<u64>,
    window_tokens: Option<u64>,
    compaction_threshold_tokens: Option<u64>,
    cost_micros: Option<u64>,
) -> Result<(), RuntimeFailure> {
    if used_tokens.is_some_and(|value| value > MAX_SAFE_INT)
        || window_tokens.is_some_and(|value| value > MAX_SAFE_INT)
        || compaction_threshold_tokens.is_some_and(|value| value == 0 || value > MAX_SAFE_INT)
        || cost_micros.is_some_and(|value| value > MAX_SAFE_INT)
    {
        return Err(invalid("invalid context counters"));
    }
    Ok(())
}

pub(super) fn validate(event: &AgentRuntimeEvent) -> Result<(), RuntimeFailure> {
    match event {
        AgentRuntimeEvent::Context {
            used_tokens,
            window_tokens,
            compaction_threshold_tokens,
            cost_micros,
            ..
        } => validate_context_counters(
            Some(*used_tokens),
            Some(*window_tokens),
            *compaction_threshold_tokens,
            *cost_micros,
        ),
        AgentRuntimeEvent::Usage { usage, .. } => validate_context_counters(
            usage.used_tokens,
            usage.window_tokens,
            usage.compaction_threshold_tokens,
            usage.cost_micros,
        ),
        AgentRuntimeEvent::PromptCache {
            context_tokens,
            age_ms,
            ttl_ms,
            ..
        } => {
            if *context_tokens > MAX_SAFE_INT
                || *age_ms > MAX_SAFE_INT
                || ttl_ms.is_some_and(|ttl| ttl == 0 || ttl > MAX_SAFE_INT)
            {
                return Err(invalid("invalid prompt cache counters"));
            }
            Ok(())
        }
        AgentRuntimeEvent::PromptSuggestion {
            turn_id,
            suggestion,
            ..
        } => {
            if !identifier(turn_id)
                || suggestion.trim().is_empty()
                || suggestion.chars().count() > 512
            {
                return Err(invalid("invalid prompt suggestion"));
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

pub(super) fn validate_replacement(event: &AgentRuntimeEvent) -> Result<(), RuntimeFailure> {
    match event {
        AgentRuntimeEvent::ThreadReplaced {
            thread_id,
            new_thread_id,
            request_id,
        } if !identifier(new_thread_id) || new_thread_id == thread_id || !rpc_id(request_id) => {
            Err(mismatch("replacement names no new thread"))
        }
        _ => Ok(()),
    }
}
