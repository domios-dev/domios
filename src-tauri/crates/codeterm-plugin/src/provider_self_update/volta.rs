use std::path::{Path, PathBuf};

#[derive(Debug, PartialEq, Eq)]
pub struct Invocation {
    pub executable: PathBuf,
    pub args: Vec<String>,
}

pub fn executable(shim: &Path, platform: &str) -> Option<PathBuf> {
    let normalized = shim.to_string_lossy().replace('\\', "/");
    let shim = Path::new(&normalized);
    let bin = shim.parent()?;
    let home = bin.parent()?;
    if !bin.file_name()?.to_str()?.eq_ignore_ascii_case("bin")
        || !matches!(
            home.file_name()?.to_str()?.to_ascii_lowercase().as_str(),
            ".volta" | "volta"
        )
    {
        return None;
    }
    Some(bin.join(if platform == "windows" {
        "volta.exe"
    } else {
        "volta"
    }))
}

pub fn package_metadata(shim: &Path, package: &str, platform: &str) -> Option<PathBuf> {
    if !valid_package(package) {
        return None;
    }
    Some(
        executable(shim, platform)?
            .parent()?
            .parent()?
            .join("tools/image/packages")
            .join(package)
            .join("package.json"),
    )
}

fn valid_package(package: &str) -> bool {
    let parts: Vec<_> = package.split('/').collect();
    let name = |value: &str| {
        !value.is_empty()
            && value != "."
            && value != ".."
            && value
                .chars()
                .all(|ch| ch.is_ascii_alphanumeric() || "-_.".contains(ch))
    };
    match parts.as_slice() {
        [plain] => name(plain),
        [scope, package] => scope.strip_prefix('@').is_some_and(name) && name(package),
        _ => false,
    }
}

pub fn invocation(
    shim: &Path,
    package: Option<&str>,
    platform: &str,
) -> Option<Result<Invocation, String>> {
    invocation_with(shim, package, platform, |candidate| {
        candidate.is_file().then(|| candidate.to_owned())
    })
}

pub fn invocation_with(
    shim: &Path,
    package: Option<&str>,
    platform: &str,
    lookup: impl FnOnce(&Path) -> Option<PathBuf>,
) -> Option<Result<Invocation, String>> {
    let candidate = executable(shim, platform)?;
    let package = match package.filter(|package| valid_package(package)) {
        Some(package) => package,
        None => return Some(Err(format!("This copy is managed by Volta. Run {} install <package>@<version>; the provider has not declared its package.", candidate.display()))),
    };
    let executable = match lookup(&candidate) {
        Some(path) => path,
        None => return Some(Err(format!("This copy is managed by Volta. Run {} install {package}@<version>; Volta was not found next to the CLI.", candidate.display()))),
    };
    Some(Ok(Invocation {
        executable,
        args: vec!["install".into(), format!("{package}@{{version}}")],
    }))
}

impl Invocation {
    pub fn shell_command(&self, platform: &str) -> String {
        let quote = |value: &str| {
            if platform == "windows" {
                format!("'{}'", value.replace('\'', "''"))
            } else {
                format!("'{}'", value.replace('\'', "'\\''"))
            }
        };
        let command = std::iter::once(quote(&self.executable.to_string_lossy()))
            .chain(self.args.iter().map(|arg| quote(arg)))
            .collect::<Vec<_>>()
            .join(" ");
        if platform == "windows" {
            format!("& {command}")
        } else {
            command
        }
    }
}
