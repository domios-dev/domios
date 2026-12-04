use super::*;
use crate::plan::{PlanMode, PlanStatus};

/// Lifecycle authority, checked against the current owner before protection is bypassed.
pub enum CronOwnerGone {
    Plan(String),
    Team(String),
}

fn orphan(status: Option<(&PlanStatus, &PlanMode)>, team_exists: bool) -> bool {
    status.is_none_or(|(status, mode)| {
        *status == PlanStatus::Archived || *mode == PlanMode::Complete || !team_exists
    })
}

impl ServiceContext {
    pub fn curator_cron_orphan(&self, job: &CronJob) -> Result<bool, String> {
        let Some(plan_id) = job.name.strip_prefix("curator:") else {
            return Ok(false);
        };
        let read = match self.plan_store.curator_schedule_projection(plan_id) {
            Ok(read) => read,
            Err(crate::service::plan::PlanError::NotFound) => return Ok(orphan(None, false)),
            Err(error) => return Err(error.to_string()),
        };
        let plan = read.metadata();
        let exists = plan.team_id.as_deref().is_some_and(|team| {
            job.team_id.as_deref() == Some(team) && self.mux.read().get_team(team).is_some()
        });
        Ok(orphan(Some((&plan.status, &plan.mode)), exists))
    }

    pub fn cron_list_json(
        &self,
        cron: &CronState,
        workspace: Option<&str>,
    ) -> Result<serde_json::Value, String> {
        let jobs = self.cron_list(cron, workspace)?;
        let mut rows = serde_json::to_value(&jobs).map_err(|error| error.to_string())?;
        if let Some(rows) = rows.as_array_mut() {
            for (row, job) in rows.iter_mut().zip(&jobs) {
                if let Some(plan_id) = job.name.strip_prefix("curator:") {
                    let team_name = job.team_id.as_deref().and_then(|id| {
                        self.mux
                            .read()
                            .get_team(id)
                            .and_then(|team| team.name.clone())
                    });
                    let plan_name = self.plan_store.plan_title(plan_id);
                    row["curator_team_name"] = serde_json::json!(team_name);
                    row["curator_plan_name"] = serde_json::json!(plan_name);
                }
            }
        }
        Ok(rows)
    }

    pub fn delete_owned_cron(
        &self,
        cron: &CronState,
        wake: &CronWake,
        id: &str,
        owner: CronOwnerGone,
    ) -> Result<(), String> {
        self.cron_delete_inner(cron, wake, id, false, Some(&owner))
    }

    pub(super) fn validate_cron_owner(
        &self,
        cron: &CronState,
        id: &str,
        owner: &CronOwnerGone,
    ) -> Result<(), String> {
        let job = cron
            .lock()
            .get(id)
            .cloned()
            .ok_or_else(|| format!("Cron job not found: {id}"))?;
        match owner {
            CronOwnerGone::Plan(plan)
                if job.name == format!("curator:{plan}") && self.curator_cron_orphan(&job)? =>
            {
                Ok(())
            }
            CronOwnerGone::Team(team)
                if job.team_id.as_deref() == Some(team.as_str())
                    && self.mux.read().get_team(team).is_none() =>
            {
                Ok(())
            }
            _ => Err("Cron owner is still live or does not own this job".into()),
        }
    }

    pub fn remove_orphan_curator_crons(&self, plan_id: Option<&str>) -> Result<(), String> {
        let Some(cron) = self.try_ext::<CronState>() else {
            return Ok(());
        };
        let Some(wake) = self.try_ext::<CronWake>() else {
            return Ok(());
        };
        let jobs: Vec<_> = cron
            .lock()
            .list()
            .iter()
            .filter(|job| {
                job.name
                    .strip_prefix("curator:")
                    .is_some_and(|id| plan_id.is_none_or(|wanted| wanted == id))
            })
            .cloned()
            .collect();
        for job in jobs {
            if self.curator_cron_orphan(&job)? {
                let plan = job.name.strip_prefix("curator:").unwrap().to_string();
                self.delete_owned_cron(cron, wake, &job.id, CronOwnerGone::Plan(plan))?;
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
