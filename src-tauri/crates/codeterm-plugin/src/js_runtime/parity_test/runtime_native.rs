use crate::agent_runtime::*;
use crate::provider::AgentProvider;
use codeterm_types::agent::chat_types::ChatMsg;
use serde_json::{json, Value};
use std::path::PathBuf;

pub(super) struct NativeRuntime(pub AgentRuntimeCapability);

#[async_trait::async_trait]
impl AgentProvider for NativeRuntime {
    fn id(&self) -> &str {
        "echo-runtime"
    }
    fn display_name(&self) -> &str {
        "Fixture"
    }
    fn build_launch_command(&self, _: &crate::provider::AgentLaunchParams) -> String {
        String::new()
    }
    fn readiness_strategy(&self) -> crate::provider::ReadinessStrategy {
        crate::provider::ReadinessStrategy::PollShellPrompt {
            timeout: std::time::Duration::from_secs(1),
        }
    }
    fn task_delivery(&self) -> crate::provider::TaskDelivery {
        crate::provider::TaskDelivery::PtyInput
    }
    fn detect_from_title(&self, _: &str) -> bool {
        false
    }
    fn detect_session_id(
        &self,
        _: &str,
        _: &[String],
        _: Option<std::time::Duration>,
    ) -> Option<String> {
        None
    }
    fn detect_from_output(&self, _: &str) -> bool {
        false
    }
    fn session_file_path(&self, _: &str, _: &str) -> Option<PathBuf> {
        None
    }
    fn build_resume_command(&self, _: &str, _: bool) -> Option<String> {
        None
    }
    fn agent_runtime(&self) -> Option<AgentRuntimeCapability> {
        Some(self.0.clone())
    }

    fn runtime_stored_history_available(&self, _: &str, session: &str) -> bool {
        self.0.stored_history && session != "reference-session"
    }

    fn runtime_stored_history(&self, session: &str, records: &str) -> Result<Vec<ChatMsg>, String> {
        if !self.0.stored_history {
            return Err("unsupported".into());
        }
        let value: Value = serde_json::from_str(records).map_err(|error| error.to_string())?;
        if value["session"].as_str() != Some(session) {
            return Err("foreign session".into());
        }
        serde_json::from_value(value["messages"].clone()).map_err(|error| error.to_string())
    }

    async fn runtime_plan(
        &self,
        ctx: &RuntimeContext,
        op: &RuntimeOperation,
    ) -> Result<RuntimePlan, RuntimeFailure> {
        validate_runtime_operation(ctx, op)?;
        let action = match op {
            _ if ctx.provider_settings["localResume"] == true => RuntimeAction::Local,
            RuntimeOperation::Control { action, value, .. } if action == "refuse" => {
                RuntimeAction::Refused {
                    reason: value.as_str().unwrap_or_default().into(),
                }
            }
            RuntimeOperation::ForkThread {
                source_thread_id, ..
            } => RuntimeAction::Request {
                call: RpcCall {
                    target: None,
                    method: "thread/turns/list".into(),
                    params: json!({
                        "threadId":source_thread_id,
                        "itemsView":"notLoaded",
                        "sortDirection":"asc",
                        "limit":8
                    }),
                },
            },
            RuntimeOperation::BackgroundProcesses { thread_id, .. } => RuntimeAction::Request {
                call: RpcCall {
                    target: Some(RuntimeCallTarget {
                        thread_id: thread_id.clone(),
                        turn_id: None,
                    }),
                    method: op.kind().into(),
                    params: json!(op),
                },
            },
            RuntimeOperation::AnswerQuestion { answers, .. } => RuntimeAction::QuestionAnswer {
                input: TurnInput {
                    text: answers
                        .iter()
                        .flat_map(|answer| answer.values.iter().cloned())
                        .collect::<Vec<_>>()
                        .join("\n"),
                    attachments: vec![],
                },
            },
            RuntimeOperation::Interrupt {
                thread_id,
                active_turn_id,
            } => RuntimeAction::Request {
                call: RpcCall {
                    target: Some(RuntimeCallTarget {
                        thread_id: thread_id.clone(),
                        turn_id: active_turn_id.clone(),
                    }),
                    method: op.kind().into(),
                    params: json!(op),
                },
            },
            RuntimeOperation::Answer { request_id, answer } => RuntimeAction::Reply {
                request_id: request_id.clone(),
                result: RpcReply::Success {
                    value: json!(answer),
                },
            },
            _ => RuntimeAction::Request {
                call: RpcCall {
                    target: None,
                    method: op.kind().into(),
                    params: json!(op),
                },
            },
        };
        let state = match op {
            RuntimeOperation::ForkThread {
                source_thread_id,
                turn_id,
            } => json!({
                "stage":"threadHistoryTurns",
                "action":"fork",
                "sourceThreadId":source_thread_id,
                "turnId":turn_id,
                "cursor":null,
                "targetFound":false
            }),
            _ => Value::Null,
        };
        let plan = RuntimePlan { action, state };
        validate_runtime_plan(&self.0, ctx, op, &plan)?;
        Ok(plan)
    }

    async fn runtime_response(
        &self,
        ctx: &RuntimeContext,
        op: &RuntimeOperation,
        state: &Value,
        reply: &RpcReply,
    ) -> Result<RuntimeStep, RuntimeFailure> {
        validate_runtime_operation(ctx, op)?;
        validate_runtime_state(state)?;
        if let (
            RuntimeOperation::ForkThread {
                source_thread_id,
                turn_id,
            },
            RpcReply::Success { value },
        ) = (op, reply)
        {
            let state_matches =
                state["sourceThreadId"] == *source_thread_id && state["turnId"] == *turn_id;
            let step = match state["stage"].as_str() {
                Some("threadHistoryTurns") if state_matches => {
                    let found = value["data"].as_array().is_some_and(|turns| {
                        turns.len() <= 8
                            && turns.iter().all(|turn| {
                                turn["id"]
                                    .as_str()
                                    .is_some_and(|id| !id.is_empty() && id.len() <= 4096)
                            })
                            && turns.iter().any(|turn| {
                                turn["id"].as_str() == Some(turn_id.as_str())
                                    && turn["status"] != "inProgress"
                            })
                    });
                    if !found {
                        return Ok(RuntimeStep::Refused {
                            reason: RuntimeFailure::new(
                                RuntimeFailureCode::ProviderRefused,
                                "selected turn unavailable",
                            ),
                            before_acceptance: true,
                        });
                    }
                    RuntimeStep::Continue {
                        plan: RuntimePlan {
                            action: RuntimeAction::Request {
                                call: RpcCall {
                                    target: None,
                                    method: "thread/fork".into(),
                                    params: json!({
                                        "threadId":source_thread_id,
                                        "lastTurnId":turn_id
                                    }),
                                },
                            },
                            state: json!({
                                "stage":"thread/fork",
                                "sourceThreadId":source_thread_id,
                                "turnId":turn_id
                            }),
                        },
                        before_acceptance: false,
                        history: None,
                    }
                }
                Some("thread/fork") if state_matches => {
                    let thread_id = value["thread"]["id"].as_str().unwrap_or_default();
                    if thread_id.is_empty() || thread_id == source_thread_id {
                        return Ok(RuntimeStep::Refused {
                            reason: RuntimeFailure::new(
                                RuntimeFailureCode::ProviderRefused,
                                "Forked thread identity unverified",
                            ),
                            before_acceptance: false,
                        });
                    }
                    RuntimeStep::Complete {
                        result: RuntimeResult::ThreadForked {
                            source_thread_id: source_thread_id.clone(),
                            thread_id: thread_id.into(),
                            turn_id: turn_id.clone(),
                        },
                        notification: None,
                        events: None,
                    }
                }
                _ => {
                    return Ok(RuntimeStep::Refused {
                        reason: RuntimeFailure::new(
                            RuntimeFailureCode::ProviderRefused,
                            "Fork did not reach its provider boundary",
                        ),
                        before_acceptance: false,
                    });
                }
            };
            validate_runtime_step(&self.0, ctx, op, reply, &step)?;
            return Ok(step);
        }
        let step = match reply {
            RpcReply::Error { error } => RuntimeStep::Refused {
                reason: RuntimeFailure::new(RuntimeFailureCode::ProviderRefused, &error.message),
                before_acceptance: true,
            },
            RpcReply::Success { value } => {
                let result = match op {
                    RuntimeOperation::BackgroundProcesses {
                        thread_id,
                        action: RuntimeBackgroundProcessAction::List { .. },
                    } => RuntimeResult::BackgroundProcesses {
                        thread_id: thread_id.clone(),
                        processes: serde_json::from_value(value["processes"].clone()).map_err(
                            |error| {
                                RuntimeFailure::new(
                                    RuntimeFailureCode::InvalidSchema,
                                    error.to_string(),
                                )
                            },
                        )?,
                        next_cursor: serde_json::from_value(
                            value.get("nextCursor").cloned().unwrap_or(Value::Null),
                        )
                        .map_err(|error| {
                            RuntimeFailure::new(
                                RuntimeFailureCode::InvalidSchema,
                                error.to_string(),
                            )
                        })?,
                    },
                    RuntimeOperation::BackgroundProcesses {
                        thread_id,
                        action: RuntimeBackgroundProcessAction::Terminate { process_id },
                    } => RuntimeResult::BackgroundProcessTermination {
                        thread_id: thread_id.clone(),
                        process_id: process_id.clone(),
                        acknowledged: value["acknowledged"] == true,
                    },
                    RuntimeOperation::Initialize => RuntimeResult::Initialized {
                        binary_version: value["binaryVersion"].as_str().map(str::to_string),
                        agent_name: value["agentName"].as_str().map(str::to_string),
                        mid_turn_input: value["midTurnInput"] == true,
                        mid_turn_reply: serde_json::from_value(value["midTurnReply"].clone())
                            .unwrap_or_default(),
                        session_capabilities: None,
                    },
                    RuntimeOperation::OpenThread { settings, .. } => RuntimeResult::ThreadLoaded {
                        thread_id: value["threadId"]
                            .as_str()
                            .ok_or_else(|| {
                                RuntimeFailure::new(
                                    RuntimeFailureCode::InvalidSchema,
                                    "missing thread",
                                )
                            })?
                            .into(),
                        settings: settings.clone(),
                    },
                    RuntimeOperation::ResumeThread {
                        thread_id,
                        settings,
                        ..
                    } => RuntimeResult::ThreadLoaded {
                        thread_id: thread_id.clone(),
                        settings: settings.clone(),
                    },
                    RuntimeOperation::ReadHistory { thread_id, .. } => RuntimeResult::HistoryPage {
                        thread_id: thread_id.clone(),
                        items: serde_json::from_value(value["items"].clone()).map_err(|e| {
                            RuntimeFailure::new(RuntimeFailureCode::InvalidSchema, e.to_string())
                        })?,
                        next_cursor: None,
                        open_items: Vec::new(),
                        questions: None,
                        order: None,
                    },
                    RuntimeOperation::SubmitTurn {
                        thread_id, send_id, ..
                    } => RuntimeResult::TurnAccepted {
                        thread_id: thread_id.clone(),
                        send_id: send_id.clone(),
                        turn_id: None,
                    },
                    RuntimeOperation::Control {
                        thread_id: Some(thread_id),
                        action,
                        ..
                    } if action == "goal" => RuntimeResult::Goal {
                        thread_id: thread_id.clone(),
                        intent: serde_json::from_value(value["intent"].clone()).map_err(
                            |error| {
                                RuntimeFailure::new(
                                    RuntimeFailureCode::InvalidSchema,
                                    error.to_string(),
                                )
                            },
                        )?,
                    },
                    RuntimeOperation::Control {
                        thread_id: Some(thread_id),
                        action,
                        ..
                    } if action == "mcp" => RuntimeResult::McpServers {
                        thread_id: thread_id.clone(),
                        available: value["available"].as_bool().unwrap_or(false),
                        reason: value["reason"].as_str().map(str::to_owned),
                        servers: serde_json::from_value(value["servers"].clone()).map_err(
                            |error| {
                                RuntimeFailure::new(
                                    RuntimeFailureCode::InvalidSchema,
                                    error.to_string(),
                                )
                            },
                        )?,
                        generation: value["generation"].as_u64().unwrap_or(0),
                    },
                    RuntimeOperation::Control {
                        thread_id: Some(source_thread_id),
                        action,
                        value: request,
                    } if action == "threadHistory" && request["action"] == "fork" => {
                        RuntimeResult::ThreadForked {
                            source_thread_id: source_thread_id.clone(),
                            thread_id: value["thread"]["id"].as_str().unwrap_or_default().into(),
                            turn_id: request["turnId"].as_str().unwrap_or_default().into(),
                        }
                    }
                    RuntimeOperation::Control { action, .. } if action == "redeemResetCredit" => {
                        RuntimeResult::ResetCreditConsumed {
                            outcome: serde_json::from_value(value["outcome"].clone()).map_err(
                                |error| {
                                    RuntimeFailure::new(
                                        RuntimeFailureCode::InvalidSchema,
                                        error.to_string(),
                                    )
                                },
                            )?,
                        }
                    }
                    _ => RuntimeResult::Done,
                };
                if value["more"] == true && matches!(op, RuntimeOperation::ReadHistory { .. }) {
                    RuntimeStep::Continue {
                        history: Some(result),
                        plan: RuntimePlan {
                            action: RuntimeAction::Request {
                                call: RpcCall {
                                    method: op.kind().into(),
                                    params: json!(op),
                                    target: None,
                                },
                            },
                            state: Value::Null,
                        },
                        before_acceptance: false,
                    }
                } else {
                    RuntimeStep::Complete {
                        result,
                        events: None,
                        notification: None,
                    }
                }
            }
        };
        validate_runtime_step(&self.0, ctx, op, reply, &step)?;
        Ok(step)
    }

    async fn runtime_reduce(
        &self,
        ctx: &RuntimeContext,
        state: &Value,
        frames: &[RuntimeFrame],
    ) -> Result<RuntimeReduction, RuntimeFailure> {
        validate_runtime_context(ctx)?;
        validate_runtime_state(state)?;
        validate_runtime_frames(&self.0, frames)?;
        let thread = ctx
            .thread_id
            .as_ref()
            .ok_or_else(|| RuntimeFailure::new(RuntimeFailureCode::BindingMismatch, "no thread"))?;
        let mut events = Vec::new();
        for frame in frames {
            let params = match frame {
                RuntimeFrame::Request { params, .. }
                | RuntimeFrame::Notification { params, .. } => params,
            };
            if let Some(event) = params.get("usageEvent") {
                events.push(serde_json::from_value(event.clone()).map_err(|error| {
                    RuntimeFailure::new(RuntimeFailureCode::InvalidSchema, error.to_string())
                })?);
                continue;
            }
            let item: ChatMsg = serde_json::from_value(params.clone()).map_err(|e| {
                RuntimeFailure::new(RuntimeFailureCode::InvalidSchema, e.to_string())
            })?;
            events.push(AgentRuntimeEvent::ChatItem {
                thread_id: thread.clone(),
                item,
            });
        }
        let reduction = RuntimeReduction {
            state: json!({"count":state["count"].as_u64().unwrap_or(0)+frames.len() as u64}),
            events,
        };
        validate_runtime_reduction(ctx, &reduction)?;
        Ok(reduction)
    }
}

pub(super) fn native_frame_baseline(state: &Value, frames: &[RuntimeFrame]) -> RuntimeReduction {
    let mapped: Vec<Value> = frames
        .iter()
        .map(|frame| match frame {
            RuntimeFrame::Notification { method, params } => {
                json!({"method":method,"params":params})
            }
            RuntimeFrame::Request {
                request_id,
                method,
                params,
            } => json!({"requestId":request_id,"method":method,"params":params}),
        })
        .collect();
    RuntimeReduction {
        state: json!({"count":state["count"].as_u64().unwrap_or(0)+frames.len() as u64,"frames":mapped}),
        events: Vec::new(),
    }
}
