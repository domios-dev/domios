import "./ChatComposer.composition.harness";
import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { ComposerDock } from "./ComposerDock";
import { ComposerCard } from "./ComposerCard";
import type { ComposerMode } from "./composerLayoutModel";
import { ComposerSignInSurface } from "./ComposerSignInSurface";

test("mode changes preserve the focused textarea and composition event boundary", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (mode: ComposerMode) => <ComposerDock mode={mode}><ComposerCard footer={<button>Model</button>}><textarea aria-label="Draft" defaultValue="opaque" /></ComposerCard><button>Send</button></ComposerDock>;
  try {
    await act(async () => root.render(render("floating")));
    const editor = host.querySelector("textarea")!;
    editor.focus();
    let commits = 0;
    editor.addEventListener("compositionend", () => commits++);
    editor.dispatchEvent(new Event("compositionstart", { bubbles: true }));
    await act(async () => root.render(render("docked")));
    assert.equal(host.querySelector("textarea"), editor);
    assert.equal(document.activeElement, editor);
    assert.equal(editor.value, "opaque");
    editor.dispatchEvent(new Event("compositionend", { bubbles: true }));
    assert.equal(commits, 1);
    await act(async () => root.render(render("floating")));
    assert.equal(host.querySelector("textarea"), editor);
  } finally { await act(async () => root.unmount()); host.remove(); }
});

test("the sign-in overlay keeps the editor mounted and inert without taking focus on arrival or success", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (state: string | null) => <>
    <button aria-label="Chat status">Status</button>
    <ComposerSignInSurface overlay={state && <section aria-label="Sign in"><p>{state}</p><input aria-label="Returned code" /></section>}>
      <ComposerDock mode="floating"><ComposerCard footer={<button>Send</button>}>
        <textarea aria-label="Draft" defaultValue="Unsent draft" />
      </ComposerCard></ComposerDock>
    </ComposerSignInSurface>
  </>;
  try {
    await act(async () => root.render(render(null)));
    const editor = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Draft"]')!;
    const status = host.querySelector<HTMLButtonElement>('button[aria-label="Chat status"]')!;
    status.focus();
    let code: HTMLInputElement | null = null;
    for (const state of ["Signed out", "Waiting for code", "Checking", "Failed"]) {
      await act(async () => root.render(render(state)));
      assert.equal(host.querySelector('textarea[aria-label="Draft"]'), editor);
      assert.equal(editor.value, "Unsent draft");
      assert.ok(editor.closest("[inert]"));
      assert.equal(status.closest("[inert]"), null);
      assert.equal(document.activeElement, status);
      const current = host.querySelector<HTMLInputElement>('input[aria-label="Returned code"]');
      if (code) assert.equal(current, code);
      code = current;
    }
    await act(async () => root.render(render(null)));
    assert.equal(host.querySelector('section[aria-label="Sign in"]'), null);
    assert.equal(host.querySelector('textarea[aria-label="Draft"]'), editor);
    assert.equal(editor.closest("[inert]"), null);
    assert.equal(document.activeElement, status);
  } finally { await act(async () => root.unmount()); host.remove(); }
});
