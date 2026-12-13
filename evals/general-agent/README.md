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

## First-run conversation

`evals.json` includes first-run ids 14–16. They judge the localized greeting,
accurate area-specific Domios workflows, conversational continuation and actual
work on a direct request. Conversational output
must be visible to the judge so a generic menu cannot stand in for useful help.
Identity files are unnecessary. Onboarding artifacts belong exclusively to the
host; the agent receives no file-management instructions or completion protocol.
No stage schedules an unsolicited Guide or Spinal Cord pitch. A finished flow
does not repeat onboarding after reload or provider switch; explicitly requested
Guide access remains available.
The host supplies a bounded validated locale using its existing OS locale reader;
the bootstrap never runs shell-based language detection or preliminary tool calls.
General introduces itself by name and uses natural conjunctions in area labels.
After an area choice, General explains one achievable mini-workflow: what to say
in plain words, what General or a Team with distinct responsibilities can do,
and how a relevant App or chat preview lets the user inspect and steer results.
Judge relevance, accurate capability grounding, tangible value and the natural
next invitation; naming features alone is insufficient. Canvas supports visual
review; Video Studio supports timeline editing and HTML/WebGL scene clips.
Neither establishes a particular local integration's availability. A second
card is optional, never a gate. Direction-only and question-only explanations
use no tools; concrete requested work retains normal tools and consent. No
conversation stage asks the agent to manage onboarding artifacts or announce
technical setup. Genuine unrelated commands remain visible.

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

The canonical Rust verification owner runs the affected host locale/rendering
and artifact-ownership selectors from the host-owned onboarding change. Workers
do not build or run Rust checks in lanes.

Each A/B report contains the old and new arm, distinct live samples and delta.
Existing general-agent ids 1–13 and primer ids 1–7 must not regress. New
first-run ids 14–16 and primer id 8 must pass 3/3 on the new arm. The old arm is
expected to fail the new conversation-value and unsolicited-promotion cases. Read sample
responses for any failed or flaky case; a judge timeout is not behavioral proof.
Record reports and the observed delta as a plan stride. A source edit or a
prepared prompt is not an executed bench result.

Locale/rendering and host artifact ownership retain their independent Rust coverage.
The independent happy-dom Guide test renders the real Markdown and SettingsPanel, clicks the
native control and checks section selection, scroll, heading focus, repeat
navigation and unknown-id fallback. It rejects inline text, quotes, code fences
and controls inside file previews.

Manual far-end proof on a named dev instance with a fresh first-run profile:
verify its build first; observe one short localized streamed greeting and a
standalone native choice for 3D/animation, development, video/audio or other.
Verify no locale command or preparation narration before the greeting. After an
area tap, observe a short localized explanation of a relevant real Domios
workflow and one natural invitation about the user's project. General should
make direct help, Team responsibilities or an App review loop tangible for that
goal, without a feature dump, generic six-step plan or unsupported tool promise.
At that terminal state, confirm exactly the greeting, one user direction reply
and the contextual reply, without tool call, technical setup announcement or
unsolicited Guide. Optional two choices must help the dialogue, not replace the
explanation or force another selection. Something else uses any supplied goal
or asks one relevant question. Test development, video/audio and an unseen
freeform example as well as 3D; follow the actual answer instead of repeating a
pitch. A new user should understand what to say next and how to review/control
the result. Clarification alone still waits for the user's answer.
Confirm typed input and failure/retry preserve the native choice behavior.
Check Welcome wide and narrow, keyboard selection and explicit Start, consent
decline/retry, and the unchanged install path. Only the selected local launch's
verified authentication may replace Installed with Signed in. Installed-only,
wrong-account, remote, unknown, failed and pending evidence retain availability
copy. Change selection during refresh and confirm no stale label appears.
Observe no identity questions, profile writes, tour, scan or optional mention.
Tap once and confirm one user reply and relevant help. On another fresh account,
type a direct task instead and confirm the choice closes and the task receives
help without another selection screen. After useful help, continue the work
without an onboarding-file action, promotional note or automatic Guide. Separately ask
for the Guide and verify its ordinary navigation remains available.
Check reload during setup, completed reload, returning history and provider
switches without a repeated greeting or card. Record the platform and health SHA
with the wide/narrow screenshots and Iris review of that same build.
This checks the real first-run journey beyond the sandbox bench and DOM harness.
Never reset the production profile or use Playwright for this check.

<!-- revision: 9 -->
