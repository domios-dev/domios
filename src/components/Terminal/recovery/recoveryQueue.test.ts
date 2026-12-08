import { describe, expect, it } from "vitest";
import { recoveryQueue, redactSecrets, type RecoveryEntry } from "./recoveryQueue";

let seq = 0;
const entry = (id: string, severity: RecoveryEntry["severity"], extra: Partial<RecoveryEntry> = {}): RecoveryEntry =>
  ({ id, cause: id, severity, seq: ++seq, ...extra });
const ids = (queue: RecoveryEntry[]) => queue.map(item => item.id);

describe("recoveryQueue", () => {
  it("orders by severity, then higher rank, then newest so one state wins without a pager", () => {
    expect(ids(recoveryQueue([entry("a", "grey"), entry("b", "yellow"), entry("c", "red"), entry("d", "yellow")])))
      .toEqual(["c", "d", "b", "a"]);
    expect(ids(recoveryQueue([
      entry("generic", "red", { cause: "runtime", rank: 1 }),
      entry("specific", "red", { cause: "binding", rank: 4 }),
    ]))).toEqual(["specific", "generic"]);
  });

  it("keeps a recovery in progress first", () => {
    const queue = recoveryQueue([entry("a", "yellow", { busy: true }), entry("b", "red")]);
    expect(ids(queue)).toEqual(["a", "b"]);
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
