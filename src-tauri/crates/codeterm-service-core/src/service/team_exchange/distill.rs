//! Bake: turns a live Team's registrations, its source package and its collected payload
//! into one package. The Team's roles are exactly its registrations, each with its kind and
//! full instructions; a role without a model stays without one, and the coordinator's
//! runbook joins the orchestrator.

use std::collections::{BTreeMap, BTreeSet};

use codeterm_team_package::contracts::TemplateDistillRequest;
use codeterm_team_package::{
    OrderedMap, Package, PackageFile, PackageLineage, PackageSecret, RoleSpecialization, TeamRole,
    ORCHESTRATOR,
};
use codeterm_types::team::role_registration::{PinnedPackage, RoleRegistration};

use crate::service::team_template_payload::domios_apps::{
    build_x_domios_extension, path_in_dir, set_extension, X_DOMIOS_KEY,
};
use crate::service::team_template_payload::{package_path, Collected};

pub const RUNBOOK_HEADING: &str = "## Runbook";

/// The package identity most of the Team's registrations are pinned to.
pub fn source_identity(registrations: &[RoleRegistration]) -> Option<PinnedPackage> {
    let mut counts: BTreeMap<(String, String), usize> = BTreeMap::new();
    for registration in registrations {
        *counts
            .entry((
                registration.package.name.clone(),
                registration.package.version.clone(),
            ))
            .or_default() += 1;
    }
    counts
        .into_iter()
        .max_by(|left, right| left.1.cmp(&right.1).then(right.0.cmp(&left.0)))
        .map(|((name, version), _)| PinnedPackage { name, version })
}

/// A registered role as the Team holds it; tools come from the source package's role, and
/// only files inside the Team's knowledge directory travel.
fn role_from(
    team_id: &str,
    registration: &RoleRegistration,
    base: &Package,
    files: &mut Vec<PackageFile>,
    entries: &mut BTreeMap<String, Vec<u8>>,
) -> TeamRole {
    let specialization = registration.specialization.as_ref().map(|binding| {
        let file = if binding.source == "team" {
            binding.profile_data.as_ref().and_then(|profile| {
                let mut json = serde_json::to_string_pretty(profile).ok()?;
                json.push('\n');
                let path = format!("specializations/{}.json", registration.name);
                if !files.iter().any(|existing| existing.path == path) {
                    files.push(PackageFile {
                        path: path.clone(),
                        description: Some(format!(
                            "Team specialization for role `{}`",
                            registration.name
                        )),
                        content: None,
                    });
                } else if let Some(existing) =
                    files.iter_mut().find(|existing| existing.path == path)
                {
                    existing.content = None;
                }
                entries.insert(path.clone(), json.into_bytes());
                Some(path)
            })
        } else {
            None
        };
        RoleSpecialization {
            harness: binding.harness.clone(),
            profile: binding.profile_id.clone(),
            source: binding.source.clone(),
            summary: binding.summary.clone(),
            file,
        }
    });
    TeamRole {
        kind: registration.kind,
        name: (registration.label != registration.name).then(|| registration.label.clone()),
        description: registration.description.clone(),
        start: Some(registration.start.clone()),
        model: registration.model.clone(),
        reasoning: registration.reasoning.clone(),
        specialization,
        skills: registration.skills.clone(),
        tools: base
            .document
            .role(&registration.name)
            .map(|role| role.tools.clone())
            .unwrap_or_default(),
        files: registration
            .files
            .iter()
            .filter_map(|file| package_path(team_id, &file.path))
            .collect(),
        instructions: Some(registration.instructions.clone()),
        instructions_file: None,
        extensions: OrderedMap::new(),
    }
}

/// A role taken from the source package, with its instructions inline.
fn inline_role(base: &Package, name: &str, role: &TeamRole) -> TeamRole {
    let mut role = role.clone();
    role.instructions = base.role_instructions(name).map(str::to_string);
    role.instructions_file = None;
    role
}

fn with_runbook(instructions: Option<String>, runbook: Option<&str>) -> Option<String> {
    let Some(runbook) = runbook.map(str::trim).filter(|text| !text.is_empty()) else {
        return instructions;
    };
    let base = instructions.unwrap_or_default();
    let base = base.trim_end();
    Some(if base.is_empty() {
        format!("{RUNBOOK_HEADING}\n\n{runbook}\n")
    } else {
        format!("{base}\n\n{RUNBOOK_HEADING}\n\n{runbook}\n")
    })
}

/// Bakes the package. `base` is the source package (or the builtin default when the Team
/// has none); `derived_from` is set only when the Team was started from a template.
pub fn bake(
    request: &TemplateDistillRequest,
    registrations: &[RoleRegistration],
    base: &Package,
    collected: Collected,
) -> Package {
    let team_id = request.team_id.as_str();
    let mut document = base.document.clone();
    document.name = request.name.clone();
    document.version = request.version.clone();
    document.description = request.description.clone();
    document.title = request.title.clone();
    document.license = request.license.clone();
    document.authors = request.authors.clone();
    document.links = None;
    document.when = request.when.clone();
    document.icon = None;
    document.derived_from = source_identity(registrations).map(|pinned| PackageLineage {
        name: pinned.name,
        version: pinned.version,
    });

    let mut files = collected.files;
    let mut entries = collected.entries;

    // A Team with no registrations is the base package as a whole.
    let mut roles = OrderedMap::new();
    if registrations.is_empty() {
        for (name, role) in base.document.roles() {
            roles.insert(name.to_string(), inline_role(base, name, role));
        }
    } else {
        for registration in registrations {
            roles.insert(
                registration.name.clone(),
                role_from(team_id, registration, base, &mut files, &mut entries),
            );
        }
    }
    if let Some(orchestrator) = roles.get_mut(ORCHESTRATOR) {
        orchestrator.instructions =
            with_runbook(orchestrator.instructions.take(), request.runbook.as_deref());
    }
    document.roles = roles;

    let mut occupied: BTreeSet<String> = files
        .iter()
        .map(|file| file.path.clone())
        .chain(entries.keys().cloned())
        .collect();
    let mut bundled_apps = Vec::with_capacity(collected.apps.len());
    for mut app in collected.apps {
        let mut dir = app.spec.dir.clone();
        let mut suffix = 2usize;
        while occupied
            .iter()
            .any(|path| path == &dir || path_in_dir(path, &dir))
        {
            dir = format!("apps/{}-{suffix}", app.spec.slug);
            suffix += 1;
        }
        app.spec.dir = dir;
        let description = Some(format!("Bundled Domios app: {}", app.spec.title));
        for (rel_path, bytes) in app.files {
            let pkg_path = format!("{}/{rel_path}", app.spec.dir);
            if occupied.insert(pkg_path.clone()) {
                files.push(PackageFile {
                    path: pkg_path.clone(),
                    description: description.clone(),
                    content: None,
                });
                entries.insert(pkg_path, bytes);
            }
        }
        for secret_name in app.secret_env_asks {
            if document
                .secrets
                .iter()
                .all(|secret| secret.name != secret_name)
            {
                document.secrets.push(PackageSecret {
                    name: secret_name,
                    purpose: format!(
                        "Required by bundled app `{}`; bind your own value at start",
                        app.spec.slug
                    ),
                    required: None,
                });
            }
        }
        bundled_apps.push(app.spec);
    }

    let mut extensions = base.extensions.clone();
    let x_domios = build_x_domios_extension(extensions.get(X_DOMIOS_KEY), &bundled_apps);
    set_extension(&mut extensions, X_DOMIOS_KEY, x_domios);

    document.files = files;
    document.memory = collected.memory;
    document.skills = collected.skills;
    document.automation = collected.automation;
    Package {
        header: None,
        document,
        extensions,
        entries,
    }
}
