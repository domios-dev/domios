import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_LOCALE, setLocaleRuntime } from "../../i18n";
import {
  LIVE_TURN_CALL_GAP_MS,
  LIVE_TURN_CALL_REFRESH_MS,
  stabilizeChatTurnTail,
  type ChatTurnTailCandidate,
} from "./chatTurnTailModel";

const THINKING: ChatTurnTailCandidate = {
  kind: "thinking", turnKey: "tab:user", text: "Thinking", fullText: "Thinking",
  shimmer: false, tone: "muted", startedAtMs: 0, revealMessageId: null,
};
const call = (id: string, startedAt: number): ChatTurnTailCandidate => ({
  ...THINKING, kind: "tool", text: "Running a command", fullText: "Running a command",
  callId: id, runningCallIds: [id], callStartedAtMs: startedAt,
});

const RECORDED_CALLS = [
  [366, 771], [1_535, 1_941], [2_701, 3_107], [4_378, 5_643],
  [6_413, 6_817], [7_585, 8_033], [9_310, 9_715], [10_475, 11_738],
  [12_502, 12_906], [14_183, 14_725], [15_490, 15_902], [16_675, 17_927],
  [19_199, 19_606], [20_371, 20_780], [21_539, 21_946], [23_217, 24_484],
  [25_244, 25_787], [26_546, 26_954], [28_217, 28_621], [29_379, 30_639],
] as const;

beforeEach(() => setLocaleRuntime(DEFAULT_LOCALE, null));

describe("ROG 109611c1 recorded twenty-step turn", () => {
  it("changes the live text only once after initial Thinking and clears at completion", () => {
    let current: ChatTurnTailCandidate | null = THINKING;
    let now = 0;
    let result = stabilizeChatTurnTail(null, current, now);
    const labels = [result.shown!.text];
    const sample = (at: number, candidate: ChatTurnTailCandidate | null) => {
      now = at;
      result = stabilizeChatTurnTail(result.state, candidate, now);
      if (candidate) {
        expect(result.shown).not.toBeNull();
        expect(result.shown!.startedAtMs).toBe(0);
        if (result.shown!.text !== labels[labels.length - 1]) labels.push(result.shown!.text);
      }
    };
    const observe = (at: number, candidate: ChatTurnTailCandidate | null) => {
      while (result.nextChangeAt < at) {
        expect(result.nextChangeAt).toBeGreaterThan(now);
        sample(result.nextChangeAt, current);
      }
      current = candidate;
      sample(at, current);
    };
    for (const [index, [startedAt, completedAt]] of RECORDED_CALLS.entries()) {
      observe(startedAt, call(`call-${index}`, startedAt));
      observe(completedAt, THINKING);
    }
    observe(31_053, null);
    expect(labels).toEqual(["Thinking", "Running a command"]);
    expect(result.shown).toBeNull();
    expect(result.state).toBeNull();
    expect(result.nextChangeAt).toBe(Infinity);
  });

  it.each([800, 5_000])("returns once to Thinking after a single call ends at %i", (completedAt) => {
    const running = call("single", 0);
    let result = stabilizeChatTurnTail(null, running, 0);
    result = stabilizeChatTurnTail(result.state, running, 750);
    expect(result.shown!.kind).toBe("tool");
    result = stabilizeChatTurnTail(result.state, THINKING, completedAt);
    const fallbackAt = Math.max(750 + LIVE_TURN_CALL_REFRESH_MS, completedAt + LIVE_TURN_CALL_GAP_MS);
    expect(result.state!.fallbackAtMs).toBe(fallbackAt);
    expect(result.nextChangeAt).toBeLessThanOrEqual(fallbackAt);
    expect(fallbackAt - completedAt).toBeLessThanOrEqual(LIVE_TURN_CALL_REFRESH_MS + LIVE_TURN_CALL_GAP_MS);
    result = stabilizeChatTurnTail(result.state, THINKING, fallbackAt - 1);
    expect(result.shown!.kind).toBe("tool");
    result = stabilizeChatTurnTail(result.state, THINKING, fallbackAt);
    expect(result.shown!.kind).toBe("thinking");
    expect(stabilizeChatTurnTail(result.state, THINKING, fallbackAt + 5_000).shown).toEqual(result.shown);
  });
});
