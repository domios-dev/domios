import assert from "node:assert/strict";
import { barMutationsAffectFloating, chatFloatingBottomInset } from "./chatLayoutInsets";

assert.equal(chatFloatingBottomInset(500, []), 0);
assert.equal(chatFloatingBottomInset(500, [458]), 42);
assert.equal(chatFloatingBottomInset(500, [458, 450]), 50);
assert.equal(chatFloatingBottomInset(500, [510]), 0);
assert.equal(chatFloatingBottomInset(500, [457.5]), 43);
console.log("chat floating inset: 5 checks passed");

{
  const { Window } = await import("happy-dom");
  const document = new Window().document;
  const floating = ".ct-agent-stop, .ct-composer-status .ct-agent-row";
  const element = (html: string) => { const host = document.createElement("div"); host.innerHTML = html; return host.firstElementChild as unknown as Node; };
  const text = document.createTextNode("typed") as unknown as Node;
  const childList = (added: Node[], removed: Node[] = []) => ({ type: "childList", addedNodes: added, removedNodes: removed });
  assert.equal(barMutationsAffectFloating([childList([text], [text])], floating), false, "typed text in a mirror");
  assert.equal(barMutationsAffectFloating([childList([element("<span class=\"token\">@a</span>")])], floating), false, "a highlight token span");
  assert.equal(barMutationsAffectFloating([childList([element("<button class=\"ct-agent-stop\"></button>")])], floating), true, "a stop control appears");
  assert.equal(barMutationsAffectFloating([childList([], [element("<div><div class=\"ct-composer-status\"><div class=\"ct-agent-row\"></div></div></div>")])], floating), true, "a status row leaves");
  assert.equal(barMutationsAffectFloating([childList([text]), { type: "attributes", addedNodes: [], removedNodes: [] }], floating), true, "a class or aria-hidden change");
  console.log("bar mutations: 5 checks passed");
}
