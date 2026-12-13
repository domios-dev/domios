# Upgrade restore release blocker

This bench targets the BLACKSTAR 1.14.7 runtime upgrade failures: duplicated
Manager prompt/identity exceeding the 64 KiB desk leaf, Codex history crossing
256 KiB continuation state, and legacy Workers without an attempt binding.

Capture is read-only against PROD and deliberately lives outside `evals/`:

```bash
node scripts/capture-upgrade-desk.mjs /tmp/upgrade-desk.json latest /path/to/current/codeterm
```

The CLI surface is `sessions backups export <timestamp|latest> --sanitize --out
<file>`. `latest` reads the live mux without saving, dispatching or loading a
provider runtime. The timestamp form reads a saved backup. Neither writes to
instance storage. The client refuses output paths within instance directories.
The document format is `upgrade-restore-v2`; v1 documents are refused.
The daemon masks desk and Plan text with filler preserving UTF-8, UTF-16 and JSON
escaped lengths. It keeps role/profile/provider, models, session and assignment ids,
structure and scalar state, captures the typed Plan store with tasks and
execution attempts, and keeps live hidden/tabbar metadata separately. Unsupported
sanitization refuses capture. Missing transcript data keeps the leaf and records
`histories[].transcript.status = unavailable` with its backing kind and provider;
other leaves retain their history shapes. Replay refuses unavailable transcript
evidence unless the capture itself also records a degraded/refused/unavailable
runtime state. Those leaves are inspected without selection or chat reads and
reported separately as `preserved-unavailable`: identity, full captured runtime
state, frozen state and launch nonce must persist, with no PTY or provider trace
for the session. They never count as restored-history passes. Unavailable history
without captured failure state still refuses replay.

A failed PTY launch has its own typed `failed_launch` transcript descriptor,
matching the snapshot's `spawn_failed` stage and optional masked failure reason.
It preserves the captured role, hierarchy, backing and exact optional identity.
Replay reports `preserved-failed-launch` only when that evidence survives frozen,
without a PTY, current binding proof, runtime activation or provider trace. This
bucket proves preservation; it claims neither readiness nor restored history.
Role-bearing failed leaves never use the utility or unavailable-runtime rules.
Older captures missing this evidence still refuse replay; qualification requires
a new candidate's truthful product export and restore path.

Histories carry shape, never transcript bytes, so their export size follows the
message count rather than history volume. The Plan store can still make a desk
larger than 64 MiB. CLI export streams the authenticated HTTP response to a local
staging file and validates it before writing the destination, bypassing the
socket API adapter's 64 MiB response collector. The instance's HTTP listener must
be available. Fixture import also streams over HTTP to a temporary file, then
decodes the typed desk and plans off the runtime. It skips history payloads
during decode and preserves the named-instance and persisted-import guards.
The 32 MiB JSON collector is no longer on this bench-only staging path; a real
upgrade restores committed storage without calling fixture import.
Each `histories[].shape` row describes one normalized
message in order: `kind`, `group` (tool-flow group, numbered by first appearance),
`bytes` (content UTF-8 length) and, when present, `result_bytes`, `input_bytes`
(serialized tool input), `image_bytes` (one entry per attachment) and
`image_data_bytes`. Message and flow ids are not exported. Validation refuses any
other row key, a `messages` field, or out-of-order groups. `measurements[].history_bytes`
records the real serialized normalized history; `history_pages` means normalized
100-item capture pages, not a provider-native page count.

Replay synthesizes deterministic filler from each row (`message-<index>`,
`turn-<group>`, `x` text of the recorded length), so the fake app-server and the
verifier produce identical histories. The fake app-server serves these rows as
Codex `thread/turns/list` and `thread/items/list` pages, synthesizing item text
per page, which reproduces the original volume per page, including the 256 KiB
continuation case. It never opens a real provider session and refuses unknown
threads and mutation methods. No provider account credentials are needed.

## Canonical procedure

Workers do not build or launch DEV. The Orchestrator runs this sequence in the
warm canonical checkout, in Team-bound dev/QA utility shells. Follow the dev-run
skill for the foreground `./build.sh dev` lifecycle. Use a disposable named
instance beginning `upgrade-restore-` and an unused non-production port. The
bench library checks the instance identity on every CLI call. No bare CLI calls
are allowed within the bench, and no helper that polls/sleeps is used.

Prepare the real capture and separately generate/prepare worst cases:

```bash
bash evals/upgrade-restore/run.sh prepare /tmp/upgrade-desk.json /tmp/upgrade-real
node evals/upgrade-restore/fixtures.mjs /tmp/upgrade-worst.json "$PWD" /tmp/upgrade-worst/project
bash evals/upgrade-restore/run.sh prepare /tmp/upgrade-worst.json /tmp/upgrade-worst
```

Start the target build with the prepared `bin/` directory first in its PATH,
for example `/tmp/upgrade-real/bin`, set `CLAUDE_CONFIG_DIR` to the prepared
`claude-config` directory, and use `CODETERM_INSTANCE=upgrade-restore-real`.
Use the same named instance and port for its subsequent restart. The daemon's
provider descriptor must resolve `codex` and `claude` to the prepared fake
executables. A runtime provider such as Codex is identified by its
`agent_runtime.command.binary`, and a PTY provider such as Claude by its
`cli_binary` and `cli_status.binary`. In both cases `cli_status.resolved_path`
must be the prepared `bin/` executable. Verification refuses a real executable
before touching any provider session.
The supported resolver searches the daemon's inherited PATH first, then persisted
machine/user PATH and finally known installation directories. On Windows it uses
PATHEXT to find `codex.cmd` and `claude.cmd`; keep `.CMD` in PATHEXT. Set PATH
and `CLAUDE_CONFIG_DIR` in the backend
launcher on both initial launch and restart, not only in `dev-front` or the bench
shell. The Windows desktop handoff forwards PATH and PATHEXT to the native client
that launches the daemon. An already running daemon retains its launch environment.
`prepare` rewrites replay working directories into its isolated project,
recomputes leaf sizes and keeps the captured `history_bytes`.

Plain utility shells use a fake shell process through an explicit shell profile.
Their `not_applicable` transcript must identify PTY backing and contain no history
or provider session. Preparation retains title, purpose and hierarchy, maps cwd
into the isolated project as for agents, and records the captured cwd/profile in
`replay_utilities`. It replaces sanitized shell executables rather than executing
captured commands. The fake shell requires a real terminal, records its tab,
launch nonce, cwd and PID in `shell-trace.jsonl`, and emits a shell readiness event.
Verification requires the restored identity, matching shell profile, unfrozen
`shell_ready` PTY and a still-live own-session process from that trace. It never
requires a provider thread for a utility shell; agent checks remain unchanged.

Captured surfaces with `not_applicable` empty histories replay as typed fixture
surface backings with a unique instance per tab. Their original sanitized backing
is retained in `replay_utilities`; plugin and surface identifiers are replaced
because capture masks their field names and values. The oracle checks exact
fixture backing, title, cwd, purpose, hierarchy, visibility and absence of a PTY
or provider session. This proves persisted surface restoration, not plugin UI
rendering or browser navigation.

Codex app-server leaves with captured shapes replay through the isolated fake
app-server. Preparation resolves the masked chat backend session field to the
leaf's retained agent session ID. Verification checks both session fields and the
chat backend provider, requires a loaded app-server without a PTY, and compares
the replayed history with the captured shape.

Other ordinary chat backends need a complete, bounded host transcript with
`transcript.source = host_chatbackend_log` and an exact `transcript.session_id`.
An empty captured shape means the bound log proves zero rows. Missing,
unreadable, invalidly bound and incomplete logs leave the original leaf in the
export with `transcript.status = unavailable` and a typed `failure_code`.
Incomplete, unreadable and invalidly bound logs refuse replay even if the
captured runtime was degraded. A missing log can use the existing passive
oracle when the capture also records a degraded, refused or unavailable runtime.
The failed-launch rules still apply. The capture
uses the captured plugin and session binding without asking the plugin to open
a session or supply a page. It streams the complete host log and checks each
record, including metadata, version bases and tombstones. Capture accepts at
most 64 MiB per log, 8 MiB per record or reconstructed row, 1 MiB of session
metadata, 131,072 log records, and 8,192 active rows. Version rewrites have a
1 GiB cumulative work budget that charges the previous record and delta for
each edit. These limits apply to capture.
The ordinary chat window still uses its existing byte and row limits.

Preparation maps each eligible leaf to one bench-only, generated JavaScript
chat backend. `replay_plugin_chat` records the original plugin and session and
the fixture's plugin, dormant session and first activated session for every
mapped tab. The bundle contains shape descriptors and generates deterministic
filler. The staged leaf uses fixture launch state with historical provider
references and pending delivery removed. The capture retains the original
sanitized leaf. The fixture manifest grants no network or subprocess access, and the script
exposes only the fixture lifecycle and read operations. It refuses prompts,
unknown tabs and sessions, and a second open of the same session. Use a fresh
named DEV without provider credentials or original plugins and enforce an OS
loopback-only network policy for the bench process tree. Stage checks and
installs the exact generated bundle before import. Verify compares the
installed source bytes again and requires each fixture leaf's first activation,
current nonce and no PTY. The live poll supplies only a recent slice of at
most 16 rows under its 256 KiB estimate. Verify checks that slice and calls
the current session's existing backend history endpoint for older pages.
Each page has up to 100 rows and a 512 KiB target, with room for one larger
unsplit row and a 20 MiB hard HTTP reply limit. The verifier checks the exact
rows and their order on every page, the session-scoped continuation marker
and the terminal page. Tool and image measurements are included. A large
individual row can require the history endpoint even for the first read.
Verify records whether startup or verification first activated the fixture
and counts snapshot rows and backend pages.

### Installed 1.24.4 source handoff

Only the capture owner obtains the source and runs this procedure. The old
installed exporter lacks the host-log read. Keep its original sanitized export
and recorded rejection. Use its desk inventory as the independent lineage
witness for a recapture.

1. In a private offline VM or dedicated machine account with loopback-only
   networking, obtain an owner-authorized consistent checkpoint of the exact
   old source desk and the host logs for the affected plugin leaves. Use one
   storage snapshot or a proven quiescent copy. The prior sanitized export
   supplies the Plans, visibility and all other transcripts.
   Record the installed source build/version and checkpoint identifier and
   privately checksum the desk and exact host logs for every affected leaf.
   Retain the immutable checkpoint. Bring only the exact desk snapshot,
   affected host logs and applicable host reservation records into the
   disposable capture instance.
2. Launch corrected canonical DEV in a fresh disposable named instance with
   its own local token and an empty desk. Disable General, keep the capture UI
   detached, and deny provider execution and external network at the OS
   boundary. Verify the full build SHA, named instance and loopback endpoint.
   Inspect the settled capture desk to confirm that none of the original
   sessions is loaded.
3. Use a numeric backup name and place the exact checkpoint desk bytes at
   `<capture-data>/sessions/backups/<timestamp>.json` **after startup**. The
   session loader falls back to backups when `last.json` is missing. Put
   the copied host logs under
   `<capture-data>/chatbackend-sessions/<plugin>/<session>.jsonl`.
   Preserve any host transcript ownership reservations under
   `<capture-data>/transcripts/<owner>/concierge_epochs/session-*.json`
   from the same checkpoint so capture can enforce attached-chat privacy.
   Run `domios sessions backups export <timestamp> --sanitize --out <outside-data>/plugin-evidence.json`
   with the corrected CLI and explicitly pinned local capture credentials.
   Leave the copied desk unselected throughout capture and shutdown.
4. Prove the checkpoint belongs to the installed 1.24.4 desk and that each
   affected log belongs to the exact original plugin and session. Verify the
   sanitized source descriptors and ordered shape measurements. Establish from
   the checkpoint that the host log covers the complete captured session. If the source needs an
   earlier provider-owned page, record incomplete evidence and stop.
   Share only the sanitized exports, their checksums, and a content-free
   lineage and verification receipt. A matching sanitized desk corroborates
   the owner receipt. Sanitization cannot authenticate the original private
   bytes, installed build or log completeness on its own.
5. Before attempting full replay, exercise the same path with synthetic legacy
   desk and host-log data. Verify the captured shape and measurements against
   known rows, then remove the exact log or mismatch the persisted backing
   session in the synthetic source. Require `prepare` to refuse that ordinary
   unavailable leaf. Run `prepare`, `stage`, and `verify` on a separate
   fixture DEV. If the real checkpoint cannot supply all original leaves,
   exact sessions and complete logs, keep real upgrade qualification blocked.
   Synthetic and worst-case replay evidence has its own scope.

After Elgar verifies lineage, prepare a separate fixture from the two
unchanged sanitizer exports. Standard preparation of the rejected old export
continues to fail.

```bash
node evals/upgrade-restore/prepare.mjs OLD_CAPTURE ROOT --plugin-evidence CORRECTED_CAPTURE
bash evals/upgrade-restore/run.sh stage ROOT/desk.json BUILD_SHA ROOT
# Restart the same isolated DEV before verify.
bash evals/upgrade-restore/run.sh verify ROOT/desk.json BUILD_SHA ROOT
```

Companion preparation requires the complete sanitized desk snapshots to match
apart from their capture timestamps. It replaces only legacy ordinary plugin
rows whose prior transcript was unavailable and whose corrected host-log
evidence proves the exact plugin and agent session. The prepared fixture
retains old visibility and Plan evidence, records both artifact hashes and
timestamps, and lists the leaves for which it used the companion. Missing
or mismatched evidence refuses preparation.

For the synthetic source, start with the following minimal named backup desk
and save it as `sessions/backups/101.json` in the capture instance after launch.

```json
{"version":"1.24.4","timestamp":101,"active_workspace_id":"fixture-workspace","workspaces":[{"id":"fixture-workspace","name":"Fixture","active_tab_id":"fixture-chat","tabs":[{"id":"fixture-chat","title":"Fixture","split_tree":{"type":"Leaf","tab_id":"fixture-chat","agent_type":"example-chat","agent_session_id":"synthetic-session","chatbackend_plugin_id":"example-chat","chatbackend_session_id":"synthetic-session"}}]}]}
```

In the same instance, create
`chatbackend-sessions/example-chat/synthetic-session.jsonl` with these lines
and a final newline.

```jsonl
{"_meta":{}}
{"id":"synthetic-user","type":"user","content":"one","seq":1}
{"id":"synthetic-assistant","type":"assistant","content":"five!","seq":2}
```

Export `101`. Compare the ordered `user` and `assistant` rows, content sizes
3 and 5, one group, zero images and one normalized page. For the negative
case, make a second synthetic backup `102.json` with
`chatbackend_session_id` set to `foreign-session` while the agent session
stays `synthetic-session`. Export `102` and require the leaf to remain with
`unavailable / invalid_binding` and no shape. Run the existing `prepare`
command with that artifact and require a nonzero exit. These two backups are
synthetic and disposable.

The export sanitizer masks strings it does not allowlist, including serde tags
inside private subtrees. Import deserializes `snapshot` with no export-side round
trip; the exporter already round-trips `plans` through `Vec<Plan>`. `prepare`
restores a masked `SourceRecord` tag (`context_epochs[].visit.start_after/end_at.kind`)
from its length, which must agree with the variant's fields: 5 is `jsonl`, 10 is
`structured`. Any other length refuses. Every remaining fully masked snapshot string
must sit in a field that is a Rust `String` or opaque runtime JSON (`masked.mjs`).
Otherwise `prepare`, `check-desk` and `verify` refuse it.

An archived plan may keep the `team_id` of a Team that no longer exists. The
product's startup reconcile archives only active plans without a live Team, and its
Team-binding validation skips archived plans. Fixture import refuses that reference,
so `prepare` clears the `team_id` of such a plan, which is the reconcile's own shape
for a plan without a live Team. It records each detach in
`replay_detached_team_plans`. A missing Team on a plan that is not archived, that is
orphaned or records a closed Team, that has a live attempt, or that a restored tab
binds is refused. Verification reads every plan with a Team binding or a recorded
detach. It requires each to keep its exact `team_id` and status, or to have no
`team_id` when the detach was recorded.

Fixture import also runs the product's `validate_plan` text bounds on every plan.
Stored rows can predate those bounds: a real upgrade never rewrites or revalidates
them, and reads never validate. `plans.mjs` mirrors those bounds: labels, section
and task text budgets, the per-string bound and row sizes. In an archived plan,
`prepare` cuts each string over 262144 UTF-8 bytes to the bound at a character
boundary and records the cut in `replay_truncated_plan_text`. Over-bound text in a
non-archived plan, an over-bound key, or any violation left after the cut is
refused. Verify reads those plans in full and requires each recorded path to hold
exactly the staged cut.

Claude PTY leaves resume `fake-claude.mjs` against a session file that `prepare`
writes into the isolated `claude-config`. Each captured row becomes the Claude Code
record that the product's parser and host chat rows restore as that same row kind:
- `user`: a string message.
- `assistant` and `thinking`: text and thinking blocks.
- `tool_call`: a `Read` call whose path is the summary.
- `tool_result`: a user `tool_result` block.
- `custom`: an `ai-title` record.
- `status`: a task notification restored as `Task <status>`.
- `system`: a system record.

Verification expects the host ids (`<uuid>-0`, or `result-<tool_use_id>`), the row
type and the exact content. Rows no record can restore are refused: empty text rows,
`custom` or `tool_result` rows with content bytes, status rows of five bytes or fewer,
images and other kinds.

ACP chat backend leaves (`agent_type = chatbackend_plugin_id = acp`) replay through
`fake-acp.mjs`, an ACP v1 stdio agent that only restores. It answers `initialize`
with `loadSession` and no resume capability. `session/load` replays the captured
shape as `session/update` frames before it replies: text rows carry their row id as
`messageId` and tools carry it as `toolCallId`. The agent offers model and effort
options from the leaf's visible values and refuses `session/new`, prompts, unknown
sessions and undeclared options. Every request is traced to `provider-trace.jsonl`
with session, cwd and PID. The captured launch profile is masked, and ACP refuses to
launch without one. `prepare` therefore binds each captured ACP leaf to the
`upgrade-restore-fixture` profile and writes `acp-sessions.json` and `acp-profile.json`.
`stage` registers that exact absolute command through `dc agent acp add` before
import, so no PATH lookup can reach a real ACP agent. An existing
`upgrade-restore-fixture` registration with the identical binary and args is reused.
A different registration under that name is refused, and nothing is imported. If the
import fails, `stage` removes the profile it added. Verification checks the
registered command, and that the same tab id, agent type, chat backend plugin and
session were restored with a loaded runtime. A live fake process must have loaded
that session from the restored cwd, and every replayed row must be present with its
exact content.
The host's own transcript rows (`system`/`status`) and user image attachments are
not ACP wire content. The import stages no host transcript, so the replay cannot
prove them. Each ACP PASS line and `replay-result.json` reports these counts. Unknown
row kinds and tool rows with body bytes are refused. Unavailable ACP leaves keep
their captured config and follow the preserved-unavailable rules above.

Check required desk fields in an existing sanitized capture before booting DEV:

```bash
node evals/upgrade-restore/check-desk.mjs /tmp/upgrade-real/desk.json
```

The checker reads the file and reports missing fields across all recognizable
typed records in one pass. It also reports positions and key sizes for masked
fields within those records. Legacy captures can obscure the identity of an
optional parent field, which requires inspection before any repair. This pass
does not print values, modify the capture, or exercise the live import.

With that target DEV running, stage only through the dev wrapper:

```bash
CODETERM_INSTANCE=upgrade-restore-real CODETERM_API_PORT=<dev-port> \
  bash evals/upgrade-restore/run.sh stage /tmp/upgrade-real/desk.json <health-build_sha-full> /tmp/upgrade-real
```

Import refuses PROD, an unnamed DEV, or a desk owning PTYs. It imports the typed
desk and sanitized Plan store and returns `restart_required`. A 200 response is
not a restore verdict. Before import, `stage` persists `general_agent.enabled = false`
through the dev-pinned config CLI so General does not start against the fixture-only
provider after restart. Stop/start this named DEV using the dev-run skill so the
current build loads committed storage, then require ready state and history:

```bash
CODETERM_INSTANCE=upgrade-restore-real CODETERM_API_PORT=<dev-port> \
  bash evals/upgrade-restore/run.sh verify /tmp/upgrade-real/desk.json <health-build_sha-full> /tmp/upgrade-real 90
```

Repeat with `upgrade-restore-worst`, its isolated port and `/tmp/upgrade-worst`.
The replay composes the DEV connection once through the bench lib (`dev_resolve`,
target and identity assertions, `dev_run`), refuses non-`upgrade-restore-*`
instances and ports 7685/7686, then reads health, providers and every tab's
selection, inspect and chat in-process (`transport.mjs`). Selection uses the same
`/api/tabs/{id}/select` route as a client opening a tab, which wakes lazy restore.
The `/focus` route only highlights a tab and does not activate it.
Only stage's config and
import mutations use `dc`. A shell plus lib resolution per read costs seconds
each and exhausted the deadline before any tab verdict.
Each verifier has one bounded failure deadline (maximum 120 seconds). It waits
for CLI/process completion and provider runtime protocol handles, not elapsed-time
readiness. It checks build SHA, every captured leaf's role/provider/session,
confirmed runtime nonce, loaded runtime epoch, completed history paging
(`agent_runtime_state.history = complete`; a loaded runtime keeps paging older
history in the background, and `failed` ends the wait), Worker attempt identity (exactly one
live own attempt, or for a finished Worker left open on a done/cancelled task, the exact
closed own attempt its binding names; missing or ambiguous attempts refuse), visibility
and consumed fake history. It also requires a changed daemon boot id and the
SHA256 of the staged fixture, so import without restart cannot pass. Failures name their tab and exact runtime reason,
including SizeLimit, binding incomplete, missing tab and deadline. Evidence is
`replay-result.json` and `provider-trace.jsonl` in the prepared root.

For the pre-fix comparison, use a build retaining the bench exchange API and CLI
instrumentation but excluding the three product repairs. Record that exact SHA
and which repair commits are absent; an old binary lacking instrumentation cannot
prove the regression. Expected failure is nonzero with the three named causes.
The post-fix SHA must pass both the real capture and worst cases. Store all four
receipts with the release evidence. Do not push an app release while any backing,
required ready state or receipt is missing. Frontend/plugin-only releases are
outside this app startup gate.

## Focused checks and current limitations

```bash
node --test evals/upgrade-restore/model.test.mjs evals/upgrade-restore/process.test.mjs evals/upgrade-restore/cli-result.test.mjs evals/upgrade-restore/transport.test.mjs
```

Canonical Rust selectors: `./build.sh test-one app api::session_exchange` and
`./build.sh test-one cli cmd::manifest`; rebuild CLI with `./build.sh cli` to
regenerate its contract artifacts before the manifest check.

The harness provides isolated fake Codex, Claude and ACP backings. It never reads
owner Claude credentials or session directories. A capture containing other
providers fails closed before replay. Hidden tabs omitted by
Domios's snapshot writer also fail closed because no persisted replay backing
exists. These failures require an owner decision or added backing; they are not
skips, and unit fixtures are not pre/post DEV proof. The capture command requires
a daemon that exposes the new export route; a new CLI cannot invent that route in
an older running PROD daemon. A daemon still emitting v1 full-history filler is
refused by the v2 CLI. Cross-platform
live replay remain canonical integration work.

Generated leaves read `LEAF_SESSION_ID_KEY` from the product's
`SplitNodeSnapshot::Leaf` contract in `codeterm-pty/src/session/store.rs` and
refuse generation if it no longer names an optional string field. Regenerate
worst-case and B4 documents after schema changes; B4's `worstCases` consumer
inherits the same contract.

Imported fixtures restore the typed snapshot and plans, not `live_tab_metadata`.
The snapshot writer excludes hidden tabs (`multiplexer/state/snapshot/mod.rs`),
and its leaf restore initializes `hidden = false`, `show_in_tabbar = true`.
The generated imported Worker therefore expects visible tabbar membership.
`live_tab_metadata` remains capture evidence checked by the verifier; it does
not request visibility changes during import. A captured hidden tab without
persisted backing remains unsupported and fails closed.
