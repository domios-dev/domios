#!/usr/bin/env bash
# Caller: skill github-release; build.sh release-train (through release-train.mjs)
# Hosted images need no private registration. Each self-hosted array needs one online, idle runner whose host
# carries no foreign heavy load; otherwise the selector is reported with the hosted image the release routes to.
set -euo pipefail
exec node scripts/release-runner-load.mjs "$@"
