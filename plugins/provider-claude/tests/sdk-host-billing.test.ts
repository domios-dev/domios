import assert from "node:assert/strict";
import fs from "node:fs";
import type { RuntimeContext, RuntimeFrame } from "@codeterm/plugin-sdk";
import { parseProviderErrorRemediation } from "../../../packages/chat-core/src/providerErrorRemediation";
import { runtimeReduce } from "../src/runtime";
import { SID, cleanup, liveTurn } from "./fixtures/live-turn";

const refusal = JSON.parse(fs.readFileSync(new URL("./fixtures/access-lost/billing.json", import.meta.url), "utf8"));
const text: string = refusal.message.content[0].text;

async function failedTurn(kind: string, message: string, parent: string | null = null) {
  const t = await liveTurn();
  await t.acceptUser();
  t.live.emit({ type: "assistant", isApiErrorMessage:true, error: kind, parent_tool_use_id: parent, message: { id: "m1", model:"<synthetic>", content: [{ type: "text", text: message }] } });
  t.live.emit({ type: "result", subtype: "success", is_error: true, result: message });
  await t.turn.catch(() => undefined);
  const params = t.events.find((event) => event.method === "error")!.params as Record<string, unknown>;
  const ctx = {
    tabId: "tab", cwd: "/repo", hostVersion: "1.24.7", epoch: 1, bindingNonce: "nonce", threadId: SID,
    settings: {}, activeTurns: [], claimedSends: [], threadParents: [],
  } as RuntimeContext;
  const { events } = runtimeReduce(ctx, null, [{ kind: "notification", method: "error", params }] as RuntimeFrame[]) as { events: any[] };
  const assistantEchoes = t.events.filter((event) => event.method === "item/completed" && event.params?.item?.type === "assistant");
  await t.mgr.close();
  return { params, row: events.find((event) => event.kind === "chatItem").item, assistantEchoes };
}

try {
  const pastDue = await failedTurn(refusal.error, text);
  assert.equal(pastDue.assistantEchoes.length, 0, "synthetic error assistant frame must not duplicate the api_error card");
  assert.equal(pastDue.params.errorKind, refusal.error);
  assert.equal(pastDue.row.systemSubtype, "api_error");
  const { remediation, ...named } = pastDue.row.toolInput;
  assert.deepEqual(named, { class: "billing", apiError: "billing", actionUrl: "https://claude.ai/settings/billing" });
  const shown = parseProviderErrorRemediation(pastDue.row.toolInput)!;
  assert.equal(shown.link?.url, "https://claude.ai/settings/billing");
  assert.equal(shown.rawDetail, text);

  const unlinked = (await failedTurn("billing_error", "opaque")).row.toolInput;
  assert.equal(unlinked.actionUrl, undefined);
  assert.equal(parseProviderErrorRemediation(unlinked)!.link, undefined);
  assert.deepEqual((await failedTurn(refusal.error, "Your organization has disabled access")).row.toolInput, { class: "authentication",apiError:"authentication" });
  for (const [kind, classification] of [["authentication_failed","authentication"],["auth_expired","auth_expiry"]]) {
    const failed = await failedTurn(kind,"opaque credential refusal");
    assert.equal(failed.params.errorKind,kind);
    assert.deepEqual(failed.row.toolInput,{class:classification,apiError:classification});
    assert.equal(failed.assistantEchoes.length,0);
  }
  assert.deepEqual((await failedTurn("provider_error","authentication_failed quoted in an explanation")).row.toolInput,{class:"other"});
  assert.deepEqual((await failedTurn("rate_limit", "opaque")).row.toolInput, { class: "rate_limit" });
  assert.equal((await failedTurn("billing_error", "opaque", "call-agent")).params.errorKind, undefined);

  // Synthetic error followed by a normal answer and success result: error text stays visible once, in order.
  {
    const t = await liveTurn();
    await t.acceptUser();
    const removedNotice = "API Error: an image in the conversation could not be processed and was removed.";
    t.live.emit({ type: "assistant", error: "invalid_request", message: { id: "m-err", model: "<synthetic>", content: [{ type: "text", text: removedNotice }] } });
    t.live.emit({ type: "assistant", message: { id: "m-ok", model: "claude-haiku-4-5", content: [{ type: "text", text: "Continuing without the image." }] } });
    t.ownResult();
    const outcome = await t.turn;
    assert.equal(outcome.error, null);
    assert.equal(outcome.value?.status, "completed");
    const texts = t.events
      .filter((event) => event.method === "item/completed" && event.params?.item?.type === "assistant")
      .map((event) => event.params.item.content);
    assert.deepEqual(texts, [removedNotice, "Continuing without the image."]);
    assert.equal(t.events.filter((event) => event.method === "error").length, 0);
    await t.mgr.close();
  }

  // Synthetic error followed by stream EOF without a result: held error text is flushed before turn/completed.
  {
    const t = await liveTurn();
    await t.acceptUser();
    const orphanNotice = "API Error: connection dropped before result.";
    t.live.emit({ type: "assistant", error: "server_error", message: { id: "m-eof", model: "<synthetic>", content: [{ type: "text", text: orphanNotice }] } });
    t.live.end();
    await t.turn;
    const itemIdx = t.events.findIndex((event) => event.method === "item/completed" && event.params?.item?.content === orphanNotice);
    const doneIdx = t.events.findIndex((event) => event.method === "turn/completed");
    assert.ok(itemIdx >= 0 && doneIdx > itemIdx, "held synthetic error must flush before turn/completed when stream ends without a result");
    await t.mgr.close();
  }

  console.log("sdk host billing refusal: passed");
} finally {
  await cleanup();
}
