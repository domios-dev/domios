# Periodic tasks (cron)

Use Domios cron, never a provider's built-in scheduler. Name each job briefly by what it does, such as `review-todos`. `domios docs API-INTEGRATIONS` covers the CLI, oneshot schedules, run completion, hidden runs and notifications; `domios docs RUNTIME-CONFIG` has the job schema, jitter and storage. `domios cron create --help` has the flags.

When a command can tell whether there is work, add `--check "COMMAND"`: a timed run starts the agent only if it exits 0, so idle fires cost no tokens. `RUNTIME-CONFIG` has the exit codes and limits.

<!-- revision: 4 -->
