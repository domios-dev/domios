#!/usr/bin/env bash
# Caller: build.sh

CT_BUILD_PRIORITY_SCRIPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)/build-priority.mjs"

ct_build_priority_pid() {
  if [ -r "/proc/$$/winpid" ]; then cat "/proc/$$/winpid"; else printf '%s\n' "$$"; fi
}

# Priority is a courtesy to the desktop: a failure here never fails the build.
ct_apply_build_priority() {
  CT_BUILD_PRIORITY_PLAN="$(node "$CT_BUILD_PRIORITY_SCRIPT" plan "$1")" || CT_BUILD_PRIORITY_PLAN=normal
  case "$CT_BUILD_PRIORITY_PLAN" in
    shell)
      CT_BUILD_PRIORITY_LOWERED="$(node "$CT_BUILD_PRIORITY_SCRIPT" lower "$(ct_build_priority_pid)")" || CT_BUILD_PRIORITY_LOWERED=""
      echo "[build-priority] below normal (CODETERM_BUILD_PRIORITY=background)"
      ;;
    wrap)
      cargo() { nice -n 10 cargo "$@"; }
      pnpm() { nice -n 10 pnpm "$@"; }
      ;;
    normal)
      # Raise back to normal if inherited from a lowered parent shell (e.g. BelowNormal supervisor).
      node "$CT_BUILD_PRIORITY_SCRIPT" restore "$(ct_build_priority_pid)" >/dev/null 2>&1 || true
      ;;
  esac
}

ct_in_background() {
  if [ "${CT_BUILD_PRIORITY_PLAN:-}" = wrap ]; then nice -n 10 "$@"; else "$@"; fi
}

ct_restore_build_priority() {
  if [ "${CT_BUILD_PRIORITY_PLAN:-}" = wrap ]; then unset -f cargo pnpm; fi
  if [ "${CT_BUILD_PRIORITY_LOWERED:-}" = lowered ]; then
    node "$CT_BUILD_PRIORITY_SCRIPT" restore "$(ct_build_priority_pid)" ||
      echo "WARNING: build priority was not restored; the launched runtime stays below normal" >&2
  fi
  CT_BUILD_PRIORITY_PLAN=""
  CT_BUILD_PRIORITY_LOWERED=""
}

ct_apply_sccache_priority() {
  local priority=background
  case "${CT_BUILD_PRIORITY_PLAN:-}" in
    shell|wrap) ;;
    *) priority=normal ;;
  esac
  node "$CT_BUILD_PRIORITY_SCRIPT" sccache "$priority" || true
}
