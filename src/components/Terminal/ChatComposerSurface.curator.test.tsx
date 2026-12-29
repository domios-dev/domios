import "./ChatComposer.composition.harness";
import assert from "node:assert/strict";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ChatComposerSurface } from "./ChatComposerSurface";

async function main() {
  const host = document.createElement("div");
  const root = createRoot(host);
  let mounted = false;
  function Composer() { mounted = true; return <textarea aria-label="Message" />; }
  try {
    await act(async () => root.render(
      <ChatComposerSurface view={{ kind: "none" }} tab={{ role_profile: "curator" }}>
        <Composer />
      </ChatComposerSurface>,
    ));
    assert([...host.querySelectorAll('[role="status"]')].some(node => node.textContent === "Curator round, read-only"));
    assert.equal(host.querySelector("textarea, input, [contenteditable]"), null);
    const status = host.querySelector<HTMLButtonElement>('button[aria-label="Chat status"]');
    assert(status);
    assert.equal(status.getAttribute("aria-haspopup"), "dialog");
    assert.deepEqual([...host.querySelectorAll("button")], [status]);
    assert.equal(mounted, false);
    await act(async () => root.render(
      <ChatComposerSurface view={{ kind: "none" }} tab={{ role_profile: "planner" }}>
        <Composer />
      </ChatComposerSurface>,
    ));
    assert(host.querySelector('textarea[aria-label="Message"]'));
    assert.equal(mounted, true);
    console.log("Curator composer: input policy and status control passed");
  } finally {
    await act(async () => root.unmount());
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
