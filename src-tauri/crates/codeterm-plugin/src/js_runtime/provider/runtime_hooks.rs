use super::JsProvider;
use crate::agent_runtime::*;
use serde_json::{json, Value};

impl JsProvider {
    pub(super) async fn js_runtime_plan(
        &self,
        ctx: &RuntimeContext,
        op: &RuntimeOperation,
    ) -> Result<RuntimePlan, RuntimeFailure> {
        let vm = self.vm.clone();
        let cap = self.runtime_capability()?;
        if let RuntimeOperation::Control { action, value, .. } = op {
            if action == "settings" {
                log::debug!(
                    "[runtime-control] provider={} version={} tab={} model={:?} effort={:?} mode={:?} service_tier={:?}",
                    self.manifest.id, self.manifest.version, ctx.tab_id,
                    value.get("model"), value.get("effort"), value.get("mode"), value.get("serviceTier")
                );
            }
        }
        let mut ctx = ctx.clone();
        if cap.host_mcp.is_none() {
            ctx.host_mcp = None;
        }
        if cap.turn_scoped_requests.is_empty() {
            ctx.stream_window = None;
        }
        let op = op.clone();
        let deadline = std::time::Instant::now() + RUNTIME_HOOK_DEADLINE;
        crate::js_runtime::spawn_blocking(move || {
            validate_runtime_operation(&ctx, &op)?;
            let plan = super::super::vm::call_runtime_hook(
                &vm,
                "runtimePlan",
                &[json!(ctx), json!(op)],
                deadline,
            )?;
            validate_runtime_plan(&cap, &ctx, &op, &plan)?;
            Ok(plan)
        })
        .await
        .map_err(join_failure)?
    }

    pub(super) async fn js_runtime_response(
        &self,
        ctx: &RuntimeContext,
        op: &RuntimeOperation,
        state: &Value,
        reply: &RpcReply,
    ) -> Result<RuntimeStep, RuntimeFailure> {
        let started = std::time::Instant::now();
        let vm = self.vm.clone();
        let cap = self.runtime_capability()?;
        let mut ctx = ctx.clone();
        if cap.host_mcp.is_none() {
            ctx.host_mcp = None;
        }
        if cap.turn_scoped_requests.is_empty() {
            ctx.stream_window = None;
        }
        let op = op.clone();
        let state = state.clone();
        let reply = reply.clone();
        let deadline = std::time::Instant::now() + RUNTIME_HOOK_DEADLINE;
        let queued = std::time::Instant::now();
        crate::js_runtime::spawn_blocking(move || {
            let executing = std::time::Instant::now();
            validate_runtime_operation(&ctx, &op)?;
            validate_runtime_state(&state)?;
            let reply = if matches!(op, RuntimeOperation::ReadHistory { .. }) {
                prepare_history_reply(&state, reply)
            } else { reply };
            validate_runtime_reply(&reply)?;
            log::debug!(
                "[runtime-hook] tab={} operation={} hook=runtimeResponse caller_us={} queue_us={} preparation_us={}",
                ctx.tab_id, op.kind(), queued.duration_since(started).as_micros(),
                executing.duration_since(queued).as_micros(), executing.elapsed().as_micros()
            );
            let step = super::super::vm::call_runtime_hook(
                &vm,
                "runtimeResponse",
                &[json!(ctx), json!(op), state, json!(reply)],
                deadline,
            )?;
            validate_runtime_step(&cap, &ctx, &op, &reply, &step)?;
            Ok(step)
        })
        .await
        .map_err(join_failure)?
    }

    pub(super) async fn js_runtime_reply_ends_turn(
        &self,
        ctx: &RuntimeContext,
        op: &RuntimeOperation,
        state: &Value,
        reply: &RpcReply,
        through_sequence: u64,
    ) -> Result<bool, RuntimeFailure> {
        if !super::super::vm::has_method(&self.vm, "runtimeReplyEndsTurn") {
            return Ok(false);
        }
        let vm = self.vm.clone();
        let cap = self.runtime_capability()?;
        let mut ctx = ctx.clone();
        if cap.host_mcp.is_none() {
            ctx.host_mcp = None;
        }
        if cap.turn_scoped_requests.is_empty() {
            ctx.stream_window = None;
        }
        let (op, state, reply) = (op.clone(), state.clone(), reply.clone());
        let deadline = std::time::Instant::now() + RUNTIME_HOOK_DEADLINE;
        crate::js_runtime::spawn_blocking(move || {
            validate_runtime_operation(&ctx, &op)?;
            validate_runtime_state(&state)?;
            validate_runtime_reply(&reply)?;
            super::super::vm::call_runtime_hook(
                &vm,
                "runtimeReplyEndsTurn",
                &[
                    json!(ctx),
                    json!(op),
                    state,
                    json!(reply),
                    json!(through_sequence),
                ],
                deadline,
            )
        })
        .await
        .map_err(join_failure)?
    }

    pub(super) async fn js_runtime_reduce(
        &self,
        ctx: &RuntimeContext,
        state: &Value,
        frames: &[RuntimeFrame],
    ) -> Result<RuntimeReduction, RuntimeFailure> {
        let vm = self.vm.clone();
        let cap = self.runtime_capability()?;
        let mut ctx = ctx.clone();
        if cap.host_mcp.is_none() {
            ctx.host_mcp = None;
        }
        if cap.turn_scoped_requests.is_empty() {
            ctx.stream_window = None;
        }
        let state = state.clone();
        let frames = frames.to_vec();
        let deadline = std::time::Instant::now() + RUNTIME_HOOK_DEADLINE;
        crate::js_runtime::spawn_blocking(move || {
            validate_runtime_context(&ctx)?;
            if ctx
                .stream_window
                .as_ref()
                .is_some_and(|window| window.frame_sequences.len() != frames.len())
            {
                return Err(RuntimeFailure::new(
                    RuntimeFailureCode::InvalidSchema,
                    "Runtime stream sequences do not match frames",
                ));
            }
            validate_runtime_state(&state)?;
            validate_runtime_frames(&cap, &frames)?;
            let reduction = super::super::vm::call_runtime_hook(
                &vm,
                "runtimeReduce",
                &[json!(ctx), state, json!(frames)],
                deadline,
            )?;
            validate_runtime_reduction(&ctx, &reduction)?;
            Ok(reduction)
        })
        .await
        .map_err(join_failure)?
    }

    fn runtime_capability(&self) -> Result<AgentRuntimeCapability, RuntimeFailure> {
        self.manifest
            .validate_agent_runtime()
            .map_err(|e| RuntimeFailure::new(RuntimeFailureCode::InvalidSchema, e.to_string()))?;
        self.manifest
            .capabilities
            .agent_runtime
            .clone()
            .ok_or_else(|| {
                RuntimeFailure::new(RuntimeFailureCode::Unsupported, "agentRuntime not declared")
            })
    }
}

fn join_failure(error: tokio::task::JoinError) -> RuntimeFailure {
    RuntimeFailure::new(
        RuntimeFailureCode::HookFailed,
        format!("runtime executor failed: {error}"),
    )
}

#[cfg(test)]
mod tests;
