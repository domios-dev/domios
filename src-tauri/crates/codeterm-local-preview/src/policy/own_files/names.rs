use super::super::is_domios_instance_dir;

/// Folders that are private because of where they are; a project may use the same names freely.
pub(super) const PRIVATE_HOME_FOLDERS: &[&str] = &[
    ".ssh",
    ".aws",
    ".azure",
    ".gnupg",
    ".kube",
    ".docker",
    ".codex",
    ".claude",
    ".config",
    ".gemini",
    ".cursor",
    ".copilot",
    ".opencode",
    ".qwen",
    ".grok",
    ".anthropic",
    ".openai",
    ".password-store",
    ".vault",
    ".oci",
    ".gcloud",
    ".terraform.d",
    ".mozilla",
    ".thunderbird",
    ".local/share/keyrings",
    "AppData/Roaming/gcloud",
    "AppData/Roaming/GitHub CLI",
    "AppData/Roaming/Microsoft",
    "AppData/Local/Microsoft",
    "AppData/Local/Google",
    "Library/Keychains",
    "Library/Application Support/Google",
];

pub(super) fn is_secret_folder(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    matches!(
        name.as_str(),
        ".ssh" | ".aws" | ".azure" | ".gnupg" | ".password-store"
    ) || matches!(
        name.trim_start_matches('.'),
        "secret"
            | "secrets"
            | "credential"
            | "credentials"
            | "password"
            | "passwords"
            | "client_secrets"
            | "private_keys"
    )
}

/// Whether a file nobody named needs the chat to name it first. Its kind decides: pictures, media
/// and source code never do, and words such as `token` count only in data and config files.
pub(super) fn is_sensitive(relative: &str, in_secret_folder: bool) -> bool {
    let relative = relative.to_ascii_lowercase();
    let (folders, name) = relative.rsplit_once('/').unwrap_or(("", &relative));
    if folders
        .split('/')
        .chain([name])
        .any(|part| part == ".git" || is_domios_instance_dir(part))
    {
        return true;
    }
    let name = without_backup_suffix(name);
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem, extension),
        _ => (name, ""),
    };
    if is_media(extension) || is_source_code(extension) {
        return false;
    }
    let folder = folders.rsplit('/').next().unwrap_or_default();
    is_secret_store(name, stem, extension, folder)
        || is_data(extension)
            && (in_secret_folder
                || folders.split('/').any(is_secret_folder)
                || names_a_secret(name)
                || stem
                    .split(['.', '-', '_'])
                    .any(|part| matches!(part, "auth" | "oauth" | "oauth2" | "authentication")))
}

/// `key.pem.bak` and `prod.env~` hold what the original held.
fn without_backup_suffix(mut name: &str) -> &str {
    loop {
        let trimmed = name.trim_end_matches('~');
        let shorter = [".bak", ".backup", ".old", ".orig", ".save", ".swp", ".tmp"]
            .iter()
            .find_map(|suffix| trimmed.strip_suffix(suffix))
            .unwrap_or(trimmed);
        if shorter == name || shorter.is_empty() {
            return name;
        }
        name = shorter;
    }
}

fn is_media(extension: &str) -> bool {
    const KINDS: &str = "png jpg jpeg gif webp avif bmp svg ico tif tiff heic heif psd \
        mp3 wav ogg oga m4a weba flac aac opus mp4 m4v webm mov mkv avi glb gltf";
    KINDS.split_whitespace().any(|kind| kind == extension)
}

fn is_source_code(extension: &str) -> bool {
    const KINDS: &str = "rs ts tsx mts cts js jsx mjs cjs py go java kt swift m mm c h cc cpp hpp \
        cs fs rb php lua pl scala dart zig ex exs erl hs ml clj r jl sh bash zsh fish ps1 bat cmd \
        sql html css scss sass less vue svelte graphql proto";
    KINDS.split_whitespace().any(|kind| kind == extension)
}

fn is_data(extension: &str) -> bool {
    const KINDS: &str =
        "json jsonc json5 yaml yml toml txt env ini cfg conf cnf properties xml plist csv";
    extension.is_empty() || KINDS.split_whitespace().any(|kind| kind == extension)
}

fn names_a_secret(name: &str) -> bool {
    [
        "token",
        "secret",
        "credential",
        "password",
        "passwd",
        "apikey",
        "api_key",
        "api-key",
        "private_key",
        "private-key",
    ]
    .iter()
    .any(|word| name.contains(word))
}

/// Files made to hold keys or sign-ins, whatever the project calls them.
fn is_secret_store(name: &str, stem: &str, extension: &str, folder: &str) -> bool {
    const KINDS: &str = "env pem key ppk asc age gpg p8 p12 pfx jks keystore kdbx ovpn tfstate \
        tfvars secret secrets token credentials password";
    const NAMES: &str = ".netrc _netrc .npmrc .yarnrc .yarnrc.yml .pypirc .curlrc .wgetrc .pgpass \
        pgpass.conf .my.cnf .mylogin.cnf .gitconfig .boto .s3cfg .htpasswd";
    name.starts_with(".env")
        || name.contains(".env.")
        || ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "ssh_host_"]
            .iter()
            .any(|prefix| name.starts_with(prefix))
        || stem.ends_with("_key")
        || name.contains("kubeconfig")
        || name.starts_with('.') && name.ends_with("_history")
        || KINDS.split_whitespace().any(|kind| kind == extension)
        || NAMES.split_whitespace().any(|store| store == name)
        || matches!(
            (folder, name),
            (".kube", "config") | (".docker", "config.json") | ("gh" | "github cli", "hosts.yml")
        )
}

#[cfg(test)]
mod tests;
