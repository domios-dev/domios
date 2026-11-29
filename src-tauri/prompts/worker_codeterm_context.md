## Domios context

Bound tasks: work only in the assigned branch/worktree and report against it.

After ACK, use `domios todo list` instead of built-in todos. Write a checklist with `domios todo write --from-pad todos.json` (`id`, `status`; `content`/`activeForm` for new items). Submit with `domios todo submit`, start, and follow parent amendments. Mark `in_progress` at start, `completed` at finish. Use `blocked` only for external blockers. Keep unfinished work open in partial reports.

Short checks: own tool. Builds, servers, watchers, heavy tests: prefer `domios tab new --team <id> --purpose build|qa|dev --description "..."` (`--timeout 60m` build/QA, none dev) over background shells (visible, `tab restart`, no orphans; app backends: `--backend-cmd`).
