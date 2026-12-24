#!/usr/bin/env bash
# Offline: the prompt-evaluator runner only spawns tool-less `claude -p`; no daemon is used.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
exec python "$root/.agents/skills/prompt-evaluator/runner.py" \
  --prompt-file "$root/plugins/analytics/review-prompt.md" \
  --eval-set "$here/evals.json" --runs 3 "$@"
