import { describe, expect, it } from "vitest";
import { recoveryQueue, redactSecrets, shownRecovery, type RecoveryEntry } from "./recoveryQueue";

let seq = 0;
const entry = (id: string, severity: RecoveryEntry["severity"], extra: Partial<RecoveryEntry> = {}): RecoveryEntry =>
  ({ id, cause: id, severity, seq: ++seq, ...extra });
const ids = (queue: RecoveryEntry[]) => queue.map(item => item.id);

describe("recoveryQueue", () => {
  it("orders by severity, then newest", () => {
    expect(ids(recoveryQueue([entry("a", "grey"), entry("b", "yellow"), entry("c", "red"), entry("d", "yellow")])))
      .toEqual(["c", "d", "b", "a"]);
  });

  it("keeps a recovery in progress first", () => {
    const queue = recoveryQueue([entry("a", "yellow", { busy: true }), entry("b", "red")]);
    expect(ids(queue)).toEqual(["a", "b"]);
    expect(shownRecovery(queue, "b")).toBe(0);
  });

  it("shows one cause once, described by the highest rank at the highest severity", () => {
    const queue = recoveryQueue([
      entry("generic", "red", { cause: "runtime" }), entry("specific", "yellow", { cause: "runtime", rank: 1 }),
    ]);
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({ id: "specific", severity: "red" });
  });

  it("drops a grey problem the red one explains", () => {
    const input = entry("input", "grey", { explainedBy: "runtime" });
    expect(ids(recoveryQueue([input]))).toEqual(["input"]);
    expect(ids(recoveryQueue([input, entry("runtime", "red")]))).toEqual(["runtime"]);
  });

  it("stays on the chosen cause until it leaves", () => {
    const queue = recoveryQueue([entry("a", "red"), entry("b", "grey")]);
    expect(shownRecovery(queue, "b")).toBe(1);
    expect(shownRecovery(queue, "gone")).toBe(0);
  });
});

describe("redactSecrets", () => {
  it.each([
    "Authorization: Bearer abcdefghij1234567890",
    "request failed api_key=" + "abcdef123456",
    "token sk-ant-REDACTED",
    "https://user:hunter2pass@" + "host.example/path",
    '{"refresh_token":"' + 'abcdef123456789"}',
  ])("hides the credential in %s", input => {
    const output = redactSecrets(input);
    expect(output).toContain("[redacted]");
    expect(output).not.toMatch(/abcdefghij|abcdef123456|hunter2/);
  });

  it("keeps the technical facts", () => {
    const facts = "ProcessExited: exit 1073807364 at C:/work/app (session 019a-77b2) HTTP 409";
    expect(redactSecrets(facts)).toBe(facts);
  });
});
