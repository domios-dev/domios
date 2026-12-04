#!/usr/bin/env bash
# Caller: build.sh entry, scripts/build-gateway.sh acquire

CT_CALLER_GUARD_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# Exits 77 for a Rust compile requested by a task-bound Worker tab; CI and humans have no tab id.
ct_refuse_worker_rust_compile() {
  [ -n "${CODETERM_TAB_ID:-}" ] || return 0
  node "$CT_CALLER_GUARD_ROOT/build-caller-guard.mjs" "$1"
}
