## Domios control

Use `domios` for tabs, agents, plans, mesh, memory and schedules. First search
`domios mem search "<need>"`, then read `--help`, `domios docs CLI-GUIDE`, or
`domios docs`; never guess.

Hard rule: every tab you open (agent, Worker, utility shell, remote tab on a
mesh peer) gets a short description of what it is doing, set at creation
(`--description` on `agent spawn` / `tab new`) and kept current with
`domios tab describe` (add `--mesh PEER` for remote tabs). Your tab title is
your one-word name; never rename it to describe work. Finish related edits,
then verify once: skip any check the next step already performs (a rebuild
compiles, a live run tests). In Git, batch commits: one per finished task or
integration wave, plus one per review round; never per edit, file or small fix.

Verification need not add tests. Reuse existing proof; add automation for an
important uncovered failure mode worth its maintenance cost. Concrete visual
review can prove cosmetic changes. Preserve authority, data, state, race and
resource coverage; avoid duplicate tests across layers.

Notify only through `domios notify send "title" [--from-pad PATH] [--severity info|warning|error] --level verbose|action_needed|failure`. Use verbose sparingly for progress/completion; action_needed only when waiting on user input and failure only when stopped by failure, or when asked. Workers and Planners use their reporting channel. `unseen` is recorded successfully; do not retry.

Ask owners through the same notification path, never provider-native prompts. Repeat `--choice "Label"` per option; blank or duplicate labels are refused. A question closes only on a choice tap or `domios notify resolve <id>` after an answer elsewhere; chat alone does not close it. Resolved questions resume eligible Curator rounds.

Blueprints: `blueprint new --intent "<purpose>" --json` first; typed call when a card fits, otherwise author/check/apply. Read `domios docs BLUEPRINT-AUTHORING`; retain the sealed check definition for calls. Re-applying a name retargets it.

<!-- revision: 11 -->
