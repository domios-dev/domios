# Draft helper inventory

Run from the repository root after the owner reviews/copies this directory to `evals/qa/`. All helpers are drafts, not installed gates. Generalized parameter versions below have only syntax checks; Joy's original fixed-fixture run supplies the behavioral seed, not live proof of these versions.

- `dev-session.sh`: source after the repository bench library; `qa_run LABEL dc ...` records the exact nonsecret command, stdout, stderr and raw exit separately, refusing evidence overwrite. Set QA_OUT to a fresh run directory. Do not use this logger for secrets, account login, web links or challenge-bearing Browser pages.
- `dev-request.mjs`: DEV-only JSON HTTP capture; GET on a narrow evidence surface and POST only to create a disposable cron. Body comes from a file, auth/caller from dev_run environment. It does not authorize a fixture or a new route.
- `browser-fixture-server.mjs`: external real-form tests come first. This controlled loopback fixture then exposes field states, SPA, iframe, popup and an event-gated navigation. Start in an owned `tab new --purpose dev --cmd ...` server utility; if that fixture has no Team, record its explicit owner and containment. Never start a compiler. Args: `--out ABSOLUTE_DIR [--port PORT]`; default port0 selects an unused port. Read its ready.json, confirm the actual HTTP page and pin process/tab IDs. No timers control readiness.
- `held-navigation-check.mjs`: DEV-scoped probe using dc inside a sourced Bash child. Args: `--bash ABSOLUTE_BASH --owner TAB --origin http://127.0.0.1:PORT --out ABSOLUTE_FILE`. Require a fresh snapshot of the fixture's Held navigation link before running. It waits on /gate, observes early click completion before releasing the real response, releases in finally, and then explicitly waits/snapshots. An early return records a mismatch; it does not decide whether the product promises implicit settling. No callback/live payload is replayed.
- `cdp-owned-page.mjs`: supplementary DOM capture on the same agent-owned Browser. First `dc --as-tab "$OWNER" plugin browser endpoint > "$OUT/endpoint.txt"`. Then `dev_run --as-tab "$OWNER" node evals/qa/tools/cdp-owned-page.mjs --endpoint-file "$OUT/endpoint.txt" --url "$OWN_PAGE_URL" --tab "$OWN_TAB" --phase install --expression evals/qa/tools/reset-observer.js --out "$OUT/observe-install.json"`. It refuses prod/external pages and ambiguous targets; source the bench lib first. Endpoint files are local control capabilities; keep them in the run directory and remove after capture. Never use global browser targets or a foreign Browser endpoint.
- `reset-observer.js`: function expression consumed by the CDP helper. Phase install wraps fetch only on the owned runtime reset path and records action/confirmed flags; phase read returns request counts and the visible usage dialog; phase restore returns evidence and restores fetch. Run restore in cleanup even after a failed UI command. It captures a web-mirror REST path, not native Tauri IPC. For native UI use a separate authorized transport observer.
- `history.md`: executed original evidence and the failed native selection probe, intentionally not a reusable driver.

Safe examples, after filling actual owned IDs from responses:

```bash
unset CODETERM_CLI_PATH
source evals/_lib/lib.sh
export QA_OUT="$PWD/target-check/evals/qa/unique-run"
source evals/qa/tools/dev-session.sh
qa_run health dev_get /api/health
qa_run form dc --as-tab "$OWNER" plugin browser snapshot
# Body file contains only the explicitly owned synthetic cron fields.
dev_run --as-tab "$OWNER" node evals/qa/tools/dev-request.mjs POST /api/crons "$PAD/cron.json" "$QA_OUT/cron-created.json"
```

All live changes require the caller's existing grant. No helper starts/stops an app, creates a named profile, sends a chat/bridge message, reads account secrets or consumes a reset. A bounded failure deadline can stop observation; it never makes a page ready. Parent reviews draft helper correctness and integration/catalogue registration before these are executed as a new gate.

## Catalogue utility

catalogue.mjs is a local metadata and release-record tool. It does not call DEV, production, Browser, or any live service.

Run its unit coverage with `node --test evals/qa/tools/*.test.mjs`. The explicit wildcard works on Windows, where `node --test evals/qa/tools` is resolved as a module path instead of a test directory.

    node evals/qa/tools/catalogue.mjs validate
    node evals/qa/tools/catalogue.mjs list --id CUR-001
    node evals/qa/tools/catalogue.mjs list --tier release-core --surface web --platform windows --area messaging
    node evals/qa/tools/catalogue.mjs plan 1.14.9
    node evals/qa/tools/catalogue.mjs matrix 1.14.9 target-check/evals/qa/1.14.9-run/results.json

catalogue.json is the only case listing. catalogue.schema.json defines its fields; results.schema.json defines a run envelope and the strict five-value verdict enum. The validator also checks fixed case sections, metadata agreement, area links, ID continuity, and indexed folders. The release plan starts rows as NOT RUN. The matrix writer preserves result verdicts verbatim, fills missing active targets with NOT RUN, and rejects duplicate target rows across result files.

Results belong under target-check/evals/qa/<stamp>/, with artifacts separated into target-check/evals/qa/<stamp>/<CUR-id>/. PASS and FAIL require evidence paths under that root. BLOCKED and NOT RUN require notes. OWNER-SKIPPED requires an explicit Owner decision note, which is repeated under the matrix's owner scope-outs section.

## Chat list frame recorder

`chat-painted-rows.js` is an outside-product Browser injection for the real DEV
app. It has no imports, product changes, transport, storage, timers or automatic
interaction. Nora owns the DEV window and verifies its build before injection.
Read the file and evaluate it through the existing Browser/CDP connection before
opening the target chat. Do not start a fixture app in place of the real app.

Supply the host oracle through Browser evaluation, stripping content first:

```js
__chatPaintProof.start({
  rootSelector: '[data-testid="tab-session-chat"][data-tab-id="QA_TAB"] .ct-chat-surface',
  rows: hostRows.map(({ id, type }) => ({ id, kind: type })),
  loadedIds: expectedLoadedHostRows.map(row => row.id),
  undelivered: undeliveredSendIds,
});
```

Then perform the authorized opening/return action. The script records every
animation-frame DOM sample, including empty opening frames, mounted overscan
and the subset intersecting the chat viewport. Each entry contains only IDs,
closed kind enums, ordering, frame/time numbers and booleans. It never reads
message text, HTML, titles, props, aria labels, URLs or browser storage. Extra
fields in oracle objects are discarded. Keep the Browser visible throughout.

The host oracle is independent of the window. Update it with
`__chatPaintProof.host({ rows, loadedIds, undelivered })` when an acknowledged
host operation changes the expected list, before the corresponding UI action.
Do not derive expected IDs from the DOM or allow stale delivered receipts as
undelivered. IDs already represented by a loaded row occur once in the expected
list; only otherwise unrepresented undelivered IDs belong at the end.

Mark protocol phases with `__chatPaintProof.mark(phase)`: `opening`,
`waiting-page`, `page-ready`, `streaming`, `older-page`, `quiet`. A quiet mark
means QA observed the operation's host completion; time passing never establishes
readiness. After completion, mark `quiet` and await
`__chatPaintProof.finish()`. It records the next two real frames, stops the RAF
loop, and returns the structured evidence. `result()` reads intermediate
evidence; `stop()` aborts without claiming quiet. No screenshot is taken by the
helper; capture one through Browser alongside the JSON.

The four rule results are separate:

1. No duplicated row IDs in any mounted frame.
2. No pair reverses its observed order, even after disappearing and returning.
3. Every row belongs to that frame's host oracle or its undelivered set.
4. The final mounted IDs equal the independently supplied loaded range plus
   its unrepresented undelivered tail, in order.

Rules 1–3 also check mounted overscan, which is stricter than viewport-only
observation. A failure includes its frame and IDs. A passing result requires a
visible, unambiguous root, a quiet finish, and equal final consecutive samples.
There are explicit bounds on frames, host versions, pair history and failures;
overflow, hidden-page frames or sampling failures make coverage unproven.

Virtualization and tool folding are explicit proof limits. If the oracle names
the whole loaded page but some host IDs are not independently mounted, rule 4
is **UNPROVEN**, with missing IDs, rather than silently accepting a subsequence.
Unexpected final IDs fail. To prove an exact mounted range, obtain that range
from the host, not from observed DOM IDs. This does not establish equality for
the rest of an unmounted loaded page; pair it with the complete-list hook oracle.
The samples are DOM observations at RAF, not compositor screenshots or React
commit traces. Layout work later in the same rendering opportunity can differ;
keep the full commit trace from the hook proof as separate evidence.

Use the same recorder for cold open, hidden return, daemon restart, provider
switch, streaming, older pages, two windows, mesh and phone-width scenes, and
for Claude, Codex and a terminal/ACP provider. Each has its own host oracle,
build identity and result; one scene does not qualify the others.
