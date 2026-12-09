use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use codeterm_team_package::{
    payload_items, ExtensionValue, OrderedMap, Package, PayloadKind, TemplatePayloadItem,
};

use crate::service::workspace_apps::types::{AppBackendSpec, AppCliSpec, DEFAULT_BACKEND_MOUNT};
use crate::service::workspace_apps::validation::{
    is_windows_reserved_name, normalize_title, validate_backend_spec, validate_cli_spec,
    validate_entry, validate_open_handles, validate_opens, validate_optional_skill,
    validate_required_description, validate_required_icon, validate_slug, validate_when,
};

pub const X_DOMIOS_KEY: &str = "x-domios";
pub const X_DOMIOS_APPS_KEY: &str = "apps";

const DEFAULT_ENTRY: &str = "index.html";
const MAX_DIR_LEN: usize = 256;
const MAX_SETUP_CMD_LEN: usize = 512;
const MAX_SETUP_ARGS: usize = 64;
const MAX_SETUP_ARG_LEN: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct AppSetupSpec {
    pub command: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub args: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamBundledAppSpec {
    pub slug: String,
    pub title: String,
    pub description: String,
    pub icon: String,
    pub dir: String,
    pub entry: String,
    pub auto_open: bool,
    pub open_handles: Vec<String>,
    pub opens: Vec<String>,
    pub when: Vec<String>,
    pub cli: Option<AppCliSpec>,
    pub skill: Option<String>,
    pub backend: Option<AppBackendSpec>,
    pub setup: Option<AppSetupSpec>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CollectedTeamApp {
    pub spec: TeamBundledAppSpec,
    pub files: Vec<(String, Vec<u8>)>,
    /// Sensitive `backend.env` keys stripped during bake so they travel as secret asks instead of raw values.
    pub secret_env_asks: Vec<String>,
}

pub fn path_in_dir(path: &str, dir: &str) -> bool {
    path.strip_prefix(dir)
        .is_some_and(|rest| rest.starts_with('/'))
}

pub fn validate_app_dir(dir: &str) -> Result<String, String> {
    if dir.is_empty()
        || dir.len() > MAX_DIR_LEN
        || dir.starts_with('/')
        || dir.ends_with('/')
        || dir.contains(['\\', ':', '\0'])
        || dir.chars().any(char::is_control)
    {
        return Err(format!(
            "bundled app dir `{dir}` must be a safe package-relative directory path"
        ));
    }
    for segment in dir.split('/') {
        if segment.is_empty()
            || segment == "."
            || segment == ".."
            || is_windows_reserved_name(segment)
        {
            return Err(format!(
                "bundled app dir `{dir}` contains a forbidden path segment"
            ));
        }
    }
    Ok(dir.to_string())
}

fn is_yaml_null(text: &str) -> bool {
    matches!(text, "" | "~" | "null" | "Null" | "NULL")
}

fn parse_yaml_bool(text: &str) -> Option<bool> {
    match text {
        "true" | "True" | "TRUE" => Some(true),
        "false" | "False" | "FALSE" => Some(false),
        _ => None,
    }
}

fn expect_string(value: &ExtensionValue, path: &str) -> Result<String, String> {
    match value {
        ExtensionValue::Scalar { text, plain }
            if !*plain || (!is_yaml_null(text) && parse_yaml_bool(text).is_none()) =>
        {
            Ok(text.clone())
        }
        _ => Err(format!("`{path}` must be a string")),
    }
}

fn expect_bool(value: &ExtensionValue, path: &str) -> Result<bool, String> {
    match value {
        ExtensionValue::Scalar { text, plain: true } => {
            parse_yaml_bool(text).ok_or_else(|| format!("`{path}` must be true or false"))
        }
        _ => Err(format!("`{path}` must be true or false")),
    }
}

fn expect_u64(value: &ExtensionValue, path: &str) -> Result<u64, String> {
    match value {
        ExtensionValue::Scalar { text, plain: true } => text
            .parse::<u64>()
            .map_err(|_| format!("`{path}` must be a non-negative integer")),
        _ => Err(format!("`{path}` must be a non-negative integer")),
    }
}

fn expect_string_list(value: &ExtensionValue, path: &str) -> Result<Vec<String>, String> {
    let ExtensionValue::Seq(items) = value else {
        return Err(format!("`{path}` must be a list of strings"));
    };
    items
        .iter()
        .enumerate()
        .map(|(index, item)| expect_string(item, &format!("{path}[{index}]")))
        .collect()
}

fn expect_string_map(
    value: &ExtensionValue,
    path: &str,
) -> Result<BTreeMap<String, String>, String> {
    let ExtensionValue::Map(entries) = value else {
        return Err(format!("`{path}` must be a string mapping"));
    };
    let mut out = BTreeMap::new();
    for (key, val) in entries.iter() {
        out.insert(
            key.to_string(),
            expect_string(val, &format!("{path}.{key}"))?,
        );
    }
    Ok(out)
}

fn parse_backend(value: &ExtensionValue, path: &str) -> Result<AppBackendSpec, String> {
    let ExtensionValue::Map(entries) = value else {
        return Err(format!("`{path}` must be a mapping"));
    };
    let mut command = None;
    let mut args = Vec::new();
    let mut cwd = None;
    let mut env = BTreeMap::new();
    let mut mount = DEFAULT_BACKEND_MOUNT.to_string();
    let mut health_path = None;
    let mut startup_timeout_ms = None;

    for (key, val) in entries.iter() {
        let field = format!("{path}.{key}");
        match key {
            "command" => command = Some(expect_string(val, &field)?),
            "args" => args = expect_string_list(val, &field)?,
            "cwd" => cwd = Some(expect_string(val, &field)?),
            "env" => env = expect_string_map(val, &field)?,
            "mount" => mount = expect_string(val, &field)?,
            "health_path" => health_path = Some(expect_string(val, &field)?),
            "startup_timeout_ms" => startup_timeout_ms = Some(expect_u64(val, &field)?),
            other => return Err(format!("unknown field `{path}.{other}`")),
        }
    }

    let command = command.ok_or_else(|| format!("`{path}.command` is required"))?;
    let spec = validate_backend_spec(&AppBackendSpec {
        command,
        args,
        cwd,
        env,
        mount,
        health_path,
        startup_timeout_ms,
    })
    .map_err(|error| format!("{path}: {error}"))?;

    if let Some(raw_cwd) = spec.cwd.as_deref() {
        if raw_cwd.starts_with('/')
            || raw_cwd.contains('\\')
            || raw_cwd.contains(':')
            || Path::new(raw_cwd).is_absolute()
        {
            return Err(format!(
                "`{path}.cwd` must be relative to the bundled app directory"
            ));
        }
    }

    Ok(spec)
}

pub fn validate_setup_spec(spec: &AppSetupSpec) -> Result<AppSetupSpec, String> {
    let command = spec.command.trim();
    if command.is_empty()
        || command.len() > MAX_SETUP_CMD_LEN
        || command.contains('\0')
        || command.chars().any(char::is_control)
    {
        return Err(format!(
            "setup command must be 1..={MAX_SETUP_CMD_LEN} non-control characters"
        ));
    }
    if spec.args.len() > MAX_SETUP_ARGS {
        return Err(format!(
            "setup args may contain at most {MAX_SETUP_ARGS} entries"
        ));
    }
    for arg in &spec.args {
        if arg.len() > MAX_SETUP_ARG_LEN || arg.contains('\0') || arg.chars().any(char::is_control)
        {
            return Err(format!(
                "each setup arg must be <= {MAX_SETUP_ARG_LEN} non-control characters"
            ));
        }
    }
    Ok(AppSetupSpec {
        command: command.to_string(),
        args: spec.args.clone(),
    })
}

fn parse_setup(value: &ExtensionValue, path: &str) -> Result<AppSetupSpec, String> {
    let ExtensionValue::Map(entries) = value else {
        return Err(format!("`{path}` must be a mapping"));
    };
    let mut command = None;
    let mut args = Vec::new();
    for (key, val) in entries.iter() {
        let field = format!("{path}.{key}");
        match key {
            "command" => command = Some(expect_string(val, &field)?),
            "args" => args = expect_string_list(val, &field)?,
            other => return Err(format!("unknown field `{path}.{other}`")),
        }
    }
    let command = command.ok_or_else(|| format!("`{path}.command` is required"))?;
    validate_setup_spec(&AppSetupSpec { command, args }).map_err(|error| format!("{path}: {error}"))
}

fn parse_cli(value: &ExtensionValue, path: &str) -> Result<AppCliSpec, String> {
    let ExtensionValue::Map(entries) = value else {
        return Err(format!("`{path}` must be a mapping"));
    };
    let mut command = None;
    let mut entry = None;
    let mut runtime = None;
    let mut help = None;
    for (key, val) in entries.iter() {
        let field = format!("{path}.{key}");
        match key {
            "command" => command = Some(expect_string(val, &field)?),
            "entry" => entry = Some(expect_string(val, &field)?),
            "runtime" => runtime = Some(expect_string(val, &field)?),
            "help" => help = Some(expect_string(val, &field)?),
            other => return Err(format!("unknown field `{path}.{other}`")),
        }
    }
    let command = command.ok_or_else(|| format!("`{path}.command` is required"))?;
    validate_cli_spec(&AppCliSpec {
        command,
        entry,
        runtime,
        help,
    })
    .map_err(|error| format!("{path}: {error}"))
}

fn parse_app_entry(value: &ExtensionValue, index: usize) -> Result<TeamBundledAppSpec, String> {
    let path = format!("{X_DOMIOS_KEY}.{X_DOMIOS_APPS_KEY}[{index}]");
    let ExtensionValue::Map(entries) = value else {
        return Err(format!("`{path}` must be a mapping"));
    };

    let mut slug = None;
    let mut title = None;
    let mut description = None;
    let mut icon = None;
    let mut dir = None;
    let mut entry = None;
    let mut auto_open = false;
    let mut open_handles = Vec::new();
    let mut opens = Vec::new();
    let mut when = Vec::new();
    let mut cli = None;
    let mut skill = None;
    let mut backend = None;
    let mut setup = None;

    for (key, val) in entries.iter() {
        let field = format!("{path}.{key}");
        match key {
            "slug" => slug = Some(expect_string(val, &field)?),
            "title" => title = Some(expect_string(val, &field)?),
            "description" => description = Some(expect_string(val, &field)?),
            "icon" => icon = Some(expect_string(val, &field)?),
            "dir" => dir = Some(expect_string(val, &field)?),
            "entry" => entry = Some(expect_string(val, &field)?),
            "auto_open" => auto_open = expect_bool(val, &field)?,
            "open_handles" => open_handles = expect_string_list(val, &field)?,
            "opens" => opens = expect_string_list(val, &field)?,
            "when" => when = expect_string_list(val, &field)?,
            "cli" => cli = Some(parse_cli(val, &field)?),
            "skill" => skill = Some(expect_string(val, &field)?),
            "backend" => backend = Some(parse_backend(val, &field)?),
            "setup" => setup = Some(parse_setup(val, &field)?),
            other => return Err(format!("unknown field `{path}.{other}`")),
        }
    }

    let slug = slug.ok_or_else(|| format!("`{path}.slug` is required"))?;
    validate_slug(&slug).map_err(|error| format!("{path}.slug: {error}"))?;

    let raw_title = title.ok_or_else(|| format!("`{path}.title` is required"))?;
    let title =
        normalize_title(Some(raw_title)).map_err(|error| format!("{path}.title: {error}"))?;

    let description = validate_required_description(description)
        .map_err(|error| format!("{path}.description: {error}"))?;

    let icon = validate_required_icon(icon).map_err(|error| format!("{path}.icon: {error}"))?;

    let raw_dir = dir.ok_or_else(|| format!("`{path}.dir` is required"))?;
    let dir = validate_app_dir(&raw_dir)?;

    let entry = validate_entry(entry.as_deref().unwrap_or(DEFAULT_ENTRY))
        .map_err(|error| format!("{path}.entry: {error}"))?;

    let open_handles = validate_open_handles(&open_handles)
        .map_err(|error| format!("{path}.open_handles: {error}"))?;
    let opens = validate_opens(&opens).map_err(|error| format!("{path}.opens: {error}"))?;

    let when = validate_when(&when).map_err(|error| format!("{path}.when: {error}"))?;
    let skill = validate_optional_skill(skill).map_err(|error| format!("{path}.skill: {error}"))?;

    Ok(TeamBundledAppSpec {
        slug,
        title,
        description,
        icon,
        dir,
        entry,
        auto_open,
        open_handles,
        opens,
        when,
        cli,
        skill,
        backend,
        setup,
    })
}

pub fn parse_x_domios_apps(
    extensions: &OrderedMap<ExtensionValue>,
) -> Result<Vec<TeamBundledAppSpec>, String> {
    let Some(root) = extensions.get(X_DOMIOS_KEY) else {
        return Ok(Vec::new());
    };
    let ExtensionValue::Map(map) = root else {
        return Err(format!("`{X_DOMIOS_KEY}` must be a mapping"));
    };
    let Some(raw_apps) = map.get(X_DOMIOS_APPS_KEY) else {
        return Ok(Vec::new());
    };
    let ExtensionValue::Seq(items) = raw_apps else {
        return Err(format!(
            "`{X_DOMIOS_KEY}.{X_DOMIOS_APPS_KEY}` must be a list"
        ));
    };

    let mut apps = Vec::with_capacity(items.len());
    let mut seen_slugs = BTreeSet::new();
    let mut seen_dirs: Vec<String> = Vec::with_capacity(items.len());

    for (index, item) in items.iter().enumerate() {
        let spec = parse_app_entry(item, index)?;
        if !seen_slugs.insert(spec.slug.clone()) {
            return Err(format!(
                "duplicate bundled app slug `{}` in `{X_DOMIOS_KEY}.{X_DOMIOS_APPS_KEY}`",
                spec.slug
            ));
        }
        if seen_dirs.iter().any(|existing| {
            existing == &spec.dir
                || path_in_dir(existing, &spec.dir)
                || path_in_dir(&spec.dir, existing)
        }) {
            return Err(format!(
                "overlapping bundled app dir `{}` in `{X_DOMIOS_KEY}.{X_DOMIOS_APPS_KEY}`",
                spec.dir
            ));
        }
        seen_dirs.push(spec.dir.clone());
        apps.push(spec);
    }

    Ok(apps)
}

fn text_scalar(value: impl Into<String>) -> ExtensionValue {
    ExtensionValue::Scalar {
        text: value.into(),
        plain: false,
    }
}

fn plain_scalar(value: impl Into<String>) -> ExtensionValue {
    ExtensionValue::Scalar {
        text: value.into(),
        plain: true,
    }
}

fn encode_backend(backend: &AppBackendSpec) -> ExtensionValue {
    let mut map = OrderedMap::new();
    map.insert("command".into(), text_scalar(&backend.command));
    if !backend.args.is_empty() {
        map.insert(
            "args".into(),
            ExtensionValue::Seq(backend.args.iter().map(text_scalar).collect()),
        );
    }
    map.insert("mount".into(), text_scalar(&backend.mount));
    if let Some(health_path) = &backend.health_path {
        map.insert("health_path".into(), text_scalar(health_path));
    }
    if let Some(timeout) = backend.startup_timeout_ms {
        map.insert(
            "startup_timeout_ms".into(),
            plain_scalar(timeout.to_string()),
        );
    }
    if let Some(cwd) = &backend.cwd {
        map.insert("cwd".into(), text_scalar(cwd));
    }
    if !backend.env.is_empty() {
        let mut env_map = OrderedMap::new();
        for (key, value) in &backend.env {
            env_map.insert(key.clone(), text_scalar(value));
        }
        map.insert("env".into(), ExtensionValue::Map(env_map));
    }
    ExtensionValue::Map(map)
}

fn encode_setup(setup: &AppSetupSpec) -> ExtensionValue {
    let mut map = OrderedMap::new();
    map.insert("command".into(), text_scalar(&setup.command));
    if !setup.args.is_empty() {
        map.insert(
            "args".into(),
            ExtensionValue::Seq(setup.args.iter().map(text_scalar).collect()),
        );
    }
    ExtensionValue::Map(map)
}

fn encode_cli(cli: &AppCliSpec) -> ExtensionValue {
    let mut map = OrderedMap::new();
    map.insert("command".into(), text_scalar(&cli.command));
    if let Some(entry) = &cli.entry {
        map.insert("entry".into(), text_scalar(entry));
    }
    if let Some(runtime) = &cli.runtime {
        map.insert("runtime".into(), text_scalar(runtime));
    }
    if let Some(help) = &cli.help {
        map.insert("help".into(), text_scalar(help));
    }
    ExtensionValue::Map(map)
}

fn encode_app(spec: &TeamBundledAppSpec) -> ExtensionValue {
    let mut map = OrderedMap::new();
    map.insert("slug".into(), text_scalar(&spec.slug));
    map.insert("title".into(), text_scalar(&spec.title));
    map.insert("description".into(), text_scalar(&spec.description));
    map.insert("icon".into(), text_scalar(&spec.icon));
    map.insert("dir".into(), text_scalar(&spec.dir));
    map.insert("entry".into(), text_scalar(&spec.entry));
    if spec.auto_open {
        map.insert("auto_open".into(), plain_scalar("true"));
    }
    if !spec.open_handles.is_empty() {
        map.insert(
            "open_handles".into(),
            ExtensionValue::Seq(spec.open_handles.iter().map(text_scalar).collect()),
        );
    }
    if !spec.opens.is_empty() {
        map.insert(
            "opens".into(),
            ExtensionValue::Seq(spec.opens.iter().map(text_scalar).collect()),
        );
    }
    if !spec.when.is_empty() {
        map.insert(
            "when".into(),
            ExtensionValue::Seq(spec.when.iter().map(text_scalar).collect()),
        );
    }
    if let Some(cli) = &spec.cli {
        map.insert("cli".into(), encode_cli(cli));
    }
    if let Some(skill) = &spec.skill {
        map.insert("skill".into(), text_scalar(skill));
    }
    if let Some(backend) = &spec.backend {
        map.insert("backend".into(), encode_backend(backend));
    }
    if let Some(setup) = &spec.setup {
        map.insert("setup".into(), encode_setup(setup));
    }
    ExtensionValue::Map(map)
}

pub fn build_x_domios_extension(
    existing: Option<&ExtensionValue>,
    apps: &[TeamBundledAppSpec],
) -> Option<ExtensionValue> {
    let mut out = OrderedMap::new();
    let mut replaced_apps = false;

    if let Some(ExtensionValue::Map(existing_map)) = existing {
        for (key, value) in existing_map.iter() {
            if key == X_DOMIOS_APPS_KEY {
                if !apps.is_empty() {
                    out.insert(
                        X_DOMIOS_APPS_KEY.into(),
                        ExtensionValue::Seq(apps.iter().map(encode_app).collect()),
                    );
                }
                replaced_apps = true;
            } else {
                out.insert(key.to_string(), value.clone());
            }
        }
    }

    if !replaced_apps && !apps.is_empty() {
        out.insert(
            X_DOMIOS_APPS_KEY.into(),
            ExtensionValue::Seq(apps.iter().map(encode_app).collect()),
        );
    }

    (!out.is_empty()).then_some(ExtensionValue::Map(out))
}

pub fn set_extension(
    extensions: &mut OrderedMap<ExtensionValue>,
    key: &str,
    value: Option<ExtensionValue>,
) {
    let mut next = OrderedMap::new();
    let mut placed = false;
    for (existing_key, existing_val) in extensions.iter() {
        if existing_key == key {
            if let Some(replacement) = value.as_ref() {
                next.insert(existing_key.to_string(), replacement.clone());
            }
            placed = true;
        } else {
            next.insert(existing_key.to_string(), existing_val.clone());
        }
    }
    if !placed {
        if let Some(replacement) = value {
            next.insert(key.to_string(), replacement);
        }
    }
    *extensions = next;
}

pub fn app_file_paths(package: &Package, apps: &[TeamBundledAppSpec]) -> BTreeSet<String> {
    let mut paths = BTreeSet::new();
    for file in &package.document.files {
        if apps.iter().any(|app| path_in_dir(&file.path, &app.dir)) {
            paths.insert(file.path.clone());
        }
    }
    paths
}

pub fn is_app_opted_out(app: &TeamBundledAppSpec, opt_out: &BTreeSet<&str>) -> bool {
    if opt_out.contains(format!("app:{}", app.slug).as_str()) {
        return true;
    }
    opt_out.iter().any(|item| {
        item.strip_prefix("file:")
            .is_some_and(|path| path_in_dir(path, &app.dir))
    })
}

pub fn collect_app_files(
    package: &Package,
    app: &TeamBundledAppSpec,
) -> Result<Vec<(String, Vec<u8>)>, String> {
    let entry_path = format!("{}/{}", app.dir, app.entry);
    if package.file_bytes(&entry_path).is_none() {
        return Err(format!(
            "bundled app entry `{entry_path}` is missing from the package"
        ));
    }

    let mut files = BTreeMap::new();
    for file in &package.document.files {
        if !path_in_dir(&file.path, &app.dir) {
            continue;
        }
        let bytes = package.file_bytes(&file.path).ok_or_else(|| {
            format!(
                "bundled app file `{}` is missing from the package",
                file.path
            )
        })?;
        let relative = &file.path[app.dir.len() + 1..];
        files.insert(relative.to_string(), bytes.to_vec());
    }

    Ok(files.into_iter().collect())
}

pub fn format_command(command: &str, args: &[String]) -> String {
    let mut parts = Vec::with_capacity(args.len() + 1);
    parts.push(quote_arg_for_display(command));
    for arg in args {
        parts.push(quote_arg_for_display(arg));
    }
    parts.join(" ")
}

fn quote_arg_for_display(arg: &str) -> String {
    if arg.is_empty()
        || arg
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '"' | '\'' | ';'))
    {
        format!("\"{}\"", arg.replace('\\', "\\\\").replace('"', "\\\""))
    } else {
        arg.to_string()
    }
}

pub fn app_command_summary(app: &TeamBundledAppSpec) -> Option<String> {
    let setup = app
        .setup
        .as_ref()
        .map(|spec| format!("setup: {}", format_command(&spec.command, &spec.args)));
    let backend = app
        .backend
        .as_ref()
        .map(|spec| format!("backend: {}", format_command(&spec.command, &spec.args)));
    match (setup, backend) {
        (Some(s), Some(b)) => Some(format!("{s}; {b}")),
        (Some(s), None) => Some(s),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

pub fn has_executable_bundled_app(package: &Package) -> bool {
    parse_x_domios_apps(&package.extensions).is_ok_and(|apps| {
        apps.iter()
            .any(|app| app.setup.is_some() || app.backend.is_some())
    })
}

/// Collapses all `file:apps/<dir>/...` items belonging to declared `x-domios.apps` into one
/// `TemplatePayloadItem` per app so Team Start preview and Save as template show a clean summary.
pub fn collapsed_payload_items(package: &Package) -> Vec<TemplatePayloadItem> {
    let raw = payload_items(package);
    let Ok(apps) = parse_x_domios_apps(&package.extensions) else {
        return raw;
    };
    if apps.is_empty() {
        return raw;
    }
    let app_files = app_file_paths(package, &apps);
    let mut collapsed: Vec<TemplatePayloadItem> = raw
        .into_iter()
        .filter(|item| {
            !(item.kind == PayloadKind::File
                && item
                    .id
                    .strip_prefix("file:")
                    .is_some_and(|path| app_files.contains(path)))
        })
        .collect();
    for app in &apps {
        let command_summary = app_command_summary(app);
        let executable = command_summary.is_some();
        let description = match command_summary.as_deref() {
            Some(commands) => Some(format!("{} ({commands})", app.description)),
            None => Some(app.description.clone()),
        };
        collapsed.push(TemplatePayloadItem {
            id: format!("app:{}", app.slug),
            kind: PayloadKind::File,
            label: format!("App: {} ({})", app.title, app.slug),
            description,
            executable,
            used_by: Vec::new(),
            script_path: command_summary,
            memory_kind: None,
        });
    }
    collapsed
}

pub fn is_safe_portable_env_key(key: &str) -> bool {
    matches!(
        key.to_ascii_uppercase().as_str(),
        "NODE_ENV"
            | "APP_ENV"
            | "ENVIRONMENT"
            | "FLASK_ENV"
            | "LOG_LEVEL"
            | "RUST_LOG"
            | "DEBUG"
            | "WORKERS"
            | "PYTHONUNBUFFERED"
            | "PYTHONDONTWRITEBYTECODE"
            | "TZ"
            | "LANG"
            | "LC_ALL"
            | "NO_COLOR"
            | "FORCE_COLOR"
    )
}

pub fn is_valid_atp_secret_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    !bytes.is_empty()
        && bytes[0].is_ascii_uppercase()
        && bytes
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_')
}

pub fn is_sensitive_env_key(key: &str) -> bool {
    let upper = key.to_ascii_uppercase();
    if is_safe_portable_env_key(&upper) {
        return false;
    }
    let probe = format!("{upper}=withheld");
    if codeterm_util::redact::text(&probe) != probe {
        return true;
    }
    [
        "SECRET",
        "TOKEN",
        "KEY",
        "PASS",
        "PWD",
        "AUTH",
        "CREDENTIAL",
        "PRIVATE",
        "DSN",
        "COOKIE",
        "CERT",
        "WEBHOOK",
        "SIGNING",
    ]
    .iter()
    .any(|needle| upper.contains(needle))
}

#[cfg(test)]
#[path = "domios_apps_tests.rs"]
mod tests;
