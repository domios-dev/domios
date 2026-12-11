#!/usr/bin/env bash
set -euo pipefail

# Owner-only rollback for the split release-build / release-publish environments.
# Restores legacy 'release' environment settings; pair with reverting the workflow commit.
usage() {
  cat >&2 <<'EOF'
Usage:
  GH_TOKEN="$(gh auth token --user rollacode)" bash .github/admin/release-environments-rollback.sh --apply [--delete-split-envs]
EOF
  exit 2
}

[[ "${1:-}" == --apply ]] || usage
delete_split=0
if [[ "${2:-}" == --delete-split-envs ]]; then
  delete_split=1
elif [[ -n "${2:-}" ]]; then
  usage
fi

repo="$(node scripts/source-repository.mjs)"
api_version=2026-03-10
api() { gh api -H "X-GitHub-Api-Version: $api_version" "$@"; }
[[ "$(api user --jq .login)" == rollacode ]] || { echo 'Authenticate as rollacode' >&2; exit 2; }
owner_id="$(api users/rollacode --jq .id)"

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT

# Restore legacy 'release' environment to its exact pre-split configuration.
jq -n --argjson owner "$owner_id" '{wait_timer:0,prevent_self_review:false,can_admins_bypass:true,
  reviewers:[{type:"User",id:$owner}],
  deployment_branch_policy:{protected_branches:false,custom_branch_policies:true}}' > "$scratch/release.json"
api --method PUT "repos/$repo/environments/release" --input "$scratch/release.json" >/dev/null

policies="$(api "repos/$repo/environments/release/deployment-branch-policies" --paginate --jq '.branch_policies[] | "\(.id) \(.type // "branch") \(.name)"')"
while read -r id type name; do
  [[ -n "$id" ]] || continue
  [[ "$type" == branch && ( "$name" == master || "$name" == 'release/*' ) ]] || \
    api --method DELETE "repos/$repo/environments/release/deployment-branch-policies/$id"
done <<< "$policies"
existing="$(awk 'NF >= 3 {print $2 " " $3}' <<< "$policies")"
for name in master 'release/*'; do
  grep -qxF "branch $name" <<< "$existing" || \
    api --method POST "repos/$repo/environments/release/deployment-branch-policies" -f name="$name" -f type=branch >/dev/null
done

if [[ "$delete_split" -eq 1 ]]; then
  for env_name in release-build release-publish; do
    api --method DELETE "repos/$repo/environments/$env_name" 2>/dev/null || true
  done
fi

bash .github/admin/release-environments.sh --readback
