import assert from "node:assert/strict";
import { cleanup, liveTurn } from "./fixtures/live-turn";

const usage = (input_tokens: number) => ({ input_tokens, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1 });

// A sub-agent streams while the main answer is half written: the main chat keeps its text, model and context.
{
  const t = await liveTurn();
  await t.acceptUser();
  const stream = (event: any, parent: string | null = null) =>
    t.live.emit({ type: "stream_event", parent_tool_use_id: parent, event });
  const start = (id: string, model: string, tokens: number, parent: string | null = null) =>
    stream({ type: "message_start", message: { id, model, usage: usage(tokens) } }, parent);
  const text = (type: string, value: string, parent: string | null = null) => stream(type === "start"
    ? { type: "content_block_start", index: 0, content_block: { type: "text", text: value } }
    : { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } }, parent);

  start("main", "main-model", 5000);
  text("start", "");
  text("delta", "one ");
  start("sub", "small-model", 12, "toolu_agent");
  text("start", "", "toolu_agent");
  text("delta", "sub-agent words", "toolu_agent");
  stream({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_inner", name: "Read", input: {} } }, "toolu_agent");
  text("delta", "two");
  t.ownResult();
  await t.turn;

  const items = t.events.filter((e) => /^item\//.test(e.method));
  assert.deepEqual([...new Set(items.map((e) => e.params.itemId ?? e.params.item.id))], ["main:text:0"]);
  assert.equal(items.filter((e) => e.method === "item/delta").map((e) => e.params.delta).join(""), "one two");
  assert.equal((t.mgr as any).session.model, "main-model");
  assert.deepEqual(t.events.filter((e) => e.method === "context/updated").map((e) => e.params.used_tokens), [5000]);
  await t.mgr.close();
}

cleanup();
console.log("subagent stream: ok");
