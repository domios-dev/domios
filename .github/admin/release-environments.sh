#!/usr/bin/env bash
set -euo pipefail

# Owner-only GitHub Environment provisioning for the split release-build / release-publish model.
# Never run --apply before owner GO and after any active release/next run finishes.
usage() {
  cat >&2 <<'EOF'
Usage:
  bash .github/admin/release-environments.sh --readback
  GH_TOKEN="$(gh auth token --user rollacode)" bash .github/admin/release-environments.sh --apply
  GH_TOKEN="$(gh auth token --user rollacode)" bash .github/admin/release-environments.sh --provision-secrets --secrets-dir <dir>
  GH_TOKEN="$(gh auth token --user rollacode)" bash .github/admin/release-environments.sh --prune-repo-duplicates
EOF
  exit 2
}

mode="${1:-}"
[[ -n "$mode" ]] || usage

repo="$(node scripts/source-repository.mjs)"
owner_org="${repo%%/*}"
api_version=2026-03-10
api() { gh api -H "X-GitHub-Api-Version: $api_version" "$@"; }

BUILD_SECRETS=(
  APPLE_CERTIFICATE
  APPLE_CERTIFICATE_PASSWORD
  APPLE_ID
  APPLE_PASSWORD
  APPLE_SIGNING_IDENTITY
  APPLE_TEAM_ID
  TAURI_SIGNING_PRIVATE_KEY
  FRONTEND_SIGNING_PRIVATE_KEY
  PACKAGE_REPOS_TOKEN
)
PUBLISH_SECRETS=(
  PACKAGE_REPOS_TOKEN
)
REPO_DUPLICATE_SECRETS=(
  APPLE_CERTIFICATE
  APPLE_CERTIFICATE_PASSWORD
  APPLE_ID
  APPLE_PASSWORD
  APPLE_SIGNING_IDENTITY
  APPLE_TEAM_ID
  TAURI_SIGNING_PRIVATE_KEY
  PACKAGE_REPOS_TOKEN
)

require_owner() {
  [[ "$(api user --jq .login)" == rollacode ]] || { echo 'Authenticate as rollacode' >&2; exit 2; }
}

reconcile_branch_policies() {
  local env_name="$1"
  shift
  local allowed=("$@")
  local policies existing id type name keep want
  policies="$(api "repos/$repo/environments/$env_name/deployment-branch-policies" --paginate --jq '.branch_policies[] | "\(.id) \(.type // "branch") \(.name)"')"
  while read -r id type name; do
    [[ -n "$id" ]] || continue
    keep=0
    for want in "${allowed[@]}"; do
      if [[ "$type" == branch && "$name" == "$want" ]]; then
        keep=1
        break
      fi
    done
    if [[ "$keep" -eq 0 ]]; then
      api --method DELETE "repos/$repo/environments/$env_name/deployment-branch-policies/$id"
    fi
  done <<< "$policies"
  existing="$(awk 'NF >= 3 {print $2 " " $3}' <<< "$policies")"
  for want in "${allowed[@]}"; do
    grep -qxF "branch $want" <<< "$existing" || \
      api --method POST "repos/$repo/environments/$env_name/deployment-branch-policies" -f name="$want" -f type=branch >/dev/null
  done
}

readback() {
  local env_name env_json
  echo "=== Repository: $repo ==="
  for env_name in release-build release-publish release; do
    echo "--- environment: $env_name ---"
    if env_json="$(api "repos/$repo/environments/$env_name" --jq '{name, can_admins_bypass, deployment_branch_policy, protection_rules}' 2>/dev/null)"; then
      echo "$env_json"
      echo "branch_policies:"
      api "repos/$repo/environments/$env_name/deployment-branch-policies" --paginate --jq '[.branch_policies[] | {type, name}]'
      echo "secret_names:"
      api "repos/$repo/environments/$env_name/secrets" --paginate --jq '[.secrets[].name]'
    else
      echo "(not present)"
    fi
  done
  echo "--- repository signing/publish secret duplicates ---"
  api "repos/$repo/actions/secrets" --paginate --jq '[.secrets[].name | select(test("^(APPLE_|TAURI_|FRONTEND_SIGNING_|PACKAGE_REPOS_TOKEN|GH_RELEASE_TOKEN|UPDATER_TOKEN)"))]'
  echo "--- org runner group: domios-trusted ---"
  api "orgs/$owner_org/actions/runner-groups" --paginate \
    --jq '.runner_groups[] | select(.name == "domios-trusted") | {id, name, visibility, allows_public_repositories, restricted_to_workflows, selected_workflows_count: (.selected_workflows | length)}'
}

apply_environments() {
  require_owner
  local owner_id scratch
  owner_id="$(api users/rollacode --jq .id)"
  scratch="$(mktemp -d)"
  trap 'rm -rf "$scratch"' EXIT

  # release-build: no reviewers, protected branch policy limited to owner-only release/next and master.
  jq -n '{wait_timer:0,prevent_self_review:false,can_admins_bypass:false,reviewers:[],
    deployment_branch_policy:{protected_branches:false,custom_branch_policies:true}}' > "$scratch/release-build.json"
  api --method PUT "repos/$repo/environments/release-build" --input "$scratch/release-build.json" >/dev/null
  reconcile_branch_policies release-build 'release/next' master

  # release-publish: required owner reviewer, limited to owner-only master and release/next.
  jq -n --argjson owner "$owner_id" '{wait_timer:0,prevent_self_review:false,can_admins_bypass:false,
    reviewers:[{type:"User",id:$owner}],
    deployment_branch_policy:{protected_branches:false,custom_branch_policies:true}}' > "$scratch/release-publish.json"
  api --method PUT "repos/$repo/environments/release-publish" --input "$scratch/release-publish.json" >/dev/null
  reconcile_branch_policies release-publish master 'release/next'

  readback
}

provision_secrets() {
  require_owner
  local dir=""
  if [[ "${2:-}" == --secrets-dir && -n "${3:-}" ]]; then
    dir="$3"
  else
    echo 'Pass --secrets-dir <dir> containing one file per secret name (chmod 0600, outside repo).' >&2
    exit 2
  fi
  [[ -d "$dir" ]] || { echo "Secrets directory not found: $dir" >&2; exit 2; }
  local name file
  for name in "${BUILD_SECRETS[@]}"; do
    file="$dir/$name"
    [[ -s "$file" ]] || { echo "Missing or empty secret file for release-build: $name" >&2; exit 2; }
  done
  for name in "${PUBLISH_SECRETS[@]}"; do
    file="$dir/$name"
    [[ -s "$file" ]] || { echo "Missing or empty secret file for release-publish: $name" >&2; exit 2; }
  done
  for name in "${BUILD_SECRETS[@]}"; do
    gh secret set "$name" --repo "$repo" --env release-build < "$dir/$name"
  done
  if [[ -s "$dir/TAURI_KEY_PASSWORD" ]]; then
    gh secret set TAURI_KEY_PASSWORD --repo "$repo" --env release-build < "$dir/TAURI_KEY_PASSWORD"
  fi
  for name in "${PUBLISH_SECRETS[@]}"; do
    gh secret set "$name" --repo "$repo" --env release-publish < "$dir/$name"
  done
  readback
}

prune_repo_duplicates() {
  require_owner
  local build_present publish_present repo_present name
  build_present="$(api "repos/$repo/environments/release-build/secrets" --paginate --jq '.secrets[].name')"
  publish_present="$(api "repos/$repo/environments/release-publish/secrets" --paginate --jq '.secrets[].name')"
  repo_present="$(api "repos/$repo/actions/secrets" --paginate --jq '.secrets[].name')"
  for name in "${BUILD_SECRETS[@]}"; do
    grep -qxF "$name" <<< "$build_present" || { echo "Refusing prune: $name is missing from release-build" >&2; exit 1; }
  done
  for name in "${PUBLISH_SECRETS[@]}"; do
    grep -qxF "$name" <<< "$publish_present" || { echo "Refusing prune: $name is missing from release-publish" >&2; exit 1; }
  done
  for name in "${REPO_DUPLICATE_SECRETS[@]}"; do
    if grep -qxF "$name" <<< "$repo_present"; then
      api --method DELETE "repos/$repo/actions/secrets/$name"
      echo "Deleted repository duplicate secret: $name"
    fi
  done
  readback
}

case "$mode" in
  --readback) readback ;;
  --apply) apply_environments ;;
  --provision-secrets) provision_secrets "$@" ;;
  --prune-repo-duplicates) prune_repo_duplicates ;;
  *) usage ;;
esac
