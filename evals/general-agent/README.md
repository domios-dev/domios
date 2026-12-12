# General Agent provider matrix

This bench validates the real first-run General Agent path against a clean dev
profile. It uses only the authenticated dev API on port 7686 and subscribes to
SSE before launch. It never targets prod, invokes Playwright, polls, sleeps, or
treats elapsed time as successful readiness.

Run one provider per newly created `~/.codeterm-dev` profile:

```powershell
$env:GA_PROVIDER='claude'; npm run test:general-agent-provider
$env:GA_PROVIDER='codex'; npm run test:general-agent-provider
$env:GA_PROVIDER='opencode'; npm run test:general-agent-provider
$env:GA_PROVIDER='cursor'; npm run test:general-agent-provider
```

Claude, Codex, and OpenCode must:

1. replace the untouched Get started surface;
2. bind an authoritative session; providers with a system-prompt channel carry
   bootstrap there and create no interactive PTY delivery, while providers
   without one confirm the fallback delivery;
3. produce a first assistant reply;
4. restart with the same Tab and session, a new PTY, and produce an exact
   post-resume reply.

Cursor is intentionally launch-only because a limited account may not produce
a model reply. It must still reach `agent_ready`, bind a session, and use the
delivery surface declared by its provider capability.

The runner refuses a reused profile. Before each invocation, stop dev with
`.\build.ps1 kill`, preserve or remove only `~/.codeterm-dev`, then start a
fresh visible dev instance with `.\build.ps1 dev`. Never remove
`~/.codeterm`, which is prod.

## First-run wording and Guide navigation

`evals.json` includes first-run ids 14–16. They replace user-facing output with
opaque fragment tokens and judge the localized native choice, terminal
introductory question turns, direct task handling and ordering: substantive
help on a concrete request or selected next action, deleting `bootstrap.md`, then
`bootstrap:setup-complete`, then a single `bootstrap:post-setup-supporter`.
Identity files are unnecessary. A finished flow must not repeat onboarding after
reload or a provider switch. No expectation asserts the announcement's prose.
The host supplies a bounded validated locale using its existing OS locale reader;
the bootstrap never runs shell-based language detection or preliminary tool calls.
General introduces itself by name and uses natural conjunctions in area labels.
Two introductory actions use the same first-run variant as the four-area choice,
rendered as calm pills without ordinary card chrome. Introductory options name
outcomes rather than applications or integrations, even if a catalogue is
present. The greeting, direction-only selection and other clarification turns
stop at their question or choices and wait, without cleanup or Guide. Concrete
requested work may use tools under the normal authority rules. Only substantive
help on that work permits cleanup and the once-only Spinal Cord Guide note.

The bootstrap is delivered alongside the General Agent instructions. Evaluating
only `bootstrap_instructions.md` against the existing machine-control cases
would omit their instructions. `prepare-prompts.py` reads the old arm from the
pinned revision and the new arm from current sources. It composes the GA primer,
GA template, shared CLI with its memory section removed, pad contract, child
recovery, framework rule and memory protocol through their production
substitutions. The `prompt_family` field selects first-run cases for the composed
bootstrap; existing mature-agent cases use the composition without bootstrap,
so first-run instructions do not override their scenario. It also composes the
spawned-agent primer with its pad and rendering fragments, matching its
production composition.

Isolated lanes author source only. The Orchestrator runs these commands in
canonical, serialized through the bounded runner. The fixed old revision below
is the Herald lane's unchanged prompt baseline; do not replace it with a moving
`HEAD~1` after merges.

```bash
python3 evals/general-agent/prepare-prompts.py \
  --baseline-ref a004b77d4c6c8d021231248b6390f2ee05bf90ce \
  --output-dir /tmp/herald-prompt-bench

TEST_CAP_SECS=3600 scripts/test-capped.sh --exec \
  python3 .agents/skills/prompt-evaluator/runner.py \
  --prompt-a /tmp/herald-prompt-bench/general-agent-old.md \
  --prompt-b /tmp/herald-prompt-bench/general-agent-new.md \
  --eval-set /tmp/herald-prompt-bench/general-agent-evals.json --runs 3 --no-cache \
  --report markdown

TEST_CAP_SECS=3600 scripts/test-capped.sh --exec \
  python3 .agents/skills/prompt-evaluator/runner.py \
  --prompt-a /tmp/herald-prompt-bench/bootstrap-old.md \
  --prompt-b /tmp/herald-prompt-bench/bootstrap-new.md \
  --eval-set /tmp/herald-prompt-bench/bootstrap-evals.json --runs 3 --no-cache \
  --report markdown

TEST_CAP_SECS=3600 scripts/test-capped.sh --exec \
  python3 .agents/skills/prompt-evaluator/runner.py \
  --prompt-a /tmp/herald-prompt-bench/spawned-agent-old.md \
  --prompt-b /tmp/herald-prompt-bench/spawned-agent-new.md \
  --eval-set evals/spawned-agent-primer/evals.json --runs 3 --no-cache \
  --report markdown

scripts/test-capped.sh --exec python3 -m unittest discover \
  -s evals/general-agent -p 'test_*.py'
scripts/test-capped.sh --exec npm run test:unit -- src/help
scripts/test-capped.sh --exec npm run test:unit -- packages/chat-ui/src/MarkdownBody
```

After canonical DEV succeeds and Iris reviews that exact build, run the affected
Welcome and choice selectors once:

```bash
scripts/test-capped.sh --exec npm run test:vitest -- \
  src/components/AgentPicker/AgentProviderPicker.test.tsx \
  src/components/AgentPicker/FirstRunGeneralPicker.test.tsx \
  src/components/AgentPicker/FirstRunGate.test.tsx \
  src/components/AgentPicker/useFirstRunAuthentication.test.tsx
scripts/test-capped.sh --exec npm run test:unit -- \
  packages/chat-core/src/dsBlocks \
  packages/chat-ui/src/blocks/ChoiceBlock \
  packages/chat-ui/src/blocks/registry
```

The canonical Rust verification owner also runs `test_bootstrap_template_renders_general_dir`
in `codeterm-service-core`. Workers do not build or run Rust checks in lanes.

Each A/B report contains the old and new arm, distinct live samples and delta.
Existing general-agent ids 1–13 and primer ids 1–7 must not regress. New
first-run ids 14–16 and primer id 8 must pass 3/3 on the new arm. The old arm is
expected to fail the new positive placement/navigation cases. Read sample
responses for any failed or flaky case; a judge timeout is not behavioral proof.
Record reports and the observed delta as a plan stride. A source edit or a
prepared prompt is not an executed bench result.

The offline test checks fragment marker uniqueness and placement after the last
setup action, plus the Guide directive's containment in that fragment. The
happy-dom Guide test renders the real Markdown and SettingsPanel, clicks the
native control and checks section selection, scroll, heading focus, repeat
navigation and unknown-id fallback. It rejects inline text, quotes, code fences
and controls inside file previews.

Manual far-end proof on a named dev instance with a fresh first-run profile:
verify its build first; observe one short localized streamed greeting and a
standalone native choice for 3D/animation, development, video/audio or other.
Verify no locale command or preparation narration before the greeting. After an
area tap, observe a short question and exactly two introductory action pills,
full width on a narrow phone, without a header, hint, status dot or Details.
At that terminal state, confirm exactly the greeting, one user direction reply
and the next question with two outcome-based actions: no product names in the
options, tool call, cleanup, setup announcement, Spinal Cord note or Guide.
Something else must end with one short question and the same wait. After an
action choice or direct concrete task, confirm substantive useful help before
cleanup and the once-only localized Spinal Cord note. A clarification-only reply
still waits without completing setup.
Confirm typed input and failure/retry preserve the native choice behavior.
Check Welcome wide and narrow, keyboard selection and explicit Start, consent
decline/retry, and the unchanged install path. Only the selected local launch's
verified authentication may replace Installed with Signed in. Installed-only,
wrong-account, remote, unknown, failed and pending evidence retain availability
copy. Change selection during refresh and confirm no stale label appears.
Observe no identity questions, profile writes, tour, scan or optional mention.
Tap once and confirm one user reply and relevant help. On another fresh account,
type a direct task instead and confirm the choice closes and the task receives
help without another selection screen. After useful help and bootstrap deletion,
observe one post-setup note and `<ds-guide section="supporter-agent" />` control; activate it
with the keyboard and confirm Settings > Guide selects the section and focuses
its heading. Continue the conversation and confirm the note is not repeated.
Check reload during setup, completed reload, returning history and provider
switches without a repeated greeting or card. Record the platform and health SHA
with the wide/narrow screenshots and Iris review of that same build.
This checks the real first-run journey beyond the sandbox bench and DOM harness.
Never reset the production profile or use Playwright for this check.

<!-- revision: 7 -->
