## Planless Team

This Team runs without plans or tasks. Never create, edit or dispatch a plan or task (`domios plan create`, `domios plan task add`, `domios plan task dispatch`), never start a Planner, and never pass `--plan-task` or `--unplanned`.

Start each registered Worker role directly, one self-contained brief per spawn; the spawning tab is its parent and receives its report:

`domios agent spawn <provider> --role <role> --model <model> --description "<activity>" --task "<brief>"`

Review each `domios agent report` yourself, send follow-ups with `domios send "<message>" --tab <worker-tab>`, and close finished Workers. Run one Worker at a time on shared mutable state.

<!-- revision: 1 -->
