import assert from "node:assert/strict";
import { test } from "node:test";
import { accountRefusalDetail, parseAccountRefusal } from "./accountRefusal";
import { describeError } from "./describeError";
import { formatTime } from "./formatters";
import { spawnErrorMessage } from "./spawnErrorMessage";
import { relayToPeer } from "./transport/tabs";

const resetsAtMs = Date.now() + 3 * 86_400_000;
const refusal = (code: string, extra: Record<string, unknown> = {}) => ({ ok: false, error: {
  code, message: "opaque", provider: "fixture", provider_name: "Fixture", account_id: "work", ...extra,
} });

/** The shapes a refusal takes on its way to a notice. */
const shapes = (body: unknown): unknown[] => [
  body,
  Object.assign(new Error("request failed"), { status: 422, body: JSON.stringify(body) }),
  new Error(`/api/agents/spawn → HTTP 422: ${JSON.stringify(body)}`),
  Object.assign(new Error("provider refused"), { cause: body }),
  accountRefusalDetail(body),
  spawnErrorMessage({ body: JSON.stringify(body) }),
];

test("each account refusal gives its own reason, and only a signed-out one asks for sign-in", () => {
  const titles = new Set<string>();
  for (const code of ["provider_signed_out", "provider_at_limit", "provider_account_removing"]) {
    for (const input of shapes(refusal(code, { resets_at_ms: resetsAtMs }))) {
      assert.equal(parseAccountRefusal(input)?.code, code);
      const description = describeError(input);
      titles.add(description.title);
      assert.match(description.title, /Fixture/);
      assert.equal(/sign/i.test(`${description.title} ${description.cause}`), code === "provider_signed_out");
      assert.equal(description.actions.includes("sign-in"), code === "provider_signed_out");
      assert.equal(description.cause.includes(formatTime(resetsAtMs)), code === "provider_at_limit");
    }
  }
  assert.equal(titles.size, 3);
});

test("a limit without a known reset time, and unrelated failures, claim nothing", () => {
  assert.doesNotMatch(describeError(refusal("provider_at_limit")).cause, /resets at|Invalid Date/i);
  for (const input of [null, "opaque", "{broken", new Error("spawn_failed"), { error: { code: "spawn_failed" } }]) {
    assert.equal(parseAccountRefusal(input), null);
  }
});

test("a refusal relayed from another machine keeps its typed reason", async () => {
  const client = { json: async () => ({ ok: false, error: "provider_at_limit: opaque", data: refusal("provider_at_limit") }) };
  await assert.rejects(
    relayToPeer(client as unknown as Parameters<typeof relayToPeer>[0], "peer", "POST", "/api/agents/spawn", {}),
    (error) => parseAccountRefusal(error)?.code === "provider_at_limit",
  );
});
