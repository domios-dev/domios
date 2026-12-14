import assert from "node:assert/strict";
import { buildElicitationPromptEvent } from "../src/runtimeElicitation";
import { buildRuntimeAnswerReply } from "../src/runtimePrompts";
import { cleanup, liveTurn } from "./fixtures/live-turn";

const FORM = {
  serverName: "opaque-server", message: "opaque message", mode: "form",
  requestedSchema: {
    type: "object", required: ["name"],
    properties: { name: { type: "string" }, color: { type: "string", enum: ["red", "blue"] } },
  },
};

try {
  const { mgr, events, live, acceptUser, ownResult, turn } = await liveTurn();
  await acceptUser();
  const asked = async (request: Record<string, unknown>, signal = new AbortController().signal) => {
    const before = events.length;
    const result = live.options.onElicitation(request, { signal, requestId: "opaque" }) as Promise<any>;
    await new Promise((resolve) => setImmediate(resolve));
    const frame = events.slice(before).find((event) => event.method === "elicitation/request");
    assert.ok(frame, "the server's request reaches the chat");
    const [prompt] = buildElicitationPromptEvent(frame.params.threadId, frame.id, frame.params, "t1") as any[];
    const answer = (given: any) => {
      mgr.handleClientResponse(frame.id, buildRuntimeAnswerReply(frame.method, frame.params, given), null);
      return result;
    };
    return { result, frame, prompt, answer };
  };
  const form = (action: string, content?: unknown) => ({ kind: "text", text: JSON.stringify({ action, content }) });

  // A form is filled in and checked; a wrong answer is explained and the form stays open.
  {
    const { prompt, answer } = await asked(FORM);
    assert.equal(prompt.elicitation.mode, "form");
    assert.deepEqual(prompt.elicitation.required, ["name"]);
    assert.ok(prompt.prompt.question.includes("opaque-server"));
    assert.throws(() => answer(form("accept", { color: "red" })), (error: any) => /name/.test(error.message));
    assert.deepEqual(await answer(form("accept", { name: "n", color: "red", extra: 1 })), { action: "accept", content: { name: "n", color: "red" } });
    assert.deepEqual(await (await asked(FORM)).answer(form("decline")), { action: "decline" });
  }

  // A safe link opens whole; an unsafe link and a form Domios cannot show can only be refused.
  {
    const url = "https://example.com/oauth/authorize?state=opaque&code=1";
    const link = await asked({ serverName: "s", message: "m", mode: "url", url });
    assert.equal(link.prompt.elicitation.url, url);
    assert.deepEqual(await link.answer({ kind: "choice", values: ["accept"] }), { action: "accept" });
    for (const request of [
      { serverName: "s", message: "m", mode: "url", url: "file:///etc/hosts" },
      { ...FORM, requestedSchema: { type: "object", properties: { nested: { type: "object" } } } },
    ]) {
      const refused = await asked(request);
      assert.equal(refused.prompt.elicitation, undefined);
      assert.deepEqual(refused.prompt.prompt.options.map((option: any) => option.value), ["decline", "cancel"]);
      assert.deepEqual(await refused.answer({ kind: "choice", values: ["decline"] }), { action: "decline" });
    }
  }

  // Withdrawn by the CLI: the chat closes the form and the server gets an answer.
  {
    const controller = new AbortController();
    const { result, frame } = await asked(FORM, controller.signal);
    controller.abort();
    assert.deepEqual(await result, { action: "cancel" });
    assert.ok(events.some((event) => event.method === "request/resolved" && event.params.requestId === frame.id));
  }

  ownResult();
  assert.equal((await turn).error, null, "the turn ends as usual");
  assert.deepEqual(await live.options.onElicitation(FORM, {}), { action: "cancel" }, "no turn leaves a server waiting");

  await mgr.handle("session/close", {});
} finally {
  cleanup();
}
console.log("elicitation: passed");
