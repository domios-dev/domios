import { describe, expect, it } from "vitest";
import {
  PROMPT_STABLE_MS,
  STARTUP_TIMEOUT_MS,
  createInitialPtyPromptState,
  formatRunningDuration,
  ptyChatComposerDisabledPlaceholder,
  ptyPromptStatusBadge,
  ptyTerminalStripText,
  recordManualViewSwitch,
  stepPtyPromptState,
  type PtyPromptStateInput,
} from "./ptyStartupPromptState";

function baseInput(overrides: Partial<PtyPromptStateInput> = {}): PtyPromptStateInput {
  return {
    supportsPtyLaunchHandshake: true,
    launchKey: "pty-1:nonce-1",
    sessionReady: false,
    launchFailed: false,
    launching: true,
    promptBound: false,
    knownPrompt: false,
    screenRevision: 1,
    currentView: "chat",
    frozen: false,
    providerName: "Claude Code",
    ...overrides,
  };
}

describe("ptyStartupPromptState", () => {
  it("stays in chat for a clean startup with no prompts and emits no receipt", () => {
    let state = createInitialPtyPromptState();
    const s1 = stepPtyPromptState(state, baseInput(), 1_000);
    state = s1.state;
    expect(state.phase).toBe("starting");
    expect(s1.switchView).toBeNull();
    expect(state.showTerminalPip).toBe(false);
    expect(state.stripKind).toBeNull();
    expect(s1.nextWakeAtMs).toBe(1_000 + STARTUP_TIMEOUT_MS);

    const s2 = stepPtyPromptState(state, baseInput({ sessionReady: true, launching: false }), 3_500);
    expect(s2.state.phase).toBe("ready");
    expect(s2.switchView).toBeNull();
    expect(s2.state.receipt).toBeNull();
    expect(s2.state.showTerminalPip).toBe(false);
  });

  it("ignores transient prompt screens under 1.5s and resets stability on screen updates", () => {
    let state = createInitialPtyPromptState();
    state = stepPtyPromptState(state, baseInput(), 0).state;

    // Prompt appears at t=1000
    const p1 = stepPtyPromptState(state, baseInput({ promptBound: true, screenRevision: 2 }), 1_000);
    state = p1.state;
    expect(state.phase).toBe("starting");
    expect(p1.switchView).toBeNull();
    expect(p1.nextWakeAtMs).toBe(2_500);

    // At t=2400 (1.4s), still below 1.5s stability
    const p2 = stepPtyPromptState(state, baseInput({ promptBound: true, screenRevision: 2 }), 2_400);
    state = p2.state;
    expect(state.phase).toBe("starting");
    expect(p2.switchView).toBeNull();

    // Screen redraws with new content at t=2450 -> stability clock resets!
    const p3 = stepPtyPromptState(state, baseInput({ promptBound: true, screenRevision: 3 }), 2_450);
    state = p3.state;
    expect(state.phase).toBe("starting");
    expect(p3.switchView).toBeNull();
    expect(p3.nextWakeAtMs).toBe(2_450 + PROMPT_STABLE_MS);

    // Prompt clears before stability reached -> never switches
    const p4 = stepPtyPromptState(state, baseInput({ promptBound: false, screenRevision: 4 }), 3_000);
    expect(p4.state.phase).toBe("starting");
    expect(p4.switchView).toBeNull();
  });

  it("keeps startup prompts in chat and preserves the terminal fallback", () => {
    let state = createInitialPtyPromptState();
    const input = baseInput({ promptBound: true, knownPrompt: true });
    state = stepPtyPromptState(state, input, 1_000).state;
    const waiting = stepPtyPromptState(state, input, 2_500);
    expect(waiting.state.phase).toBe("startup_waiting");
    expect(waiting.switchView).toBeNull();
    expect(waiting.state.terminalStripPinned).toBe(false);
    expect(ptyChatComposerDisabledPlaceholder(waiting.state)).toBe("Answer Claude Code above to start chatting");

    const unknown = stepPtyPromptState(waiting.state, { ...input, knownPrompt: false, screenRevision: 2 }, 3_000);
    expect(unknown.switchView).toBeNull();
    const between = stepPtyPromptState(unknown.state, { ...input, promptBound: false, screenRevision: 3 }, 3_500);
    expect(between.state.phase).toBe("startup_waiting");
    expect(between.switchView).toBeNull();
    expect(ptyChatComposerDisabledPlaceholder(unknown.state)).toBe("Answer Claude Code in the terminal to start chatting");

    const terminal = recordManualViewSwitch(unknown.state, "terminal");
    const opened = stepPtyPromptState(terminal, { ...input, currentView: "terminal" }, 4_000);
    expect(opened.state.terminalStripPinned).toBe(true);
    const ready = stepPtyPromptState(opened.state, { ...input, currentView: "terminal", promptBound: false, sessionReady: true }, 5_000);
    expect(ready.switchView).toBeNull();
    expect(ready.state.phase).toBe("ready");
    expect(ready.state.stripKind).toBe("mid_session_ready");
    expect(ready.state.terminalStripPinned).toBe(true);
  });

  it("waits for an active startup answer without reporting a timeout", () => {
    const input = baseInput({ promptBound: true, knownPrompt: true });
    const first = stepPtyPromptState(createInitialPtyPromptState(), input, 1_000);
    const waiting = stepPtyPromptState(first.state, input, 2_500);
    const later = stepPtyPromptState(waiting.state, input, 200_000);
    expect(later.state.phase).toBe("startup_waiting");
    expect(ptyPromptStatusBadge(later.state)).toEqual({ kind: "waiting", label: "Waiting for you" });
    expect(later.nextWakeAtMs).toBeNull();
    const cleared = stepPtyPromptState(later.state, { ...input, promptBound: false }, 200_001);
    expect(cleared.nextWakeAtMs).toBe(200_001 + STARTUP_TIMEOUT_MS);
    const stalled = stepPtyPromptState(createInitialPtyPromptState(), baseInput(), 0);
    const timeout = stepPtyPromptState(stalled.state, baseInput(), STARTUP_TIMEOUT_MS);
    const appeared = stepPtyPromptState(timeout.state, input, STARTUP_TIMEOUT_MS + 1);
    const recovered = stepPtyPromptState(appeared.state, input, STARTUP_TIMEOUT_MS + 1 + PROMPT_STABLE_MS);
    expect(recovered.state.phase).toBe("startup_waiting");
  });

  it("handles mid-session prompts without auto-switching and updates terminal strip in place", () => {
    let state = createInitialPtyPromptState();
    state = stepPtyPromptState(state, baseInput({ sessionReady: true, launching: false }), 1_000).state;
    expect(state.phase).toBe("ready");

    // Mid-session prompt appears at t=10_000
    state = stepPtyPromptState(
      state,
      baseInput({ sessionReady: true, launching: false, promptBound: true, screenRevision: 10 }),
      10_000,
    ).state;
    expect(state.phase).toBe("ready");

    // Stable for 1.5s -> mid_session_waiting, NO auto-switch (D3)
    const waiting = stepPtyPromptState(
      state,
      baseInput({ sessionReady: true, launching: false, promptBound: true, screenRevision: 10 }),
      11_500,
    );
    state = waiting.state;
    expect(state.phase).toBe("mid_session_waiting");
    expect(waiting.switchView).toBeNull();
    expect(state.showTerminalPip).toBe(true);
    expect(ptyPromptStatusBadge(state)).toEqual({ kind: "waiting", label: "Waiting for you" });
    expect(ptyChatComposerDisabledPlaceholder(state)).toBe(
      "Answer Claude Code in the terminal to continue",
    );

    // Owner clicks "Open terminal" (D3b)
    const inTerm = stepPtyPromptState(
      state,
      baseInput({ currentView: "terminal", sessionReady: true, launching: false, promptBound: true, screenRevision: 10 }),
      12_000,
    );
    state = inTerm.state;
    expect(state.terminalStripPinned).toBe(true);
    expect(state.stripKind).toBe("mid_session_asking");
    expect(ptyTerminalStripText(state.stripKind!, state.providerName)).toBe(
      "Claude Code is asking something: answer here.",
    );

    // Prompt clears while owner is still in terminal -> strip changes in place to ready
    const cleared = stepPtyPromptState(
      state,
      baseInput({ currentView: "terminal", sessionReady: true, launching: false, promptBound: false, screenRevision: 11 }),
      18_000,
    );
    state = cleared.state;
    expect(state.phase).toBe("ready");
    expect(cleared.switchView).toBeNull();
    expect(state.showTerminalPip).toBe(false);
    expect(state.terminalStripPinned).toBe(true);
    expect(state.stripKind).toBe("mid_session_ready");

    // Leaving terminal unpins the strip
    const backToChat = stepPtyPromptState(
      state,
      baseInput({ currentView: "chat", sessionReady: true, launching: false, promptBound: false, screenRevision: 11 }),
      20_000,
    );
    expect(backToChat.state.terminalStripPinned).toBe(false);
    expect(backToChat.state.stripKind).toBeNull();
  });

  it("triggers 90s startup timeout with no screen progress, resets clock on progress, and never auto-switches after timeout", () => {
    let state = createInitialPtyPromptState();
    state = stepPtyPromptState(state, baseInput({ screenRevision: 1 }), 1_000).state;

    // Screen updates at t=50_000 -> resets the 90s silence window!
    const progress = stepPtyPromptState(state, baseInput({ screenRevision: 2 }), 50_000);
    state = progress.state;
    expect(state.phase).toBe("starting");
    expect(progress.nextWakeAtMs).toBe(50_000 + STARTUP_TIMEOUT_MS);

    // At t=139_999 (89.999s after progress): still starting
    const almost = stepPtyPromptState(state, baseInput({ screenRevision: 2 }), 139_999);
    state = almost.state;
    expect(state.phase).toBe("starting");

    // At t=140_000 (90s after last progress): startup_timeout (D4 / D4b)
    const timedOut = stepPtyPromptState(state, baseInput({ screenRevision: 2 }), 140_000);
    state = timedOut.state;
    expect(state.phase).toBe("startup_timeout");
    expect(timedOut.switchView).toBeNull();
    expect(state.showTerminalPip).toBe(false);
    expect(state.stripKind).toBe("timeout");
    expect(ptyPromptStatusBadge(state)).toEqual({ kind: "failed", label: "Didn't start" });
    expect(ptyTerminalStripText(state.stripKind!, state.providerName)).toBe(
      "Claude Code didn't start: no response for 90 seconds.",
    );
    expect(ptyChatComposerDisabledPlaceholder(state)).toBe("Claude Code isn't running");

    // Late readiness retires timeout without forcing an automatic view switch
    const lateReady = stepPtyPromptState(
      state,
      baseInput({ currentView: "terminal", sessionReady: true, launching: false, screenRevision: 3 }),
      160_000,
    );
    expect(lateReady.state.phase).toBe("ready");
    expect(lateReady.switchView).toBeNull();
  });

  it("resets cleanly on a new launch attempt (Retry)", () => {
    let state = createInitialPtyPromptState();
    state = stepPtyPromptState(state, baseInput({ launchKey: "pty-1:n1" }), 0).state;
    state = stepPtyPromptState(state, baseInput({ launchKey: "pty-1:n1" }), STARTUP_TIMEOUT_MS).state;
    expect(state.phase).toBe("startup_timeout");

    const retried = stepPtyPromptState(
      state,
      baseInput({ launchKey: "pty-2:n2", screenRevision: 1 }),
      STARTUP_TIMEOUT_MS + 1_000,
    );
    expect(retried.state.phase).toBe("starting");
    expect(retried.state.launchKey).toBe("pty-2:n2");
    expect(retried.state.autoSwitchedToTerminal).toBe(false);
    expect(retried.state.manualOverride).toBeNull();
  });

  it("is completely inactive for chat-backend / non-handshake providers", () => {
    const res = stepPtyPromptState(
      createInitialPtyPromptState(),
      baseInput({ supportsPtyLaunchHandshake: false, promptBound: true }),
      100_000,
    );
    expect(res.state.phase).toBe("inactive");
    expect(res.switchView).toBeNull();
    expect(res.nextWakeAtMs).toBeNull();
    expect(ptyPromptStatusBadge(res.state)).toBeNull();
  });

  it("formats running durations cleanly", () => {
    expect(formatRunningDuration(45_000)).toBe("45s");
    expect(formatRunningDuration(90_000)).toBe("1m 30s");
    expect(formatRunningDuration(125_000)).toBe("2m 5s");
  });
});
