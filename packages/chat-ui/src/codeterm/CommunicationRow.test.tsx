import assert from "node:assert/strict";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { CommunicationRow } from "./CommunicationRow";
import { revealChatDisclosures } from "../revealChatDisclosures";

const window = new Window({ url: "http://localhost/communication-disclosure" });
for (const [name, value] of Object.entries({ window, document: window.document, navigator: window.navigator, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node })) Object.defineProperty(globalThis, name, { configurable: true, value });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const host = document.createElement("div");
document.body.append(host);
const root = createRoot(host);
try {
  await act(async () => root.render(<article data-message-id="opaque-target">
    <CommunicationRow name="Opaque agent" label="Opaque message" preview="Opaque preview" expanded={false} onToggle={() => {}}><p>Opaque full body</p></CommunicationRow>
  </article>));
  const target = host.querySelector<HTMLElement>('[data-message-id="opaque-target"]')!;
  assert.ok(target, "closed rows retain their original search anchor");
  assert.equal(host.querySelectorAll("details[open]").length, 0);
  assert.equal(host.textContent?.includes("Opaque full body"), false);
  await act(async () => { revealChatDisclosures(target); });
  assert.equal(host.querySelectorAll("details[open]").length, 1);
  assert.ok(target.textContent?.includes("Opaque full body"));
  assert.equal(host.querySelectorAll('summary[aria-expanded="true"]').length, 1);
  await act(async () => host.querySelector<HTMLElement>("summary")!.click());
  assert.equal(host.querySelectorAll("details[open]").length, 0, "search-revealed correspondence can be closed again");
} finally {
  await act(async () => root.unmount());
  host.remove();
}
