//! The privacy projection every export applies. It rewrites only private bindings
//! (personal paths, machine names, secret values) and keeps the surrounding prose, unlike
//! the desk sanitizer's same-size filler. Secret detection is `codeterm_util::redact`.

use std::collections::BTreeSet;
use std::sync::OnceLock;

use codeterm_team_package::contracts::ScrubReport;
use codeterm_team_package::{
    ExtensionValue, OrderedMap, Package, PackageAutomation, PackageInput, PackageSecret,
    PackageSkill,
};
use regex::Regex;

use crate::service::team_template_payload::domios_apps;

pub const WORKSPACE: &str = "{workspace}";
pub const MACHINE: &str = "{machine}";
/// Opens `[secret NAME]`, the text a removed value leaves; it is never interpolated.
const SECRET_PLACEHOLDER: &str = "[secret";

/// The private bindings of the exporting machine.
#[derive(Debug, Clone, Default)]
pub struct ScrubContext {
    /// Workspace folders and the home folder; any path under them becomes `{workspace}`.
    pub personal_roots: Vec<String>,
    /// Machine names to remove, such as this machine's host name.
    pub machines: Vec<String>,
}

impl ScrubContext {
    /// The exporting machine: its workspaces and home folder, plus its host name when the
    /// texts came from a live Team (a template's own prose never names this machine).
    pub fn local(workspace_roots: Vec<String>, live_team: bool) -> Self {
        let mut personal_roots = workspace_roots;
        if let Some(home) = dirs::home_dir() {
            personal_roots.push(home.display().to_string());
        }
        let mut machines = Vec::new();
        if live_team {
            if let Ok(name) = hostname::get() {
                machines.push(name.to_string_lossy().into_owned());
            }
        }
        Self {
            personal_roots,
            machines,
        }
    }
}

fn assignment() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(r#"\b([A-Z][A-Z0-9_]{2,})(\s*[:=]\s*)(["']?)([^\s"'\[{<$][^\s"']{3,})"#)
            .expect("assignment pattern")
    })
}

fn long_token() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| Regex::new(r"\S{20,}").expect("token pattern"))
}

/// True when `redact` treats a variable of this name as a secret.
fn secret_name(name: &str) -> bool {
    let probe = format!("{name}=withheld");
    codeterm_util::redact::text(&probe) != probe
}

fn path_variants(root: &str) -> Vec<String> {
    let trimmed = root.trim_end_matches(['/', '\\']);
    let forward = trimmed.replace('\\', "/");
    let backward = trimmed.replace('/', "\\");
    let mut variants = vec![trimmed.to_string(), forward, backward];
    variants.sort();
    variants.dedup();
    variants
}

pub struct Scrubber {
    roots: Vec<String>,
    machines: Vec<Regex>,
    secrets: BTreeSet<String>,
    pub report: ScrubReport,
    asks: Vec<PackageSecret>,
}

impl Scrubber {
    pub fn new(context: &ScrubContext) -> Self {
        let mut roots: Vec<String> = context
            .personal_roots
            .iter()
            .flat_map(|root| path_variants(root))
            .filter(|root| root.len() >= 4 && root.contains(['/', '\\']))
            .collect();
        roots.sort_by(|left, right| right.len().cmp(&left.len()).then(left.cmp(right)));
        roots.dedup();
        let mut names: Vec<&str> = context
            .machines
            .iter()
            .map(|name| name.trim())
            .filter(|name| name.len() >= 3)
            .collect();
        names.sort_by(|left, right| right.len().cmp(&left.len()).then(left.cmp(right)));
        names.dedup();
        let machines = names
            .into_iter()
            .filter_map(|name| Regex::new(&format!(r"(?i)\b{}\b", regex::escape(name))).ok())
            .collect();
        Self {
            roots,
            machines,
            secrets: BTreeSet::new(),
            report: ScrubReport::default(),
            asks: Vec::new(),
        }
    }

    /// Rewrites the private bindings in one text; `at` names where it was found.
    pub fn text(&mut self, input: &str, at: &str) -> String {
        let mut value = input.to_string();
        for root in &self.roots {
            let count = value.matches(root.as_str()).count();
            if count > 0 {
                value = value.replace(root.as_str(), WORKSPACE);
                self.report.paths_generalized += count as u32;
            }
        }
        for pattern in &self.machines {
            let count = pattern.find_iter(&value).count();
            if count > 0 {
                value = pattern.replace_all(&value, MACHINE).into_owned();
                self.report.machines_removed += count as u32;
            }
        }
        let mut found = Vec::new();
        value = assignment()
            .replace_all(&value, |captures: &regex::Captures<'_>| {
                let name = &captures[1];
                if !secret_name(name) {
                    return captures[0].to_string();
                }
                found.push(name.to_string());
                format!(
                    "{name}{}{}{SECRET_PLACEHOLDER} {name}]{}",
                    &captures[2], &captures[3], &captures[3]
                )
            })
            .into_owned();
        for name in found {
            self.report.secret_values_removed += 1;
            self.ask(&name, at);
        }
        let mut redacted = 0u32;
        value = long_token()
            .replace_all(&value, |captures: &regex::Captures<'_>| {
                let token = &captures[0];
                if token.contains(SECRET_PLACEHOLDER) {
                    return token.to_string();
                }
                let clean = codeterm_util::redact::text(token);
                if clean != token {
                    redacted += 1;
                }
                clean
            })
            .into_owned();
        self.report.secret_values_removed += redacted;
        value
    }

    fn ask(&mut self, name: &str, at: &str) {
        if self.secrets.insert(name.to_string()) {
            self.report.secret_names.push(name.to_string());
            self.asks.push(PackageSecret {
                name: name.to_string(),
                purpose: format!("Found in {at}; bind your own value at start"),
                required: None,
            });
        }
    }

    fn option(&mut self, value: &mut Option<String>, at: &str) {
        if let Some(text) = value.as_mut() {
            *text = self.text(text, at);
        }
    }

    /// Adds the secret asks found so far to `package`, keeping names it already declares.
    fn finish(&mut self, package: &mut Package) {
        for ask in self.asks.drain(..) {
            if package
                .document
                .secrets
                .iter()
                .all(|secret| secret.name != ask.name)
            {
                self.report.secret_asks_added += 1;
                package.document.secrets.push(ask);
            }
        }
        for secret in &package.document.secrets {
            if !self.report.secret_names.contains(&secret.name) {
                self.report.secret_names.push(secret.name.clone());
            }
        }
        self.report.secret_names.sort();
    }
}

/// One real secret detected inside a bundled app file or package extension.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppSecretFinding {
    pub location: String,
    pub kind: &'static str,
}

fn private_key_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----").expect("private key pattern")
    })
}

fn credential_prefix_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(concat!(
            r"\b(?:",
            r"sk-(?:proj|ant|live|test|svcacct)-[A-Za-z0-9_-]{8,}",
            r"|sk-[A-Za-z0-9]{20,}",
            r"|gh[pousr]_[A-Za-z0-9]{20,}",
            r"|github_pat_[A-Za-z0-9_]{20,}",
            r"|(?:AKIA|ASIA)[0-9A-Z]{16}\b",
            r"|xox[baprs]-[0-9A-Za-z-]{10,}",
            r"|AI",
            r"za[0-9A-Za-z_-]{35}\b",
            r"|glpat-[A-Za-z0-9_-]{20,}",
            r"|npm_[A-Za-z0-9]{20,}",
            r"|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}",
            r")",
        ))
        .expect("credential prefix pattern")
    })
}

fn high_confidence_assignment_pattern() -> &'static Regex {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    PATTERN.get_or_init(|| {
        Regex::new(
            r#"\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|AWS_SECRET_ACCESS_KEY|GITHUB_TOKEN|STRIPE_SECRET_KEY|STRIPE_API_KEY|PRIVATE_KEY|API_SECRET|CLIENT_SECRET)\s*[:=]\s*["']([^"'\s]{12,})["']"#,
        )
        .expect("high confidence assignment pattern")
    })
}

fn is_placeholder_secret_value(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.starts_with("[secret")
        || lower.starts_with('$')
        || lower.starts_with('{')
        || lower.starts_with('<')
        || lower.starts_with("process.env")
        || lower.starts_with("your-")
        || lower.starts_with("your_")
        || lower.starts_with("example")
        || lower.starts_with("changeme")
        || lower.starts_with("placeholder")
        || lower.starts_with("dummy")
        || lower.starts_with("replace")
        || lower.chars().all(|c| c == 'x' || c == '*')
}

/// Focused secret-detection-only scan for source code, JSON lockfiles, and extension values.
/// Never rewrites content; returns a short label when a real credential pattern is found.
pub fn detect_app_secret(text: &str) -> Option<&'static str> {
    if private_key_pattern().is_match(text) {
        return Some("private key");
    }
    if credential_prefix_pattern().is_match(text) {
        return Some("credential token");
    }
    for captures in high_confidence_assignment_pattern().captures_iter(text) {
        let value = &captures[1];
        if !is_placeholder_secret_value(value) {
            return Some("hardcoded secret assignment");
        }
    }
    None
}

fn declared_app_dirs(package: &Package) -> Vec<String> {
    domios_apps::parse_x_domios_apps(&package.extensions)
        .unwrap_or_default()
        .into_iter()
        .map(|app| app.dir)
        .collect()
}

fn is_bundled_app_path(path: &str, app_dirs: &[String]) -> bool {
    path.starts_with("apps/")
        || app_dirs
            .iter()
            .any(|dir| domios_apps::path_in_dir(path, dir))
}

fn scan_extension_value(
    value: &ExtensionValue,
    path: &str,
    in_backend_env: bool,
    findings: &mut Vec<AppSecretFinding>,
) {
    match value {
        ExtensionValue::Scalar { text, .. } => {
            if let Some(kind) = detect_app_secret(text) {
                findings.push(AppSecretFinding {
                    location: path.to_string(),
                    kind,
                });
            }
        }
        ExtensionValue::Seq(items) => {
            for (index, item) in items.iter().enumerate() {
                scan_extension_value(item, &format!("{path}[{index}]"), false, findings);
            }
        }
        ExtensionValue::Map(entries) => {
            for (key, child) in entries.iter() {
                let child_path = format!("{path}.{key}");
                if in_backend_env {
                    if let ExtensionValue::Scalar { text, .. } = child {
                        let trimmed = text.trim();
                        if !trimmed.is_empty()
                            && !is_placeholder_secret_value(trimmed)
                            && (domios_apps::is_sensitive_env_key(key)
                                || detect_app_secret(trimmed).is_some())
                        {
                            findings.push(AppSecretFinding {
                                location: child_path,
                                kind: "backend env secret",
                            });
                            continue;
                        }
                    }
                }
                let child_is_backend_env = key == "env"
                    && path.starts_with("x-domios.apps[")
                    && path.ends_with(".backend");
                scan_extension_value(child, &child_path, child_is_backend_env, findings);
            }
        }
    }
}

/// Scans bundled app files (`apps/**` and declared `x-domios.apps[].dir`) and all
/// `package.extensions` values for leaked secrets without mutating any bytes.
pub fn scan_package_app_secrets(package: &Package) -> Vec<AppSecretFinding> {
    let app_dirs = declared_app_dirs(package);
    let mut findings = Vec::new();
    let mut seen = BTreeSet::new();

    for file in &package.document.files {
        if !is_bundled_app_path(&file.path, &app_dirs) {
            continue;
        }
        if let Some(text) = file.content.as_deref() {
            if let Some(kind) = detect_app_secret(text) {
                if seen.insert(file.path.clone()) {
                    findings.push(AppSecretFinding {
                        location: file.path.clone(),
                        kind,
                    });
                }
            }
        }
    }

    for (path, data) in &package.entries {
        if !is_bundled_app_path(path, &app_dirs) {
            continue;
        }
        let Ok(text) = std::str::from_utf8(data) else {
            continue;
        };
        if let Some(kind) = detect_app_secret(text) {
            if seen.insert(path.clone()) {
                findings.push(AppSecretFinding {
                    location: path.clone(),
                    kind,
                });
            }
        }
    }

    let mut ext_findings = Vec::new();
    for (key, value) in package.extensions.iter() {
        scan_extension_value(value, key, false, &mut ext_findings);
    }
    for finding in ext_findings {
        if seen.insert(finding.location.clone()) {
            findings.push(finding);
        }
    }
    findings
}

fn scrub_x_domios_prose(scrubber: &mut Scrubber, extensions: &mut OrderedMap<ExtensionValue>) {
    let Some(root) = extensions.get_mut(domios_apps::X_DOMIOS_KEY) else {
        return;
    };
    let ExtensionValue::Map(map) = root else {
        return;
    };
    let Some(ExtensionValue::Seq(apps)) = map.get_mut(domios_apps::X_DOMIOS_APPS_KEY) else {
        return;
    };
    for (index, app) in apps.iter_mut().enumerate() {
        let ExtensionValue::Map(fields) = app else {
            continue;
        };
        for field_name in ["title", "description"] {
            if let Some(ExtensionValue::Scalar { text, .. }) = fields.get_mut(field_name) {
                let at = format!("x-domios.apps[{index}].{field_name}");
                *text = scrubber.text(text, &at);
            }
        }
    }
}

/// Applies the projection to every text a package carries: instructions, files, memory,
/// skills and automation. Authors, license and links are intended and kept as they are.
/// Bundled app source files (`apps/**`) are never prose-rewritten so JS/JSON/lockfiles
/// stay byte-identical; use [`scan_package_app_secrets`] to refuse leaked secrets.
pub fn scrub_package(package: &mut Package, context: &ScrubContext) -> ScrubReport {
    let app_dirs = declared_app_dirs(package);
    let mut scrubber = Scrubber::new(context);
    let document = &mut package.document;
    document.description = scrubber.text(&document.description, "description");
    scrubber.option(&mut document.title, "title");
    for when in document.when.iter_mut() {
        *when = scrubber.text(when, "when");
    }
    for (key, input) in document.inputs.iter_mut() {
        let at = format!("input {key}");
        match input {
            PackageInput::Short(description) => *description = scrubber.text(description, &at),
            PackageInput::Full(spec) => {
                spec.description = scrubber.text(&spec.description, &at);
                scrubber.option(&mut spec.default, &at);
            }
        }
    }
    for (name, role) in document.roles.iter_mut() {
        let at = format!("the {name} instructions");
        scrubber.option(&mut role.instructions, &at);
        scrubber.option(&mut role.description, &at);
        if let Some(spec) = role.specialization.as_mut() {
            scrubber.option(
                &mut spec.summary,
                &format!("the {name} specialization summary"),
            );
        }
    }
    for file in document.files.iter_mut() {
        let at = format!("file {}", file.path);
        if !is_bundled_app_path(&file.path, &app_dirs) {
            scrubber.option(&mut file.content, &at);
        }
        scrubber.option(&mut file.description, &at);
    }
    for memory in document.memory.iter_mut() {
        let at = format!("memory \"{}\"", memory.title);
        memory.title = scrubber.text(&memory.title, &at);
        memory.body = scrubber.text(&memory.body, &at);
    }
    for skill in document.skills.iter_mut() {
        if let PackageSkill::Inline(inline) = skill {
            let at = format!("skill {}", inline.name);
            inline.description = scrubber.text(&inline.description, &at);
            inline.content = scrubber.text(&inline.content, &at);
            for file in inline.files.iter_mut() {
                file.content = scrubber.text(&file.content, &at);
            }
        }
    }
    for automation in document.automation.iter_mut() {
        match automation {
            PackageAutomation::Inline {
                name,
                description,
                content,
            } => {
                let at = format!("automation {name}");
                *content = scrubber.text(content, &at);
                scrubber.option(description, &at);
            }
            PackageAutomation::Path { path, description } => {
                let at = format!("automation {path}");
                scrubber.option(description, &at);
            }
        }
    }
    scrub_x_domios_prose(&mut scrubber, &mut package.extensions);
    let paths: Vec<String> = package.entries.keys().cloned().collect();
    for path in paths {
        if is_bundled_app_path(&path, &app_dirs) {
            continue;
        }
        let Some(data) = package.entries.get(&path) else {
            continue;
        };
        let Ok(text) = std::str::from_utf8(data) else {
            continue;
        };
        let clean = scrubber.text(text, &format!("file {path}"));
        package.entries.insert(path, clean.into_bytes());
    }
    scrubber.finish(package);
    scrubber.report
}
