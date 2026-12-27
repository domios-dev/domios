# @codeterm/plugin-sdk

SDK for authoring [Domios](https://github.com/domios-dev/domios)
plugin **logic** in TypeScript.

A Domios plugin's logic half runs in a confined QuickJS VM and talks to the
host only through the injected `host.*` API. This package gives you the typed
contracts for that surface — the `host` global, and the capability interfaces a
plugin can implement. Type imports have zero runtime weight. The optional pure
diff helpers are bundled only when imported as values.

For plugin-owned storage, use `host.dataDir()`. `host.expandHome("~/.domios")`
and paths beneath `~/.domios/` resolve to the running instance's data directory,
including development and named instances. Other `~/` paths use the user's home;
the former product directory has no special mapping. Filesystem grants still apply after expansion.
The SDK package name and `CODETERM_*` host environment variables remain the
public technical contract; they do not select a legacy data root.

## Local usage accounting

`usageAccounting()` selects transcript, completed runtime response, or unreported
accounting. A runtime adapter may override it with the pure
`runtimeUsageAccounting(context)` hook when its authenticated session protocol owns
the choice. Unknown protocol or binding evidence returns `unreported`; an absent
file alone never establishes runtime authority. Transcript source discovery must
identify the exact applicable session. The local ledger retains that session's
accounting authority across reloads and later source discovery.

A chat backend may expose the read-only `completedUsage(sessionId)` hook. It returns
at most 1024 `CompletedUsage` records from that exact session, containing stable
response identities, actual token counters, completion timestamps in epoch seconds,
and the model used for each response when available. Persist this metadata before
publishing completion. Do not return incomplete requests, conversation payloads,
or a token split inferred from a total. Return all retained completed records;
the host deduplicates them through the local runtime usage archive.

Completed polls trigger metadata reads once per observed transcript cursor.
Failed metadata reads leave Chat success and the accounting read cursor intact;
the next idle poll can retry. Providers without the hook incur no metadata call.
These hooks add no host I/O, network, SQLite, or environment authority.

## Host I/O jobs

HTTP/SSE GET request parameters may use `responseFields` to keep named top-level
response fields and selected object members of their array entries. Members may
be bare keys or JSON Pointers into objects (at most eight segments and 4096 bytes).
Pointers preserve their object structure and use `~0`/`~1` escaping. Existing
transport and runtime byte limits still apply. This lets a provider select the
exact model's capability without marshalling unrelated catalogue metadata into
QuickJS; it grants no new origin, filesystem, SQLite or environment access.

Every plugin must declare `hostIoJobs: true`; Domios 1.20.0 refuses false or
omitted declarations before evaluating the bundle. `hostApi` remains 2. Plugins use
`host.io(request, then)` for blocking host operations. The host releases the VM
before running a job and resumes exactly that invocation's continuation once.
`host.io.run(steps)` drives a generator; nested helpers use `yield*`:

```ts
import { defineProviderIo, type HostIoSteps } from "@codeterm/plugin-sdk";

function* readOwnFile(path: string): HostIoSteps<string | null> {
  return yield* host.io.fs.readFile(path);
}

function readSettings(path: string): string | null {
  return host.io.run(readOwnFile(path));
}
```

The job owner checks the original sandbox, canonical paths and captured host
authority. Jobs grant no additional filesystem, environment, credential or
service access. Each yielded request is admitted once. When worker capacity is
saturated, jobs wait in submission order within their call's deadline, a
cancelled call's queued jobs are dropped unstarted, and a bounded per-plugin
queue refuses overflow. There is no synchronous fallback, and cancellation never
replays an effect. A started native
operation can outlive cancellation, retains its bounded worker capacity and
invocation-owned file locks until it exits, and produces an unconfirmed outcome
when its effect cannot be observed. Late completion cannot resume a cancelled
or replaced invocation. A call that starts an I/O job must await it.

The legacy synchronous bindings and SDK types are removed: filesystem, SQLite, process,
network, credential and service bindings. Pure path, string, JSON and manifest
helpers remain synchronous, including `host.fs.expandHome` and `host.expandHome`.
The `host.fs` namespace exposes only that pure path helper. `host.io.fs` provides generator equivalents for
filesystem operations; `host.io.exec` and `host.io.fetch` await their existing
host-owned process/network jobs. Pure provider exports need no generator.
HTTP streaming jobs honor an explicit `timeoutMs` up to 600000 ms; ordinary
fetch requests remain capped at 30000 ms. Both default to 5000 ms, and a
physical decision deadline can shorten either bound. A timeout never permits
replaying a request whose delivery is uncertain.
Foreground exec captures at most 131072 bytes per stdout/stderr stream. An
oversized stream returns `error: "output_too_large: ..."`, `truncated: true`,
and `outputTooLarge: {stream, limitBytes, actualBytes}` alongside the exit code
and bounded output. Check the error before parsing stdout. No per-call option
raises this bound; project or page output in the subprocess. Calls also allow
at most 256 host I/O continuations; batch repeated reads such as secret lookups.
An existing process failure or timeout keeps its error alongside the size metadata.
Oversized output does not prove an effect failed; never automatically replay writes.
Use `defineProviderIo` at the export boundary. It drives effectful generators
while pure exports return synchronously. Continuation callbacks may delegate to
generators; a resumed iterator is never rebuilt. Shared-file read/modify/write
operations use invocation-owned file locks across yields; `ioFileTransaction`
acquires ordered locks with fail-fast contention and releases them on completion.
`sqliteQueryNullable` preserves unknown/unavailable separately from an empty
successful query. The non-nullable query helper returns an empty array instead.

### Append-only logs

Domios 1.24.1 adds three optional `host.io.fs` methods for logs that a plugin
never reads or rewrites whole. Older hosts lack them, so detect each one with
`typeof host.io.fs.<name> === "function"` and keep a fallback.

- `appendFile(path, contents)` opens with create+append, creates missing parent
  directories, and returns `true` only when every byte was written. It uses the
  `writeFile` sandbox and effect checks. After `false`, treat the file tail as
  unknown and continue in a new file.
- `readFileRange(path, offset, maxBytes)` reads at most `maxBytes` (4 MiB, as
  `readFileTail`) from `offset` with a seek and returns
  `{text, offset, bytes, size, eof}` or `null` for a denied, missing or
  non-regular file. A start inside a code point moves `offset` forward; a window
  that ends inside one leaves it out of `bytes`. Continue at `offset + bytes`;
  `maxBytes` of 4 or more always advances it. Other invalid bytes decode as
  U+FFFD. A file that shrinks under the read reports `eof: true` where the read
  ended.
- `fileSize(path)` returns the byte size of a readable regular file, or `null`.

Ordinary calls have bounded admission, an absolute operation deadline and
cancellation; every VM frame of a call shares that deadline. Immutable
capabilities remain outside VM execution.

`agentReadOnlyVerbs` lists exact `onAgentCommand` names whose external operations
only read data (for example chat lookup). The host uses this declaration only
for interruption reporting: these commands return an unavailable read result
instead of write uncertainty. It adds no grant, replay or automatic retry.
Leave sends, login, account selection and commands that settle pending writes
out of this list. Undeclared commands retain write uncertainty. The host serves
`help`, `--help` and `-h` from the plugin's declared verbs and bundled agent guide
without executing its command handler.

The synchronous host APIs remain a **legacy surface in 1.19** for external
capability plugins pending their own migrations. Native synchronous callbacks
are **not cancellable**. A stuck legacy callback holds that plugin's own VM;
provider registry locks are released before callbacks, and other plugin VMs
remain independent. A bytecode deadline does not stop a native callback.
These legacy APIs are not a bounded substitute for `host.io`.

`capabilities.localRecordingTrigger` declares a USB vendor/product and HID
usage-page/usage tuple. It permits a host-owned `receiverTarget` tab-menu item
without a webhook receiver. `local_recording` needs an explicit persisted user
grant; requesting it in a manifest, system trust, and dev mode do not grant it.
`host.localRecording.status()` and `setEnabled(boolean)` address only the calling
plugin. Enabling arms the trigger without recording. With the same declaration
and user grant, `listInputDevices()` exposes the host's existing input inventory,
`selectDevices({inputId, collectionId, microphoneId})` selects and persists this
plugin's identities on this machine, and `savedSelection()` reads only its own
saved choice. The plugin owns device choice; the host validates the declared input
at subscription setup and freezes an authenticated ready recipient at
START, transcribes with the configured voice stage, and admits ordinary tracked
voice through the existing permission/text pipeline and client token.

Plugins may export synchronous `onPermissionChanged(event)` to observe an
approved grant after it is persisted and applied. The event is
`{ permission, allowed: true, source: "install" | "action" | "settings" }`.
Install and update consent uses `source: "install"`; a plugin can initialize
itself there. An action-time grant uses `source: "action"` and the original action
still retries once, so the callback must not separately activate that action.
The callback receives only its own allowed permission; Not now and revocation
emit no approval event. This callback grants no additional host access and may
return `{ error }` if initialization fails. A missing export is a no-op.

An explicit closed recipient stays stale until the owner clears or replaces it.
General resolves only at START when there is no explicit selection. Cancellation,
device loss, grant revocation on reload, and unload invalidate subscription and
capture generations. Linux and web capture are unsupported. The SDK exposes no
raw HID, audio, capture lease, transcript commit, or arbitrary
recipient sender. Windows/macOS adapter and desktop recorder implementation belong
to the host; the declaration alone does not prove hardware capture or delivery.
Input inventory currently contains Windows HID receivers, with the native device
path as identity and fallback label. macOS/Linux inventory returns an empty list.
Microphone IDs are supplied by desktop media-device enumeration. Generic audio
inventory and device-change subscriptions require further host support.

```ts
import type { PluginModule } from "@codeterm/plugin-sdk";

const plugin: PluginModule = {
  statusBubble(ctx) {
    if (!ctx?.cwd) return null;
    return host.exec.async({ bin: "git", args: ["-C", ctx.cwd, "rev-parse", "--abbrev-ref", "HEAD"], timeoutMs: 4000 }, (r) =>
      r.code === 0 && !r.error && !r.truncated
        ? { label: (r.stdout || "").trim(), tone: "default", action: "openPanel:view:my-plugin" }
        : null);
  },
};

export default plugin;
```

Build it to the QuickJS-compatible `plugin.js` with Domios's `build-plugin.mjs`
(esbuild, CJS, `module.exports.default`). QuickJS has no `console`/`fetch`/timers —
stay on the `host.*` surface. See the Domios plugin authoring guide for details.

Return `host.exec.async(opts, continuation)` from a hook to release the VM while
the subprocess runs. It uses the same binary allowlist, host identity environment,
and detached-log write policy as synchronous `host.exec`; it grants no additional
filesystem, SQLite, or environment access. Its event wait has a five-second failure
deadline. Each output stream retains at most 128 KiB, with `truncated: true` when
bytes were discarded. Keep `timeoutMs` below the event deadline and retain the last
successful display on errors or truncation. Hooks return continuations, not Promises.

The host snapshots callable exports when the bundle evaluates; methods added later are invisible until a bundle reload includes them.

The Stop button reaches a plugin-owned chat backend through the optional
`cancelTurn(sessionId)` export, called on that session's own VM. Returning nothing
or `true` reports the turn cancelled, `false` or `{ cancelled: false }` reports nothing
to stop; a backend without the export reports nothing cancelled. The host wakes the
session's poll loop afterwards so the stopped turn settles at once.

A plugin-owned chat backend confirms `closeSession` with
`{ sessionId, processExited: true }` only after that exact session's owned
processes have exited. Return `host.awaitJob(jobId, continuation)` when closure
needs asynchronous work. Missing, failed, foreign-session or incomplete receipts
refuse task respawn. A host-owned `agentRuntime` uses the host's pinned process
exit observation instead. No additional subprocess or sandbox authority is granted.

Exports: `Host`, `HostFs`, `HostShell`, `HostPath`, `DirEntry`, `ExecOpts`,
`ExecResult`, `FetchOpts`, `FetchResult`, and the capability contracts
(`PluginModule`, `StatusBubble`, `GlanceView`, `ViewNode`, `ViewCall`,
`AgentProvider`, `SecretBackend`, `Transcriber`, `Converter`,
`GraphNodesManifestCapability`, `EventSourceDeclaration`, `NodeSchema`,
`DecisionModelCapability`, `DecisionModelInfo`, `DecisionRequest`,
`DecisionAnswer`, `DecisionPrimitives`, `DecisionQuestion`, …).

`recordedTextDiff(path, oldText, newText)` maps explicit old/new evidence into
FileDiff records. Both strings are required. Ranges are relative to the recorded
fragment and marked `truncated`; missing file context or creation evidence is
never inferred. CR characters are preserved. `recordedPatchDiff(path, patch,
kind)` retains unified hunk coordinates and rejects incomplete hunk counts.

## Graph nodes and the converter capability

Declare media conversions and event sources under `capabilities.graphNodes` and
export `convert(request)` for the conversion edges:

```json
{
  "capabilities": {
    "graphNodes": {
      "converters": [{ "from": "audio", "to": "text" }],
      "eventSources": [{
        "kind": "telegram.message",
        "title": "Telegram: new message",
        "params":  { "type": "object", "properties": { "chat_id": { "type": "string", "maxLength": 128 } }, "required": ["chat_id"] },
        "payload": { "type": "object", "properties": { "text": { "type": "string", "maxLength": 16384 } }, "required": ["text"] }
      }]
    }
  }
}
```

`convert(request)` receives `{ inputPath, from, to, outputDir, language?,
deadlineMs }` and returns `{ text }`, `{ path }` (a file inside `outputDir`),
or `{ error }`. The host chains conversions across plugins from the declared
edges alone, so a plan never depends on which plugin serves a step.

`params`/`payload` use a closed schema subset: an object of scalar
(`string` | `integer` | `number` | `boolean`) or one-level scalar-array
properties with optional `description`, `enum`, `maxLength` (<= 65536) and
`maxItems` (<= 256); at most 32 properties. `$ref`, combinators
(`oneOf`/`anyOf`), `patternProperties` and nested objects are refused at parse.

## Blueprint step declarations

`GraphNodesManifestCapability.steps` accepts up to 32 `BlueprintStepDescriptor`
records. A plugin may declare specialized nodes and a general node whose model
and parameters are selected by its own bounded schema. The host never knows
supplier models or endpoints.

```ts
import type { BlueprintStepDescriptor } from "@codeterm/plugin-sdk";

const generate: BlueprintStepDescriptor = {
  contractVersion: 1, revision: 1, id: "fixture.generate",
  title: "Generate", description: "Generate an output from a prompt",
  params: { type: "object", properties: {
    model: { type: "string", enum: ["small", "large"], maxLength: 16 },
  }, required: ["model"] },
  inputs: {
    prompt: { kind: "text", minItems: 1, maxItems: 1 },
    references: { kind: "image", minItems: 0, maxItems: 4 },
  },
  outputs: { image: { kind: "image", minItems: 1, maxItems: 1 } },
  outcomes: ["done", "failed"],
  lifecycle: { reconcile: true, cancel: true },
  effects: { sideEffects: true },
};
```

Export `blueprintSubmit` and the declared optional `blueprintReconcile` and
`blueprintCancel` methods from `BlueprintSteps`. Requests carry host-owned
operation identity and attribution. An uncertain submit is never replayed;
reconciliation and cancellation refer to the exact persisted job. Invalid
responses retain a valid returned job identity for later observation.

The host reserves `unknown` and `canceled`; other bounded declared outcomes route
the graph. Parameters and JSON ports use closed bounded schemas. Text, JSON,
file, image, audio and video ports declare cardinality. Media outputs use
`{kind: "media_source", id, media}` for an existing plugin-owned artifact.
`mediaFile` resolves it relative to the plugin data directory; generic files may
use `application/octet-stream`. Host handles are inputs only and require the
receiving step's explicit grant. UI frame tokens grant no run-input access.

YAML authors write `uses: fixture.generate` and `with:`. Apply pins the installed
descriptor revision. A built-in node bound to `read.out.text` receives the plain
string, JSON value or confined file path; multi-item ports supply arrays.
Commands receive that value on stdin, with JSON values encoded as JSON.
Plugin-to-plugin bindings retain typed run-media handles. Durable held runs
reconcile their exact job through the Blueprint monitor and resume at the cursor.

## Decision model capability

Decision adapters may expose `selectModel(id): boolean` to apply a catalogue model immediately (modelId must report the selected id), and `metadata()` for display_name, help_url, server_address and settings_url. Metadata must never contain credentials. Without selectModel, the host only accepts the model reported by modelId.

Declare `"decisionModel": true` in `plugin.json` and export `primitives()`,
`models()`, and `decide(request)`. `models()` returns entries with `id` and
`display_name`; the host uses them for the supporter model picker. A request
carries `state`, `instructions`, and a tagged
`question` (`choice`, `noul`, or `score`). Answers use the same tagged JSON
shapes as the Rust decision types. Use `host.fetch.async` for network calls so
the host can serve other candidate decisions while a request is in flight.

`decideQuestions(request)` is optional; without it the host asks questions
sequentially. Event observation adapters must also export
`supportsQuestionBatch() { return true; }` and answer the complete named question
set using at most one physical HTTP request. Merely exporting `decideQuestions` does not
declare batching. The host counts actual `host.fetch` transport attempts,
including async and stream calls, and enforces the event's request deadline and
one-request limit. A local decision with no HTTP call spends no request budget.

Decision adapters that provide calibrated choice probabilities may export
`supportsCalibratedChoiceConfidence() { return true; }`.

Bare `true` means the token is optional and remains readable by older hosts.
For a required or token-free adapter, use
`"decisionModel": { "tokenMode": "required" }` or
`"decisionModel": { "tokenMode": "none" }`; the object form requires
`minCodeterm: "1.12.4"`. An optional object declaration is also accepted.
Domios stores tokens host-side and attaches a bearer header only for an
allowed `host.fetch`, `host.fetch.async`, or `host.fetch.stream` request on
1.12.4 hosts. This uses the existing `hostApi: 2` contract and needs no plugin
opt-in. Plugin code never receives the token; older hosts do not add the header.

```ts
import type { DecisionModelCapability, PluginModule } from "@codeterm/plugin-sdk";

const decisionModel: DecisionModelCapability = {
  primitives: () => ({ choice: true, noul: true, score: true }),
  models: () => [{ id: "loaded-model", display_name: "Loaded model" }],
  decide(request) {
    const encoded = JSON.stringify(request);
    return host.fetch.async(
      {
        url: "http://127.0.0.1:1234/decision",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: encoded,
      },
      (result) => {
        if (result.error || !result.body) throw new Error("decision request failed");
        return JSON.parse(result.body) as ReturnType<DecisionModelCapability["decide"]>;
      },
    );
  },
};

const plugin: PluginModule = { ...decisionModel };
export default plugin;
```

### Selected receiver status

`capabilities.receiverStatusQuery` declares one immutable HID status request (2–64bytes), application-collection usage and reportID. `host.localRecording.statusReport()` exchanges only that declaration with a sibling collection belonging to the exact selected receiver; persisted `local_recording` grant and current selection/availability are checked before and after IO. No device path or request argument is exposed. The plugin owns decoding, connection/battery semantics and `statusBubble`; unsupported platforms or unavailable status return a refusal. `TabContext.tabId` identifies the host-supplied bubble recipient.

`localRecordingTrigger.button` supplies the selected interface/collection, report schema, approved singleton button usages, press usage and duplicate window. Native adapters validate that declared shape instead of branching on manufacturer identity. A missing native mapping remains unavailable.


## Context compaction

An initialized runtime may declare `sessionCapabilities.compact: true` for its
native `control` action `compact`. Alternatively, `compactCommand` names the
exact command that must also occur in that bound session's advertised commands.
The provider validates that advertisement again before invoking the protocol
command; it must not prepend bootstrap instructions or substitute a summary prompt.
Core routes neither option through ordinary Chat sends. Unsupported sessions refuse.
An operation acknowledgement means requested; native stream events establish
compacting, completion or failure. Completed records retain their native identities
when projected from history. Host context reinjection runs only where its native
operation is declared; providers otherwise retain their own session instructions.

## Turn-scoped runtime requests

A stdio provider can declare `agentRuntime.turnScopedRequests: ["submitTurn"]`
when its submit request replies at the end of the turn. Its request must carry
an exact `call.target` with the bound `threadId` and a valid provider-owned
`turnId`. The target is host metadata and is not added to the wire payload.

An agent that takes input into its running turn reports `midTurnInput: true` in
its `initialized` result. The host then submits during that turn with
`activeTurnId` set; a request whose `call.target.turnId` equals it joins that turn
and answers in its own reply. Return a `refused` step with `beforeAcceptance: true`
only when the agent proved it did not take the input; the host holds it for the
next prompt. Any other failure stays uncertain and is never resent.

`midTurnReply` beside it states what that reply proves. Without it the reply is the
delivery evidence. `"queued"`: the reply proves the write only and must come at once;
emit `sendEvidence` for the running turn when the model reads the input. `"turn"`:
the joined request is another prompt that replaces the running one at the agent. The
host keeps the first request as the turn's owner, hands `runtimeResponse` only the
reply that ends the turn, and reports in `streamWindow.turnRequests` the sequence
after which each joined prompt was accepted (`acceptedAfterSequence`). Acceptance is
not reading. In both modes the send has no deadline: without evidence the end of the
turn leaves it unconfirmed, and it is never resent. A prompt the agent took in before
its turn was stopped stays in `turnRequests` under its old `turnId`; emit `sendEvidence`
with that `turnId` when a later turn's output proves the model read it.
An optional pure `runtimeReplyEndsTurn(ctx, op, state, reply, throughSequence)` may identify a terminal
reply from the request that opened the turn. The host calls it after applying that
reply's preceding stream frames, before following joined replies. `throughSequence`
is the last stream sequence before that reply. The stdio reader pauses at the reply
until this hook finishes, so newer frames cannot replace its evidence. A true result
must pin that request's terminal state for `runtimeResponse`; ingress resumes after
the hook, before the host waits for any other control operation.
Return true only
for a terminal condition owned by that request; `runtimeResponse` must then publish
its final state. The host settles unproven joined input as uncertain and retires the
transport so untagged late text cannot reach a successor turn. Missing hooks return
false. This hook adds no filesystem, SQLite, environment or network authority.
When a stop makes the agent give written input back, emit `sendWithdrawn` before the
turn's end, but only with proof that the model never read it. The send then fails as
`withdrawn_unread` and Chat offers to send it again.

For an HTTP/SSE provider with `completionEvents: true`, a joined request's reply
acknowledges admission only. Original execution completion retires the live
request, including a lost reply. Up to eight late write witnesses and their
claims remain available for exact provider evidence; eviction leaves the
original input uncertain and never replays it. This bounded retention cannot
consume live request admission. This input request never owns foreground
activity, completion or cancellation of that execution. A reducer must prove
actual consumption, not queue admission, and attribute it to the execution whose
authenticated event ordering contains it. A successor execution receives its own
turn identity; ambiguous consumption remains unconfirmed and never replays.

The write receipt releases the submit gate with a written/awaiting-evidence
outcome, displayed as `submit_unconfirmed`; it does not invent delivery. The first
validated own-session `sendEvidence` may confirm that send later. The host retains the pending RPC under that
session, binding nonce, epoch and turn, and routes its eventual reply through
`runtimeResponse`. The reply settles the turn; it never proves delivery or
permits replay. Process exit, pipe closure, restart and tab closure end the
pending request with a visible failure. Cancellation has one bounded grace for
the completion reply, then settles interrupted with a visible notice. Ordinary
request and operation deadlines continue to apply to undeclared operations.
This declaration grants no new filesystem, environment, network or host API
authority.

A runtime that also starts turns without any host request declares
`interrupt.agentStartedTurns: true`. It must report the start and the end of
every such turn through `turnState`. Stop then interrupts that turn and waits for
its reported end; without the declaration, a turn no request owns ends in the
host at once. `unwrittenRefusalCodes` lists the JSON-RPC error codes a submit
returns only before its prompt reaches the agent. Such a refusal, returned with
`beforeAcceptance: true`, fails the send with its reason and lets the owner retry
it. List no code that a busy agent may return for a prompt it still records:
every other refusal stays unconfirmed and is never resent.

For declared turn-scoped reducers, `RuntimeContext.streamWindow` supplies aligned
`frameSequences` and `turnRequests` containing the send/turn identity, the
exclusive `afterSequence` captured at the write boundary, and a `written` receipt.
All frames still reach the reducer. The provider uses this metadata to preserve
previous-turn chunks and session controls while attributing only postwrite
updates to the new prompt. These host-only values add no wire fields or I/O
authority.


## Incremental runtime rows

Emit `chatItem` for the first content of a row, then `chatItemAppend` with
`threadId`, `itemId`, `content` and `offset`. The offset is the UTF-8 byte length
of the content already emitted for that row. The host appends only when the
exact thread, row and byte offset match its retained row, then publishes the
updated row through the ordinary chat path. A missing row or mismatched offset
produces a visible notice without changing the retained content. Loading replay
starts each row again with `chatItem` and the same deterministic ID, so it replaces
the previous projection before appending. Reducer state should retain offsets
and bounded metadata instead of message bodies. This event adds no host I/O or
filesystem, environment, network or session authority.

Tool cards can use chatItemPatch to merge optional fields into the exact retained
tool row while preserving its identity, sequence, type, content and absent fields. Missing cards produce
a bounded notice rather than a partial replacement. Append admission also requires
the retained row's active turn, or history loading; a failed append emits at most
one notice per row and epoch. The plugin has no append-failure feedback signal.

Runtimes declaring neither readHistory nor storedHistory use a host transcript
snapshot at turn settlement. The existing off-thread history writer retains only
rows, within the existing row/window limits, and atomically replaces the previous
snapshot. It restores row IDs/order before resume. RuntimeContext.restoredRowOrdinal
is the next persisted source-row ordinal, a conservative lower bound for new
turn ordinals across restart; it exposes no transcript bodies or new I/O authority.
Providers declaring remote or stored history keep their existing history path.

Fallback transcript I/O failures log once per session and operation, then allow
runtime startup and turn settlement to continue. Binding changes still supersede
a restore.


### ChatBackend history paging

A backend that keeps its transcript in its own append-only log declares
`capabilities.chatBackend.historyPage: true` and exports
`historyPage(sessionId, cursor, limit)`, returning `{messages, cursor}`. The host
calls it on scroll to top, or once to fill a short view: one page per request,
one request at a time, never on a timer, and only for an awake tab's open session. `cursor: null` asks for rows older than `poll` still
returns; each page holds rows strictly older than its cursor, oldest first, with
the `id`s they had live, and `cursor: null` in the reply means nothing older
remains. `limit` is 1 to 200; a page may exceed it by 16 rows to keep one record
whole. Cursors are opaque and valid only for the session open that issued them; throw
`"session is not open"` or `"invalid cursor"` for a foreign request. The host
refuses an oversized page, an empty cursor or a cursor that does not advance,
and drops history-gap rows a page carries: gap rows are host-owned.

### Persisted ChatBackend input boundaries

A backend implements all three optional synchronous ports to support durable
follow-ups: `inboundBoundary(sessionId)`, `consumeInboundBoundary(sessionId,
request)` and `inboundBoundaryStatus(sessionId, boundaryId)`. Missing any port
leaves this capability disabled. The host retains the actual opening adapter and
validates its own tab/session/nonce before invoking it.

A ready boundary identifies the session, binding nonce, boundary ID, target run,
round and kind. `domios_result` additionally identifies a genuine completed own
native Domios call and its persisted result row; it pauses before the next model
request, after every sibling call has a matched terminal result. The host also
observes the exact call/result rows (`toolId` and result row ID). Prose and
ordinary file/shell results are not this boundary. `idle` names a fresh target run
(first run is 1, round is 0); consumption there never claims to join the prior run.

The consume request repeats the identity plus ordered `{sendId,text}` claims.
Persist the original IDs, their user-context append and the immutable receipt
atomically before returning `consumed`, publishing user rows with those original
IDs, or advancing the next model step. An empty native batch returns `released`
and resumes; an empty idle batch does not advance a run. Repeated IDs with
changed input are refused before acceptance. The host sends claimed text once.
`refused_before_acceptance` must repeat the exact boundary identity and may return
either an empty `sendIds` array or the exact requested IDs in order. Other IDs do
not establish a zero-write refusal.
Exceptions after a save attempt remain uncertain. A status read carries only
boundary identity and must not replay text. Only an exact persisted receipt can
confirm consumption; admission, enqueue success and model prose cannot. Host
claims and receipt metadata are bounded independently of live prompt admission.
This port accepts bounded plain text; attachments, captures and prepared body
leases require another supported input surface.

Opening context keeps layers explicit: `ctx.systemPrompt` is the opaque
host-owned Domios context; `ctx.customPrompt` is the replaceable custom section.
ChatBackend config producers use `hostSystemPrompt` and `customPrompt`, never
`config.systemPrompt`. An explicit `promptMode` may select `normal` or
`full_custom`; it never broadens tool policy or daemon authority. The harness owns
its base identity/tool/policy layer and its one ordered composer. Native runtime
instruction bytes remain a separate host contract.
