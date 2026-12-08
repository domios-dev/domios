use codeterm_team_package::{ModelPreference, RoleKind, RoleStart, SpecializationProfile};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// The package a registration is pinned to; a role never moves to another version.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
pub struct PinnedPackage {
    pub name: String,
    pub version: String,
}

/// A role file the registration hands its role, with the description it carries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RoleFileRef {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
}

/// One owner-visible audit record of a Team role specialization revision.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct SpecializationRevisionRecord {
    pub revision: u64,
    pub updated_at: u64,
    pub updated_by: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<String>,
    pub diff: String,
    pub previous_digest: String,
    pub new_digest: String,
}

/// Persisted specialization binding for one Team role; never grants or broadens authority.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RoleSpecializationBinding {
    pub harness: String,
    pub profile_id: String,
    pub source: String,
    pub revision: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub profile_data: Option<SpecializationProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub updated_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub updated_by: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history: Vec<SpecializationRevisionRecord>,
}

/// One role registered for a Team. Immutable once stored; it never spawns an agent and
/// grants nothing: the host decides authority from `kind` and `name` alone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct RoleRegistration {
    pub team_id: String,
    pub kind: RoleKind,
    /// The role name, the key in the package's `roles`.
    pub name: String,
    /// Shown as the tab's role label: the manager display name or the worker name.
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub description: Option<String>,
    pub start: RoleStart,
    pub package: PinnedPackage,
    pub instructions: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub model: Option<ModelPreference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reasoning: Option<String>,
    /// The preview consent decision this registration was accepted under.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub consent_decision_id: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<RoleFileRef>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skills: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub specialization: Option<RoleSpecializationBinding>,
    /// The package's `planning`; `false` keeps the Team's managers off plans and tasks.
    #[serde(
        default = "planning_enabled_default",
        skip_serializing_if = "is_planning_enabled"
    )]
    #[ts(as = "Option<bool>", optional)]
    pub planning_enabled: bool,
    pub registered_at: u64,
}

fn planning_enabled_default() -> bool {
    true
}

fn is_planning_enabled(enabled: &bool) -> bool {
    *enabled
}

/// A Team plans unless one of its registrations came from a package with `planning: false`.
pub fn team_planning_enabled(team: &[RoleRegistration]) -> bool {
    team.iter()
        .all(|registration| registration.planning_enabled)
}

impl RoleRegistration {
    pub fn is_manager(&self) -> bool {
        self.kind == RoleKind::Manager
    }

    pub fn is_worker(&self) -> bool {
        self.kind == RoleKind::Worker
    }

    /// A manager registered under one of the spec's built-in manager names.
    pub fn is_builtin_manager(&self) -> bool {
        self.is_manager() && codeterm_team_package::is_builtin_manager(&self.name)
    }

    /// Whether this registration names `name` as a role of `kind`.
    pub fn names(&self, kind: RoleKind, name: &str) -> bool {
        self.kind == kind && self.name == name
    }

    /// Two registrations of one role are the same when everything but the clock agrees.
    pub fn same_content(&self, other: &Self) -> bool {
        Self {
            registered_at: 0,
            ..self.clone()
        } == Self {
            registered_at: 0,
            ..other.clone()
        }
    }
}

/// How a registration request settled against what the Team already holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum RoleRegistrationOutcome {
    Created,
    AlreadyPresent,
    /// The role is pinned to another package version or content and stays as it was.
    Pinned,
}

/// Where a resolved role's text came from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case", tag = "source")]
pub enum RoleProvenance {
    Builtin { package: PinnedPackage },
    Team { package: PinnedPackage },
}
