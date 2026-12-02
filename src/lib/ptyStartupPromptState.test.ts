import { describe, expect, it } from "vitest";
import {
  PROMPT_STABLE_MS,
  STARTUP_TIMEOUT_MS,
  createInitialPtyPromptState,
  formatRunningDuration,
  ptyChatComposerDisabledPlaceholder,
  ptyPromptStatusBadge,
  ptyStartupReceiptText,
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

  it("switches to terminal once after 1.5s stable prompt, survives multi-step chains, and switches to chat once on sessionReady", () => {
    let state = createInitialPtyPromptState();
    state = stepPtyPromptState(state, baseInput(), 0).state;

    // Prompt appears at t=2000
    state = stepPtyPromptState(state, baseInput({ promptBound: true, screenRevision: 2 }), 2_000).state;
    expect(state.phase).toBe("starting");

    // Stable for 1.5s at t=3500 -> switches to terminal ONCE with strip already pinned
    const trigger = stepPtyPromptState(state, baseInput({ promptBound: true, screenRevision: 2 }), 3_500);
    state = trigger.state;
    expect(state.phase).toBe("startup_waiting");
    expect(trigger.switchView).toBe("terminal");
    expect(state.terminalStripPinned).toBe(true);
    expect(state.stripKind).toBe("startup_asking");
    expect(state.showTerminalPip).toBe(true);
    expect(ptyPromptStatusBadge(state)).toEqual({ kind: "waiting", label: "Waiting for you" });
    expect(ptyTerminalStripText(state.stripKind!, state.providerName)).toBe(
      "Claude Code is asking something: answer here. Chat opens when it's ready.",
    );

    // Multi-step chain: user answers step 1 (login -> theme -> security -> trust).
    // Even if promptBound briefly dips false between steps, NEVER switches back to chat or drops the strip!
    const betweenSteps = stepPtyPromptState(
      state,
      baseInput({ currentView: "terminal", promptBound: false, screenRevision: 3 }),
      10_000,
    );
    state = betweenSteps.state;
    expect(state.phase).toBe("startup_waiting");
    expect(betweenSteps.switchView).toBeNull();
    expect(state.terminalStripPinned).toBe(true);
    expect(state.stripKind).toBe("startup_asking");

    // Step 2 prompt appears
    const step2 = stepPtyPromptState(
      state,
      baseInput({ currentView: "terminal", promptBound: true, screenRevision: 4 }),
      12_000,
    );
    state = step2.state;
    expect(state.phase).toBe("startup_waiting");
    expect(step2.switchView).toBeNull();

    // Session start arrives at t=20000 -> switches to chat ONCE and records receipt
    const ready = stepPtyPromptState(
      state,
      baseInput({ currentView: "terminal", sessionReady: true, launching: false, promptBound: false, screenRevision: 5 }),
      20_000,
    );
    state = ready.state;
    expect(state.phase).toBe("ready");
    expect(ready.switchView).toBe("chat");
    expect(state.showTerminalPip).toBe(false);
    expect(state.stripKind).toBeNull();
    expect(state.receipt).toEqual({ atMs: 20_000, providerName: "Claude Code" });
    expect(ptyStartupReceiptText(state.receipt!)).toContain(
      "Claude Code started after you answered in the terminal · ",
    );

    // Subsequent ready steps never switch again
    const later = stepPtyPromptState(
      state,
      baseInput({ currentView: "terminal", sessionReady: true, launching: false, screenRevision: 6 }),
      25_000,
    );
    expect(later.switchView).toBeNull();
  });

  it("respects manual view override during startup and never forces a switch on sessionReady", () => {
    let state = createInitialPtyPromptState();
    state = stepPtyPromptState(state, baseInput({ promptBound: true, screenRevision: 2 }), 1_000).state;
    const autoTerm = stepPtyPromptState(state, baseInput({ promptBound: true, screenRevision: 2 }), 2_500);
    state = autoTerm.state;
    expect(autoTerm.switchView).toBe("terminal");

    // Owner manually switches back to chat (D1b)
    state = recordManualViewSwitch(state, "chat");
    const inChat = stepPtyPromptState(
      state,
      baseInput({ currentView: "chat", promptBound: true, knownPrompt: true, screenRevision: 2 }),
      3_000,
    );
    state = inChat.state;
    expect(state.phase).toBe("startup_waiting");
    expect(inChat.switchView).toBeNull();
    expect(state.showTerminalPip).toBe(true);
    expect(ptyChatComposerDisabledPlaceholder(state)).toBe(
      "Answer Claude Code above to start chatting",
    );

    // Owner switches manually to terminal and stays there when sessionReady arrives
    state = recordManualViewSwitch(state, "terminal");
    state = stepPtyPromptState(
      state,
      baseInput({ currentView: "terminal", promptBound: true, screenRevision: 2 }),
      4_000,
    ).state;
    expect(state.terminalStripPinned).toBe(true);

    const ready = stepPtyPromptState(
      state,
      baseInput({ currentView: "terminal", sessionReady: true, launching: false, promptBound: false, screenRevision: 3 }),
      5_000,
    );
    expect(ready.switchView).toBeNull();
    expect(ready.state.phase).toBe("ready");
    expect(ready.state.showTerminalPip).toBe(false);
    // Strip updates in place to "ready" while terminal stays open -> zero PTY resize!
    expect(ready.state.terminalStripPinned).toBe(true);
    expect(ready.state.stripKind).toBe("mid_session_ready");
    expect(ptyTerminalStripText(ready.state.stripKind!, ready.state.providerName)).toBe(
      "Claude Code is ready.",
    );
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
