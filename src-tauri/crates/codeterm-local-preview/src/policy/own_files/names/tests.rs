use super::is_sensitive;

#[test]
fn ordinary_project_files_open_whatever_words_they_contain() {
    for path in [
        "design-tokens.png",
        "api-token.png",
        "password-reset.png",
        "password-reset.mp4",
        "src/tokenizer.rs",
        "src/credential_stamp.rs",
        "public_key.ts",
        "primary_key.rs",
        "auth.ts",
        "auth-flow.md",
        "docs/password-policy.md",
        ".config/nextest.toml",
        ".claude/skills/review/SKILL.md",
        ".claude/settings.json",
        "services/aws/config.yaml",
        "services/gcloud/main.tf",
        "services/gcloud/values.yaml",
        "inventory/hosts.yml",
        "tokens/colors.json",
        "keyboard.json",
        "monkey.txt",
        "environment.md",
        "Makefile",
        "notes.txt~",
    ] {
        assert!(!is_sensitive(path, false), "{path}");
    }
}

#[test]
fn files_made_to_hold_secrets_need_a_reference() {
    for path in [
        ".env",
        ".envrc",
        ".env_local",
        ".env.production",
        "prod.env",
        "prod.env~",
        "prod.env.bak",
        ".git/config",
        "sub/.git/config",
        ".git",
        ".domios/state.json",
        "auth.json",
        ".auth.json",
        "auth_prod.json",
        "auth.local.json",
        "oauth2.yaml",
        "deploy_key",
        "deploy_key.txt",
        "SERVER_KEY.DAT",
        "ssh_host_ed25519_key",
        "id_rsa",
        "server.pem",
        "server.pem.bak",
        "server.ppk",
        "office.ovpn",
        "terraform.tfstate",
        "terraform.tfstate.backup",
        "prod.tfvars",
        "kubeconfig",
        "prod.kubeconfig",
        "kubeconfig-prod.yaml",
        ".kube/config",
        ".docker/config.json",
        "gh/hosts.yml",
        ".yarnrc.yml",
        ".curlrc",
        ".netrc",
        ".pgpass",
        "api-token.txt",
        "mysecret.json",
        "credentials",
        "passwords.csv",
        "secrets/prod.yaml",
        "client_secrets/google.json",
        ".env.sh",
        ".env.ts",
        ".env.png",
        "id_rsa.ts",
        "id_ed25519.png",
        "secrets/prod.sh",
        "secrets/shot.png",
        "config/credentials/load.rs",
        ".ssh/config",
        ".aws/config",
    ] {
        assert!(is_sensitive(path, false), "{path}");
    }
}

#[test]
fn every_file_of_a_secret_folder_needs_a_reference() {
    assert!(is_sensitive("prod.yaml", true));
    assert!(is_sensitive("shot.png", true));
    assert!(is_sensitive("load.rs", true));
}
