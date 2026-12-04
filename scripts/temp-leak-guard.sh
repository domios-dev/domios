# Caller: build.sh nextest|test-one. A test run gets a private temp root, so any directory
# left in it is a teardown leak of that run and nothing accumulates in the machine's temp.

# Usage: with_temp_leak_guard command [args...]
with_temp_leak_guard() {
  local base="${TMPDIR:-/tmp}" root native status=0 leaked=0 entry
  # The name stays short: Unix socket paths are created below it.
  root="$(mktemp -d "${base%/}/ct.XXXXXX")" || return $?
  native="$root"
  if command -v cygpath >/dev/null 2>&1; then native="$(cygpath -w "$root")"; fi
  TMPDIR="$root" TMP="$native" TEMP="$native" "$@" || status=$?
  for entry in "$root"/*/ "$root"/.[!.]*/; do
    [ -d "$entry" ] || continue
    leaked=$((leaked + 1))
    if [ "$leaked" -le 20 ]; then echo "temp-leak: $(basename "$entry")" >&2; find "$entry" -maxdepth 5 | sed -n '1,40s/^/temp-leak:   /p' >&2; fi
  done
  rm -rf "$root" 2>/dev/null || echo "temp-leak: could not remove $root" >&2
  if [ "$leaked" -gt 0 ]; then
    echo "temp-leak: the test run left $leaked directories behind" >&2
    if [ "$status" -eq 0 ]; then status=1; fi
  fi
  return "$status"
}
