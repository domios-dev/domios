#!/usr/bin/env bash
# Caller: build.sh dev|dev-prebuilt|kill|e2e|e2e:llm; CI release-linux-arm64.yml; scripts dev-prep.mjs; skill build, github-release

CT_CACHE_POLICY_SCRIPT_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"
CT_SCCACHE_LOCK_OWNER=""
source "$CT_CACHE_POLICY_SCRIPT_ROOT/scripts/ci-store.sh"

ct_repo_root() {
  git rev-parse --show-toplevel 2>/dev/null || pwd
}

ct_abs_path() {
  mkdir -p "$1"
  (cd "$1" && pwd -P)
}

ct_path_under() {
  case "$1" in
    "$2"|"$2"/*) return 0 ;;
    *) return 1 ;;
  esac
}

# pwd -P keeps a subst drive (the gateway's X:), while git resolves a path to its real worktree root.
ct_target_in_worktree() {
  local top
  top="$(git -C "$1" rev-parse --show-toplevel 2>/dev/null)" || return 1
  [ -n "$top" ] || return 1
  if command -v cygpath >/dev/null 2>&1; then top="$(cygpath -u "$top")"; fi
  [ "$top" = "$2" ]
}

ct_verify_target_dir() {
  ct_select_build_dir || return $?
  local repo target_abs repo_abs
  repo="$(ct_repo_root)"
  repo_abs="$(ct_abs_path "$repo")"
  if [ -z "${CARGO_TARGET_DIR:-}" ]; then
    echo "[cache-policy] CARGO_TARGET_DIR unset; cargo uses per-worktree manifest targets"
    return 0
  fi
  target_abs="$(ct_abs_path "$CARGO_TARGET_DIR")"
  if ct_path_under "$target_abs" "$repo_abs" || ct_target_in_worktree "$target_abs" "$repo_abs"; then
    echo "[cache-policy] CARGO_TARGET_DIR isolated: $target_abs"
    return 0
  fi
  if [ "${CODETERM_ALLOW_EXTERNAL_TARGET:-0}" = "1" ]; then
    echo "[cache-policy] external CARGO_TARGET_DIR explicitly allowed: $target_abs"
    return 0
  fi
  echo "[cache-policy] ERROR: external CARGO_TARGET_DIR rejected: $target_abs" >&2
  echo "[cache-policy] Set CODETERM_ALLOW_EXTERNAL_TARGET=1 only for audited QA lanes." >&2
  return 2
}

ct_select_build_dir() {
  [ "${CMD:-}" != lane-check ] || return 0
  local checkout target cache directory
  checkout="$(git rev-parse --show-toplevel)" || return $?
  target="${1:-${CARGO_TARGET_DIR:-$checkout/src-tauri/target}}"
  if [ "${GITHUB_ACTIONS:-}" = true ] && [ "${CODETERM_CI_STABLE_CHECKOUT:-0}" = 1 ]; then
    directory="$(ct_abs_path "$target")/.build"
    mkdir -p "$directory" || return $?
    export CARGO_BUILD_BUILD_DIR="$directory" CODETERM_CACHE_BUILD_DIRECTORY="$directory"
    echo "[cache-policy] CI CARGO_BUILD_BUILD_DIR=$directory target=$target"
    return 0
  fi
  cache="$(ct_cache_home)" || return $?
  if command -v cygpath >/dev/null 2>&1; then
    checkout="$(cygpath -m "$checkout")"
    target="$(cygpath -am "$target")"
    cache="$(cygpath -m "$cache")"
  fi
  directory="$(node "$CT_CACHE_POLICY_SCRIPT_ROOT/scripts/cargo-intermediates.mjs" "$checkout" "$target" "$cache")" || return $?
  export CARGO_BUILD_BUILD_DIR="$directory"
  export CODETERM_CACHE_BUILD_DIRECTORY="$directory"
  echo "[cache-policy] CARGO_BUILD_BUILD_DIR=$directory target=$target"
}

# Inline target overrides must select the same policy as inherited targets.
cargo() (
  local target="${CARGO_TARGET_DIR:-}" previous="" argument
  for argument in "$@"; do
    if [ "$previous" = --target-dir ]; then target="$argument"; fi
    case "$argument" in --target-dir=*) target="${argument#*=}" ;; esac
    previous="$argument"
  done
  ct_select_build_dir "$target" >&2 || return $?
  command cargo "$@"
)

ct_forbid_mutable_cache_dir() {
  local repo_abs dir_abs
  [ -z "$1" ] && return 0
  repo_abs="$(ct_abs_path "$(ct_repo_root)")"
  dir_abs="$(ct_abs_path "$1")"
  for rel in src-tauri/target cli/target dist src-tauri/gen src-tauri/bundled-cli; do
    if ct_path_under "$dir_abs" "$repo_abs/$rel"; then
      echo "[cache-policy] ERROR: SCCACHE_DIR must not live under mutable artifact path: $dir_abs" >&2
      return 2
    fi
  done
}

# Local worktrees keep absolute cache keys to prevent the artifact mix-up in codeterm#327.
ct_reject_basedir_rewriting() {
  if [ "${GITHUB_ACTIONS:-}" = true ] && [ -n "${GITHUB_WORKSPACE:-}" ]; then
    export SCCACHE_BASEDIRS="$(dirname "$(cd "$GITHUB_WORKSPACE" && pwd -P)")"
    return 0
  fi
  if [ -n "${SCCACHE_BASEDIRS:-}" ]; then
    echo "[cache-policy] WARNING: SCCACHE_BASEDIRS='${SCCACHE_BASEDIRS}' inherited from environment; unsetting." >&2
    echo "[cache-policy] Basedir rewriting is disallowed for this repo: it can hand back a cache hit built from a different worktree's sources. See .agents/skills/build/SKILL.md." >&2
  fi
  unset SCCACHE_BASEDIRS
}

# Cache-key-relevant path scope once basedir rewriting is disabled: sccache
# hashes the real absolute worktree path, so this is what makes two worktrees'
# cache keys diverge.
ct_effective_cache_key_scope() {
  ct_abs_path "$(ct_repo_root)"
}

# Machine Rust cache root (CODETERM_RUST_CACHE_ROOT) holds gateway targets beside build-dir and sccache.
ct_cache_home() {
  local root="${CODETERM_RUST_CACHE_ROOT:-}"
  if [ -z "$root" ] || [ "${CT_BUILD_GATEWAY_SCOPE:-production}" = fixture ]; then
    ct_gateway_dir
    return
  fi
  if command -v cygpath >/dev/null 2>&1; then root="$(cygpath -u "$root")"; fi
  root="${root%/}"
  case "$root" in
    /?*) ;;
    *) echo "ERROR: CODETERM_RUST_CACHE_ROOT must be an absolute directory: $root" >&2; return 2 ;;
  esac
  printf '%s\n' "$root"
}

ct_exceptional_target_dir() {
  case "$1" in
    /Users/Shared/domios-ci/work/codeterm|/home/dev/domios-ci/work/codeterm|/home/ci/domios-ci/work/codeterm|/c/domios-ci/work/codeterm)
      printf '%s/target-check\n' "$1"
      ;;
    *) printf '%s/targets/exceptional/%s\n' "$2" "$3" ;;
  esac
}

ct_sccache_secret() (
  if [ "${CT_LOCAL_BUILD_ENV_LOADED:-0}" = 1 ] && [ -z "${CI:-}" ] &&
      { [ "${CMD:-}" = dev ] || [ "${CMD:-}" = dev-server ]; }; then
    case "$1" in
      domios-sccache-s3-access-key) ct_local_build_env_value DOMIOS_SCCACHE_S3_ACCESS_KEY ;;
      domios-sccache-s3-secret-key) ct_local_build_env_value DOMIOS_SCCACHE_S3_SECRET_KEY ;;
      domios-ci-store-endpoint) ct_local_build_env_value DOMIOS_CI_STORE_ENDPOINT ;;
      *) return 2 ;;
    esac
    return $?
  fi
  if [ -n "${DEV_NOTIFY_PARENT_CLI:-}" ]; then
    dev_notify_parent_cli mem secret get --name "$1" 2>/dev/null
  else
    codeterm mem secret get --name "$1" 2>/dev/null
  fi
)

ct_sccache_storage() {
  local trace_enabled=0 access_key secret_key
  case "$-" in *x*) trace_enabled=1; set +x ;; esac
  # A hosted job picks once: the private store when it answers with keys, else the GitHub Actions cache.
  if [ "${SCCACHE_GHA_ENABLED:-false}" = true ] && [ -n "${AWS_ACCESS_KEY_ID:-}" ] && [ -n "${AWS_SECRET_ACCESS_KEY:-}" ] &&
      [ -n "$CT_CI_STORE_ENDPOINT" ] && ct_ci_store_reachable; then
    export SCCACHE_GHA_ENABLED=false
    [ -z "${GITHUB_ENV:-}" ] || printf '%s\n' SCCACHE_GHA_ENABLED=false >> "$GITHUB_ENV"
  fi
  if [ "${SCCACHE_GHA_ENABLED:-false}" = true ]; then
    unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN SCCACHE_ENDPOINT SCCACHE_BUCKET SCCACHE_REGION SCCACHE_S3_USE_SSL
    export CT_SCCACHE_STORAGE=gha CT_SCCACHE_REASON="GitHub Actions cache"
    [ "$trace_enabled" = 0 ] || set -x
    return 0
  fi
  # A machine pinned to its local disk cache never flips to S3 because credentials happen to exist.
  if [ "${CODETERM_SCCACHE_STORAGE:-}" = local ]; then
    unset SCCACHE_ENDPOINT SCCACHE_BUCKET SCCACHE_REGION SCCACHE_S3_USE_SSL
    export CT_SCCACHE_STORAGE=local CT_SCCACHE_REASON="pinned by CODETERM_SCCACHE_STORAGE"
    [ "$trace_enabled" = 0 ] || set -x
    return 0
  fi
  if [ "${CODETERM_SCCACHE_CREDENTIAL_SOURCE:-vault}" = runner ]; then
    access_key="${AWS_ACCESS_KEY_ID:-}"
    secret_key="${AWS_SECRET_ACCESS_KEY:-}"
  else
    access_key="$(ct_sccache_secret domios-sccache-s3-access-key)" || access_key=""
    secret_key="$(ct_sccache_secret domios-sccache-s3-secret-key)" || secret_key=""
    # A developer machine outside CI keeps the store address beside its keys in the vault.
    [ -n "$CT_CI_STORE_ENDPOINT" ] || CT_CI_STORE_ENDPOINT="$(ct_sccache_secret domios-ci-store-endpoint)" || CT_CI_STORE_ENDPOINT=""
  fi
  if [ -n "$access_key" ] && [ -n "$secret_key" ] && [ -n "$CT_CI_STORE_ENDPOINT" ]; then
    export AWS_ACCESS_KEY_ID="$access_key" AWS_SECRET_ACCESS_KEY="$secret_key"
    unset AWS_SESSION_TOKEN
    local sccache_endpoint="$CT_CI_STORE_ENDPOINT"
    # macOS Local Network privacy blocks a service-launched sccache from LAN addresses; it uses the public edge.
    if [ "$(uname -s)" = Darwin ] && [ "${CT_CI_STORE_ROUTE:-}" = lan ] && [ -n "${CI_STORE_PUBLIC_ENDPOINT:-}" ]; then
      sccache_endpoint="$CI_STORE_PUBLIC_ENDPOINT" CT_CI_STORE_ROUTE=public
    fi
    export SCCACHE_ENDPOINT="$sccache_endpoint" SCCACHE_BUCKET=sccache SCCACHE_REGION=us-east-1
    case "$sccache_endpoint" in https://*) export SCCACHE_S3_USE_SSL=true ;; *) export SCCACHE_S3_USE_SSL=false ;; esac
    export CT_SCCACHE_STORAGE=shared CT_SCCACHE_REASON=""
  else
    unset SCCACHE_ENDPOINT SCCACHE_BUCKET SCCACHE_REGION SCCACHE_S3_USE_SSL
    export CT_SCCACHE_STORAGE=local CT_SCCACHE_REASON="shared credentials unavailable"
  fi
  unset access_key secret_key
  [ "$trace_enabled" = 0 ] || set -x
}

ct_sccache_disk_dir() {
  if [ -n "${SCCACHE_DIR:-}" ]; then
    printf '%s\n' "$SCCACHE_DIR"
    return
  fi
  case "$OSTYPE" in
    darwin*) printf '%s/Library/Caches/Mozilla.sccache\n' "$HOME" ;;
    msys*|cygwin*|win32) printf '%s/Mozilla/sccache/cache\n' "${LOCALAPPDATA:-$HOME/AppData/Local}" ;;
    *) printf '%s/sccache\n' "${XDG_CACHE_HOME:-$HOME/.cache}" ;;
  esac
}

ct_sccache_print_location() {
  if [ "${CT_SCCACHE_STORAGE:-local}" = gha ]; then
    printf 'sccache: GitHub Actions cache\n'
  elif [ "${CT_SCCACHE_STORAGE:-local}" = shared ]; then
    printf 'sccache: shared S3 cache at the private store (%s)/%s\n' "${CT_CI_STORE_ROUTE:-unknown}" "$SCCACHE_BUCKET"
  else
    printf 'sccache: local disk cache at %s (%s; limit %s)\n' \
      "$(ct_sccache_disk_dir)" "${CT_SCCACHE_REASON:-shared credentials unavailable}" "$SCCACHE_CACHE_SIZE"
  fi
}

ct_sccache_stats() { ct_sccache_with_lock ct_sccache_stats_locked "$@"; }

ct_sccache_stats_locked() {
  if ! ct_sccache_server_live; then
    echo "[cache-policy] ERROR: sccache server is unavailable; offline synthetic counters are not build evidence" >&2
    return 2
  fi
  printf 'sccache endpoint: '
  node "$CT_CACHE_POLICY_SCRIPT_ROOT/scripts/sccache-server-probe.mjs" --address
  sccache --show-stats
}

ct_sccache_server_live() {
  node "$CT_CACHE_POLICY_SCRIPT_ROOT/scripts/sccache-server-probe.mjs"
}

ct_sccache_status() { ct_sccache_with_lock ct_sccache_status_locked "$@"; }

ct_sccache_status_locked() {
  export SCCACHE_CACHE_SIZE="${SCCACHE_CACHE_SIZE:-10G}"
  ct_sccache_storage
  ct_sccache_print_location
  local stats location http_status
  stats=""
  if ct_sccache_server_live; then stats="$(sccache --show-stats 2>/dev/null)" || stats=""; fi
  location="$(printf '%s\n' "$stats" | sed -n '/^Cache location/p')"
  if [ -n "$location" ]; then
    printf 'running server: %s\n' "$location"
  else
    printf 'running server: cache location unavailable\n'
  fi
  http_status="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 3 \
    "${CT_CI_STORE_ENDPOINT%/}/minio/health/live" 2>/dev/null)" || http_status="unreachable"
  printf 'shared endpoint health: %s\n' "$http_status"
  if [ "${1:-}" = verify ]; then
    if [ "$CT_SCCACHE_STORAGE" != shared ] ||
        ! ct_sccache_storage_matches "$(printf '%s\n' "$stats" | sed -n 's/^Cache location[[:space:]]*//p')"; then
      echo "[cache-policy] ERROR: shared S3 cache is not configured and running; provision it while idle" >&2
      return 2
    fi
  fi
}

ct_sccache_verify() { ct_sccache_with_lock ct_sccache_verify_locked; }

ct_sccache_verify_locked() {
  export SCCACHE_CACHE_SIZE="${SCCACHE_CACHE_SIZE:-10G}"
  if [ "${CODETERM_SCCACHE_JOB_LOCAL:-0}" = 1 ]; then
    ct_sccache_job_local_verify
    return $?
  fi
  # A CI job degrades only when the store itself is down; a live misconfigured cache still refuses.
  if [ -n "${GITHUB_ENV:-}" ] && ! ct_ci_store_reachable; then
    ct_sccache_start_job_local
    return $?
  fi
  if [ "${GITHUB_ACTIONS:-}" = true ]; then
    ct_reject_basedir_rewriting || return $?
    ct_sccache_storage
    if [ "${CODETERM_SCCACHE_CI_PREPARED:-0}" != 1 ]; then
      ct_sccache_handover_idle_local_ci_server || return $?
      ct_sccache_restart ci_job_configuration || return $?
    else
      ct_sccache_start_shared_if_absent || return $?
    fi
    ct_sccache_server_live || return 2
    ct_sccache_storage_matches "$(sccache --show-stats | sed -n 's/^Cache location[[:space:]]*//p')" || return 2
    export CODETERM_SCCACHE_CI_PREPARED=1
    printf '%s\n' "SCCACHE_BASEDIRS=$SCCACHE_BASEDIRS" CODETERM_SCCACHE_CI_PREPARED=1 >> "$GITHUB_ENV"
    return 0
  fi
  ct_sccache_handover_idle_local_ci_server || return $?
  ct_sccache_start_shared_if_absent
  ct_sccache_status verify
}

# A local build can leave a disk-backed server under the runner user's account.
# Replace it only after the gateway, compiler clients, and sccache 0.18 stats prove idle.
ct_sccache_handover_idle_local_ci_server() {
  [ -n "${GITHUB_ENV:-}" ] || return 0
  [ "${CODETERM_SCCACHE_CREDENTIAL_SOURCE:-}" = runner ] || return 0
  ct_sccache_storage
  [ "$CT_SCCACHE_STORAGE" = shared ] || return 0
  ct_sccache_server_live || return 0

  local stats location
  stats="$(sccache --show-stats 2>/dev/null)" || return 0
  location="$(printf '%s\n' "$stats" | sed -n 's/^Cache location[[:space:]]*//p')"
  case "$location" in 'Local disk:'*) ;; *) return 0 ;; esac

  node "$CT_CACHE_POLICY_SCRIPT_ROOT/scripts/sccache-idle-probe.mjs" \
    "$CT_CACHE_POLICY_SCRIPT_ROOT/scripts/build-gateway.sh" || return $?

  echo "[cache-policy] stopping idle local-disk sccache before shared-cache verification"
  sccache --stop-server >/dev/null 2>&1 || return 2
  if ct_sccache_server_live; then
    echo "[cache-policy] ERROR: local-disk sccache server remained live after stop" >&2
    return 2
  fi
}

# The job-local server listens on its own port so it never serves or stops another job's server.
ct_sccache_start_job_local() {
  local port dir
  port="$(node -e "const s=require('net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")" || return 2
  dir="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/sccache-job-${GITHUB_RUN_ID:-0}-${GITHUB_JOB:-job}-$$"
  mkdir -p "$dir" || return 2
  export SCCACHE_SERVER_PORT="$port" SCCACHE_DIR="$dir" CODETERM_SCCACHE_STORAGE=local CODETERM_SCCACHE_JOB_LOCAL=1
  ct_sccache_storage
  echo "::warning::private store is unreachable; this job compiles with a job-local sccache at $dir"
  if ! SCCACHE_IDLE_TIMEOUT=0 sccache --start-server >/dev/null 2>&1; then
    echo "[cache-policy] ERROR: job-local sccache did not start" >&2
    return 2
  fi
  printf '%s\n' "SCCACHE_SERVER_PORT=$port" "SCCACHE_DIR=$dir" CODETERM_SCCACHE_STORAGE=local CODETERM_SCCACHE_JOB_LOCAL=1 >> "$GITHUB_ENV"
  ct_sccache_job_local_verify
}

ct_sccache_job_local_verify() {
  ct_sccache_storage
  if ct_sccache_server_live &&
      ct_sccache_storage_matches "$(sccache --show-stats 2>/dev/null | sed -n 's/^Cache location[[:space:]]*//p')"; then
    echo "[cache-policy] job-local sccache at $SCCACHE_DIR (private store unreachable)"
    return 0
  fi
  echo "[cache-policy] ERROR: job-local sccache is not running" >&2
  return 2
}

ct_sccache_release_job_local() {
  [ "${CODETERM_SCCACHE_JOB_LOCAL:-0}" = 1 ] || return 0
  sccache --stop-server >/dev/null 2>&1 || true
  if ct_sccache_server_live; then
    echo "[cache-policy] ERROR: job-local sccache survived its stop" >&2
    return 2
  fi
  rm -rf "$SCCACHE_DIR"
  echo "[cache-policy] job-local sccache stopped and removed"
}

# Starting only when none is live never restarts or downgrades a running server.
ct_sccache_start_shared_if_absent() {
  ct_sccache_server_live && return 0
  ct_sccache_storage
  local started evidence_log="${SCCACHE_ERROR_LOG:-}"
  if declare -F ct_gateway_dir >/dev/null; then
    evidence_log="${evidence_log:-$(ct_gateway_dir)/sccache-server.log}"
    mkdir -p "$(dirname "$evidence_log")"
  fi
  started=$(ct_sccache_start_with_evidence "$evidence_log" 2>&1) || {
    echo "[cache-policy] shared sccache start raced or failed; verifying the live server"
    # The reason names the store address; keep it out of public logs.
    printf '%s
' "$started" | sed "s#${SCCACHE_ENDPOINT:-<none>}#<store>#g" | head -5 | sed 's/^/[cache-policy] sccache: /'
  }
}

ct_sccache_storage_matches() {
  if [ "${SCCACHE_GHA_ENABLED:-false}" = true ]; then
    case "$1" in 'ghac,'*|'ghac '*|'GHA'*|'GitHub Actions'*) return 0 ;; *) return 1 ;; esac
  fi
  if [ "$CT_SCCACHE_STORAGE" = shared ]; then
    case "$1" in
      "s3, name: $SCCACHE_BUCKET, prefix: "*) return 0 ;;
      *) return 1 ;;
    esac
  elif [ "${CODETERM_SCCACHE_STORAGE:-}" = local ]; then
    case "$1" in
      'Local disk:'*) return 0 ;;
      *) return 1 ;;
    esac
  else
    case "$1" in
      'Local disk:'*|'s3, name: '*) return 0 ;;
      *) return 1 ;;
    esac
  fi
}

ct_sccache_restart() { ct_sccache_with_lock ct_sccache_restart_locked "$@"; }

ct_sccache_restart_locked() {
  if ! ct_gateway_owned_by_caller; then
    if command -v pgrep >/dev/null 2>&1 && { pgrep -x cargo >/dev/null 2>&1 || pgrep -x rustc >/dev/null 2>&1; }; then
      echo "[cache-policy] ERROR: cache configuration requires an idle machine; Cargo or rustc is running" >&2
      return 75
    fi
    if command -v cygpath >/dev/null 2>&1 &&
        powershell.exe -NoProfile -NonInteractive -Command 'if (Get-Process cargo,rustc -ErrorAction SilentlyContinue) { exit 0 }; exit 1' >/dev/null 2>&1; then
      echo "[cache-policy] ERROR: cache configuration requires an idle machine; Cargo or rustc is running" >&2
      return 75
    fi
  fi
  local evidence_log="${SCCACHE_ERROR_LOG:-}" restart_reason="${1:-unspecified}"
  if declare -F ct_gateway_dir >/dev/null; then
    evidence_log="${evidence_log:-$(ct_gateway_dir)/sccache-server.log}"
    mkdir -p "$(dirname "$evidence_log")"
    if [ "${CT_GATEWAY_ACTIVE:-0}" = 1 ]; then
      ct_gateway_state_tool evidence-restart --dir "$(ct_gateway_dir)" --job-id "$CT_BUILD_JOB_ID" --reason "$restart_reason" || { echo "[build-gateway] metadata write failed before compilation: cache restart evidence" >&2; return 74; }
    fi
  fi
  echo "[cache-policy] restarting sccache server: reason=$restart_reason"
  sccache --stop-server >/dev/null 2>&1 || true
  if ! ct_sccache_start_with_evidence "$evidence_log"; then
    echo "[cache-policy] ERROR: sccache server failed to start with $CT_SCCACHE_STORAGE storage" >&2
    return 2
  fi
}

ct_sccache_start_with_evidence() {
  local log_level="${SCCACHE_LOG:-}"
  if [ -z "$log_level" ]; then
    if [ "${CODETERM_SCCACHE_DEBUG_LOG:-0}" = 1 ]; then
      log_level="sccache::server=debug"
    else
      log_level="warn"
    fi
  fi
  if [ -n "$1" ]; then
    local gw_args=()
    if declare -F ct_gateway_dir >/dev/null; then gw_args=(--gateway "$(ct_gateway_dir)"); fi
    node "$CT_CACHE_POLICY_SCRIPT_ROOT/scripts/sccache-log.mjs" rotate "$1" "${gw_args[@]}" || true
    SCCACHE_IDLE_TIMEOUT=0 SCCACHE_LOG="$log_level" SCCACHE_ERROR_LOG="$1" sccache --start-server >/dev/null 2>&1
  else
    SCCACHE_IDLE_TIMEOUT=0 SCCACHE_LOG="$log_level" sccache --start-server >/dev/null 2>&1
  fi
}

ct_sccache_with_lock() {
  if [ "${CT_SCCACHE_LOCK_OWNER:-}" = "$$" ]; then "$@"; return $?; fi
  if ! declare -F ct_gateway_mutex_acquire >/dev/null; then source "$CT_CACHE_POLICY_SCRIPT_ROOT/scripts/build-gateway.sh"; fi
  local lock_dir result=0 CT_SCCACHE_LOCK_OWNER="$$"
  lock_dir="$(ct_gateway_dir)/sccache-start-state"
  mkdir -p "$lock_dir" || return 74
  ct_gateway_mutex_acquire "$lock_dir" || return $?
  "$@" || result=$?
  ct_gateway_mutex_release "$lock_dir" || result=$?
  return "$result"
}

ct_configure_sccache() {
  if [ "${CODETERM_USE_SCCACHE:-1}" = 0 ] && [ "${CODETERM_SCCACHE_VERIFY_ONLY:-0}" != 1 ]; then return 0; fi
  ct_sccache_with_lock ct_configure_sccache_locked || return $?
  if declare -F ct_apply_sccache_priority >/dev/null; then ct_apply_sccache_priority; fi
}

ct_select_compiler_cache_wrapper() {
  [ "${CODETERM_PORTABLE_COMPILER_CACHE:-0}" = 1 ] || return 0
  local wrapper directory
  directory="$(node "$CT_CACHE_POLICY_SCRIPT_ROOT/scripts/cache-rustc-wrapper.mjs" --build-directory)" || return $?
  wrapper="$(node "$CT_CACHE_POLICY_SCRIPT_ROOT/scripts/cache-rustc-wrapper.mjs")" || return $?
  export CODETERM_CACHE_BUILD_DIRECTORY="$directory"
  export RUSTC_WRAPPER="$wrapper"
}

ct_configure_sccache_locked() {
  export SCCACHE_CACHE_SIZE="${SCCACHE_CACHE_SIZE:-10G}"
  if [ "${CODETERM_USE_SCCACHE:-1}" = 0 ] && [ "${CODETERM_SCCACHE_VERIFY_ONLY:-0}" != 1 ]; then return 0; fi
  command -v sccache >/dev/null 2>&1 || {
    if [ "${CODETERM_SCCACHE_VERIFY_ONLY:-0}" = 1 ]; then
      echo "[cache-policy] ERROR: shared cache verification requires sccache" >&2
      return 2
    fi
    echo "[cache-policy] sccache unavailable; building without RUSTC_WRAPPER"
    return 0
  }
  ct_verify_target_dir || return $?
  ct_forbid_mutable_cache_dir "${SCCACHE_DIR:-}" || return $?
  ct_reject_basedir_rewriting || return $?
  export RUSTC_WRAPPER=sccache
  ct_select_compiler_cache_wrapper || return $?
  echo "[cache-policy] sccache verified before build server start"
  echo "[cache-policy] RUSTC_WRAPPER=$RUSTC_WRAPPER"
  echo "[cache-policy] SCCACHE_DIR=${SCCACHE_DIR:-<default>}"
  echo "[cache-policy] SCCACHE_BASEDIRS=${SCCACHE_BASEDIRS:-<disabled: per-worktree cache-key isolation, see .agents/skills/build/SKILL.md>}"
  echo "[cache-policy] $(sccache --version)"
  if [ "${CODETERM_SCCACHE_VERIFY_ONLY:-0}" = 1 ]; then
    ct_sccache_verify
    return $?
  fi
  local stats location restart_reason server_live=0
  stats=""
  if ct_sccache_server_live; then
    server_live=1
    stats="$(sccache --show-stats 2>/dev/null)" || stats=""
  fi
  location="$(printf '%s\n' "$stats" | sed -n 's/^Cache location[[:space:]]*//p')"
  ct_sccache_storage
  if [ "$CT_SCCACHE_STORAGE" = local ] && [ "${CODETERM_SCCACHE_STORAGE:-}" != local ] && [[ "$location" == 's3, name: '* ]]; then
    local running_bucket="${location#s3, name: }"
    running_bucket="${running_bucket%%, prefix:*}"
    printf 'sccache: shared S3 cache at the private store/%s (using running server credentials)\n' "$running_bucket"
  else
    ct_sccache_print_location
  fi
  if ct_sccache_storage_matches "$location"; then
    echo "[cache-policy] reusing running sccache server"
  else
    if [ "$server_live" = 0 ]; then restart_reason=server_unavailable
    elif [ -n "$location" ]; then restart_reason=storage_mismatch
    else restart_reason=stats_unavailable
    fi
    ct_sccache_restart "$restart_reason" || return $?
    if ! ct_sccache_server_live; then
      echo "[cache-policy] ERROR: sccache startup did not leave a live server" >&2
      return 2
    fi
    stats="$(sccache --show-stats 2>/dev/null)" || return 2
  fi
  printf '%s\n' "$stats" | sed -n '/Cache location/,$p'
}

ct_require_prestarted_sccache() {
  ct_sccache_with_lock ct_require_prestarted_sccache_locked "$@" || return $?
  if declare -F ct_apply_sccache_priority >/dev/null; then ct_apply_sccache_priority; fi
}

ct_ensure_shared_sccache_locked() {
  ct_forbid_mutable_cache_dir "${SCCACHE_DIR:-}" || return $?
  ct_reject_basedir_rewriting || return $?
  ct_sccache_start_shared_if_absent || return $?
  ct_require_prestarted_sccache_locked
}

ct_require_prestarted_sccache_locked() {
  export SCCACHE_CACHE_SIZE="${SCCACHE_CACHE_SIZE:-10G}"
  command -v sccache >/dev/null 2>&1 || {
    echo "[cache-policy] ERROR: exceptional worktree compilation requires sccache" >&2
    return 2
  }
  ct_forbid_mutable_cache_dir "${SCCACHE_DIR:-}" || return $?
  if ! ct_sccache_server_live || ! sccache --show-stats >/dev/null 2>&1; then
    echo "[cache-policy] ERROR: shared sccache server is not prestarted" >&2
    echo "[cache-policy] Start it once from the machine integration environment." >&2
    return 2
  fi
  ct_reject_basedir_rewriting || return $?
  export RUSTC_WRAPPER=sccache
  ct_select_compiler_cache_wrapper || return $?
  echo "[cache-policy] prestarted shared sccache verified"
  echo "[cache-policy] RUSTC_WRAPPER=$RUSTC_WRAPPER"
  echo "[cache-policy] SCCACHE_DIR=${SCCACHE_DIR:-<default>}"
  echo "[cache-policy] SCCACHE_BASEDIRS=${SCCACHE_BASEDIRS:-<disabled: per-worktree cache-key isolation, see .agents/skills/build/SKILL.md>}"
  echo "[cache-policy] $(sccache --version)"
}

ct_host_triple() {
  rustc -vV | awk -F': ' '/^host:/{print $2}'
}

ct_write_provenance() {
  node scripts/cache-provenance.mjs write \
    --kind "$1" --profile "$2" --target "$3" --flags "${4:-}" --features "${5:-}" \
    --artifact "$6" --out "$7"
}

ct_snapshot_provenance() {
  node scripts/cache-provenance.mjs snapshot \
    --kind "$1" --profile "$2" --target "$3" --flags "${4:-}" --features "${5:-}" \
    --out "$6"
}

ct_check_provenance() {
  node scripts/cache-provenance.mjs check \
    --kind "$1" --profile "$2" --target "$3" --flags "${4:-}" --features "${5:-}" \
    --manifest "$6"
}

ct_cache_retention() {
  local dir bash_exe result=0 incremental_allowed=0
  if ct_gateway_owned_by_caller; then incremental_allowed=1; fi
  dir="$(ct_gateway_dir)"
  bash_exe="$BASH"
  if command -v cygpath >/dev/null 2>&1; then bash_exe="$(cygpath -w "$bash_exe")"; fi
  local retention_dir="$dir/cache-retention-state"
  mkdir -p "$retention_dir" || return 74
  ct_gateway_mutex_acquire "$retention_dir" || return $?
  CT_CACHE_RETENTION_LOCK_HELD=1 CT_CACHE_BASH="$bash_exe" CT_CACHE_INCREMENTAL_ALLOWED="$incremental_allowed" \
    node "$CT_CACHE_POLICY_SCRIPT_ROOT/scripts/cache-retention.mjs" "$1" "$dir" "${CT_REAL_WORKTREE:-$(pwd -P)}" "${2:-}" "$(ct_cache_home)" || result=$?
  ct_gateway_mutex_release "$retention_dir" || result=$?
  return "$result"
}

ct_mark_exceptional_target() {
  ct_cache_retention mark "$CARGO_TARGET_DIR"
}
