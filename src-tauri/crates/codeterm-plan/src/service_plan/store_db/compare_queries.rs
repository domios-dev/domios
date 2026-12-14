use super::read_projections::record_query;
use super::{db_error, json_error, PlanDatabase};
use crate::service_plan::PlanError;
use rusqlite::OptionalExtension;
use serde::Deserialize;
use std::collections::BTreeMap;

#[derive(Debug, Clone)]
pub struct CompareTaskProjection {
    pub task_id: String,
    pub tags: Vec<String>,
    pub section_ids: Vec<String>,
    pub attempts: Vec<CompareAttemptProjection>,
}

#[derive(Debug, Clone)]
pub struct CompareAttemptProjection {
    pub executor_tab_id: String,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub session_model: Option<String>,
    pub reasoning_effort: Option<String>,
    pub actual_reasoning_effort: Option<String>,
    pub role: Option<String>,
    pub assigned_at: Option<u64>,
    pub closed_at: Option<u64>,
    pub reported_at: Option<u64>,
}

#[derive(Deserialize)]
struct TaskJson {
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    section_ids: Vec<String>,
}

#[derive(Deserialize)]
struct AttemptJson {
    #[serde(default)]
    executor_tab_id: String,
    provider: Option<String>,
    model: Option<String>,
    session_model: Option<String>,
    reasoning_effort: Option<String>,
    actual_reasoning_effort: Option<String>,
    role: Option<String>,
    assigned_at: Option<u64>,
    closed_at: Option<u64>,
    reported_at: Option<u64>,
}

impl PlanDatabase {
    pub(in crate::service_plan) fn compare_plan_projection(
        &self,
        plan_id: &str,
    ) -> Result<Vec<CompareTaskProjection>, PlanError> {
        let connection = self.connection.lock();
        record_query();
        let exists: Option<i64> = connection
            .query_row("SELECT 1 FROM plans WHERE id = ?1", [plan_id], |row| {
                row.get(0)
            })
            .optional()
            .map_err(db_error)?;
        if exists.is_none() {
            return Err(PlanError::NotFound);
        }
        record_query();
        let mut task_statement = connection
            .prepare_cached(
                "SELECT task_id, row_json FROM plan_tasks WHERE plan_id = ?1 ORDER BY position, task_id",
            )
            .map_err(db_error)?;
        let task_rows = task_statement
            .query_map([plan_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(db_error)?;
        let mut tasks = BTreeMap::new();
        for row in task_rows {
            let (task_id, document) = row.map_err(db_error)?;
            let parsed: TaskJson = serde_json::from_str(&document).map_err(json_error)?;
            tasks.insert(
                task_id.clone(),
                CompareTaskProjection {
                    task_id,
                    tags: parsed.tags,
                    section_ids: parsed.section_ids,
                    attempts: Vec::new(),
                },
            );
        }
        record_query();
        let mut attempt_statement = connection
            .prepare_cached(
                "SELECT task_id, row_json FROM plan_task_attempts WHERE plan_id = ?1 ORDER BY task_id, position",
            )
            .map_err(db_error)?;
        let attempt_rows = attempt_statement
            .query_map([plan_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(db_error)?;
        for row in attempt_rows {
            let (task_id, document) = row.map_err(db_error)?;
            let parsed: AttemptJson = serde_json::from_str(&document).map_err(json_error)?;
            if let Some(task) = tasks.get_mut(&task_id) {
                task.attempts.push(CompareAttemptProjection {
                    executor_tab_id: parsed.executor_tab_id,
                    provider: parsed.provider,
                    model: parsed.model,
                    session_model: parsed.session_model,
                    reasoning_effort: parsed.reasoning_effort,
                    actual_reasoning_effort: parsed.actual_reasoning_effort,
                    role: parsed.role,
                    assigned_at: parsed.assigned_at,
                    closed_at: parsed.closed_at,
                    reported_at: parsed.reported_at,
                });
            }
        }
        Ok(tasks.into_values().collect())
    }
}
