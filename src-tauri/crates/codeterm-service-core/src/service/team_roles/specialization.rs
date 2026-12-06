use codeterm_team_package::specialization::{
    is_harness, is_specialization_id, parse_specialization_source, validate_specialization_summary,
    SpecializationProfile,
};
use codeterm_team_package::{is_role_name, ORCHESTRATOR};
use codeterm_types::team::role_registration::{
    RoleSpecializationBinding, SpecializationRevisionRecord,
};
use serde::{Deserialize, Serialize};

use super::{sync, valid_team_id, StateFile, TeamRoleStore};

const MAX_REVISION_HISTORY: usize = 20;
const MAX_REASON_CHARS: usize = 240;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TeamSpecializationView {
    pub role: String,
    pub harness: String,
    pub profile: String,
    pub source: String,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TeamSpecializationsProjection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub managed_by: Option<TeamSpecializationView>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub roles: Vec<TeamSpecializationView>,
}

impl TeamSpecializationsProjection {
    pub fn is_empty(&self) -> bool {
        self.managed_by.is_none() && self.roles.is_empty()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TeamRoleSpecializationDetail {
    pub team_id: String,
    pub role: String,
    pub specialization: RoleSpecializationBinding,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpecializationRevisionRequest {
    pub harness: String,
    pub profile_id: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile_data: Option<SpecializationProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_revision: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpecializationRevisionResult {
    pub team_id: String,
    pub role: String,
    pub specialization: RoleSpecializationBinding,
    pub record: SpecializationRevisionRecord,
    pub takes_effect: &'static str,
}

#[derive(Serialize)]
struct SpecializationSnapshot<'a> {
    harness: &'a str,
    profile_id: &'a str,
    source: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    summary: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    profile_data: Option<&'a SpecializationProfile>,
}

fn snapshot_json(binding: &RoleSpecializationBinding) -> Result<String, String> {
    let snapshot = SpecializationSnapshot {
        harness: &binding.harness,
        profile_id: &binding.profile_id,
        source: &binding.source,
        summary: binding.summary.as_deref(),
        profile_data: binding.profile_data.as_ref(),
    };
    let mut text = serde_json::to_string_pretty(&snapshot).map_err(|error| error.to_string())?;
    text.push('\n');
    Ok(text)
}

pub(crate) fn validate_binding(binding: &RoleSpecializationBinding) -> Result<(), String> {
    if !is_harness(&binding.harness) {
        return Err(format!("`{}` is not a valid harness id", binding.harness));
    }
    if !is_specialization_id(&binding.profile_id) {
        return Err(format!(
            "`{}` is not a valid specialization profile id",
            binding.profile_id
        ));
    }
    if parse_specialization_source(&binding.source).is_none() {
        return Err(format!(
            "`{}` must be `bundled`, `team`, or `plugin:<plugin-id>`",
            binding.source
        ));
    }
    if binding.revision == 0 {
        return Err("specialization revision must be at least 1".into());
    }
    if let Some(summary) = &binding.summary {
        validate_specialization_summary(summary)?;
    }
    if let Some(profile) = &binding.profile_data {
        if binding.source != "team" {
            return Err("inline profile_data is only allowed when source is `team`".into());
        }
        profile.validate()?;
        if profile.id != binding.profile_id {
            return Err(format!(
                "profile_data.id `{}` does not match profile_id `{}`",
                profile.id, binding.profile_id
            ));
        }
        if profile.harness != binding.harness {
            return Err(format!(
                "profile_data.harness `{}` does not match harness `{}`",
                profile.harness, binding.harness
            ));
        }
    }
    Ok(())
}

fn view_of(role: &str, binding: &RoleSpecializationBinding) -> TeamSpecializationView {
    TeamSpecializationView {
        role: role.to_string(),
        harness: binding.harness.clone(),
        profile: binding.profile_id.clone(),
        source: binding.source.clone(),
        revision: binding.revision,
        summary: binding.summary.clone(),
        updated_at: binding.updated_at,
        updated_by: binding.updated_by.clone(),
    }
}

impl TeamRoleStore {
    pub fn specialization_projection(&self, team_id: &str) -> TeamSpecializationsProjection {
        if valid_team_id(team_id).is_err() {
            return TeamSpecializationsProjection::default();
        }
        let roles = self.effective(Some(team_id));
        let mut views = Vec::new();
        let mut managed_by = None;
        for registration in roles {
            let Some(binding) = &registration.specialization else {
                continue;
            };
            let view = view_of(&registration.name, binding);
            if registration.name == ORCHESTRATOR {
                managed_by = Some(view.clone());
            }
            views.push(view);
        }
        TeamSpecializationsProjection {
            managed_by,
            roles: views,
        }
    }

    pub fn role_specialization(
        &self,
        team_id: &str,
        role: &str,
    ) -> Result<Option<RoleSpecializationBinding>, String> {
        valid_team_id(team_id)?;
        if !is_role_name(role) {
            return Err(format!("`{role}` is not a role name"));
        }
        let roles = self.effective(Some(team_id));
        let registration = roles
            .into_iter()
            .find(|item| item.name == role)
            .ok_or_else(|| format!("Role `{role}` is not registered on Team `{team_id}`"))?;
        Ok(registration.specialization)
    }

    pub fn revise_specialization(
        &self,
        team_id: &str,
        role: &str,
        request: SpecializationRevisionRequest,
        updated_by: &str,
        updated_at: u64,
    ) -> Result<SpecializationRevisionResult, String> {
        valid_team_id(team_id)?;
        if !is_role_name(role) {
            return Err(format!("`{role}` is not a role name"));
        }
        let updated_by = updated_by.trim();
        if updated_by.is_empty() {
            return Err("specialization revision requires an attributed caller".into());
        }
        let reason = match request.reason {
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty()
                    || trimmed.chars().count() > MAX_REASON_CHARS
                    || trimmed.chars().any(char::is_control)
                {
                    return Err(format!(
                        "specialization revision reason must be 1..={MAX_REASON_CHARS} non-control characters"
                    ));
                }
                Some(trimmed.to_string())
            }
            None => None,
        };
        let summary = request
            .summary
            .or_else(|| {
                request
                    .profile_data
                    .as_ref()
                    .and_then(|profile| profile.summary.clone())
            })
            .map(|text| text.trim().to_string());

        let file = self.file(team_id)?;
        let mut cache = self.cache.lock();
        let mut roles = match cache.get(team_id) {
            Some(cached) => cached.clone(),
            None => self.load(team_id),
        };
        if roles.is_empty() {
            roles = crate::service::builtin_roles::default_registrations(team_id);
        }
        let target = roles
            .iter_mut()
            .find(|item| item.name == role)
            .ok_or_else(|| format!("Role `{role}` is not registered on Team `{team_id}`"))?;

        let current_rev = target
            .specialization
            .as_ref()
            .map_or(0, |binding| binding.revision);
        if let Some(expected) = request.expected_revision {
            if expected != current_rev {
                return Err(format!(
                    "Specialization revision conflict for `{role}`: expected {expected}, current is {current_rev}"
                ));
            }
        }
        let next_rev = current_rev
            .checked_add(1)
            .ok_or_else(|| "specialization revision overflow".to_string())?;

        let before_text = match &target.specialization {
            Some(existing) => snapshot_json(existing)?,
            None => String::new(),
        };
        let previous_digest = sync::hash(&before_text);
        let mut history = target
            .specialization
            .as_ref()
            .map(|existing| existing.history.clone())
            .unwrap_or_default();

        let mut candidate = RoleSpecializationBinding {
            harness: request.harness,
            profile_id: request.profile_id,
            source: request.source,
            revision: next_rev,
            summary,
            profile_data: request.profile_data,
            updated_at: Some(updated_at),
            updated_by: Some(updated_by.to_string()),
            history: Vec::new(),
        };
        validate_binding(&candidate)?;

        let after_text = snapshot_json(&candidate)?;
        let new_digest = sync::hash(&after_text);
        if target.specialization.is_some() && previous_digest == new_digest {
            return Err("Specialization already matches the requested definition".into());
        }

        let diff = sync::unified_diff(
            &before_text,
            &after_text,
            &format!("rev-{current_rev}"),
            &format!("rev-{next_rev}"),
        );
        let record = SpecializationRevisionRecord {
            revision: next_rev,
            updated_at,
            updated_by: updated_by.to_string(),
            reason,
            diff,
            previous_digest,
            new_digest,
        };
        history.push(record.clone());
        if history.len() > MAX_REVISION_HISTORY {
            let drop_count = history.len() - MAX_REVISION_HISTORY;
            history.drain(0..drop_count);
        }
        candidate.history = history;

        let audit_path = self
            .root
            .join(team_id)
            .join(format!("specialization-revisions-{role}.json"));
        let audit_file = StateFile::new(audit_path);
        let audit_payload = serde_json::json!({
            "team_id": team_id,
            "role": role,
            "revision": next_rev,
            "harness": candidate.harness,
            "profile_id": candidate.profile_id,
            "source": candidate.source,
            "summary": candidate.summary,
            "history": candidate.history,
        });
        audit_file.save(
            &serde_json::to_string_pretty(&audit_payload).map_err(|error| error.to_string())?,
        )?;

        target.specialization = Some(candidate.clone());
        let text = serde_json::to_string_pretty(&roles).map_err(|error| error.to_string())?;
        file.save(&text)?;
        cache.insert(team_id.to_string(), roles);

        Ok(SpecializationRevisionResult {
            team_id: team_id.to_string(),
            role: role.to_string(),
            specialization: candidate,
            record,
            takes_effect: "Next fresh session; running sessions keep their current specialization",
        })
    }
}

#[cfg(test)]
mod tests;
