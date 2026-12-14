import "./ChatComposer.composition.harness";
import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { __setInvokeForTest } from "../../lib/bridge";
import type { PendingPrompt } from "../../lib/types";
import { ComposerApprovalDock } from "./ComposerApprovalDock";

const digit = (key: string, init: KeyboardEventInit = {}) => new KeyboardEvent("keydown", { key, code: `Digit${key}`, bubbles: true, cancelable: true, ...init });

test("a permission is never given from the composer, and on its card a digit means the button that shows it", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const calls: string[] = [];
  const prompt = { question: "opaque", options: [{ label: "No", value: "reject" }, { label: "This time", value: "once" }, { label: "Never again", value: "reject_always" }] };
  try {
    await act(async () => root.render(<><ComposerApprovalDock prompt={prompt} tabId="fixture" active onRespond={async (value) => { calls.push(value); }} /><textarea data-tab-id="fixture" /></>));
    const press = (target: Element, event: KeyboardEvent) => act(async () => { target.dispatchEvent(event); });
    await press(host.querySelector("textarea")!, digit("1"));
    const button = host.querySelector("button")!;
    assert.ok(button.textContent?.includes("1") && button.textContent.includes("This time"));
    await press(button, digit("1", { key: "&" }));
    await press(button, digit("1", { repeat: true }));
    await press(button, digit("1", { keyCode: 229 }));
    await press(button, digit("3"));
    assert.deepEqual(calls, [], "a key that is not shown on a button answers nothing");
    await press(button, digit("1"));
    assert.deepEqual(calls, ["once"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("a card key and a click share one answer; snapshot clearing removes the dock", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const calls: string[] = [];
  const prompt = { question: "opaque-command", options: [{ label: "A", value: "once" }, { label: "B", value: "reject" }] };
  const respond = async (value: string) => { calls.push(value); };
  try {
    await act(async () => root.render(<><ComposerApprovalDock prompt={prompt} tabId="fixture" active onRespond={respond} /></>));
    await act(async () => { host.querySelector("button")!.dispatchEvent(digit("1")); });
    await act(async () => host.querySelector<HTMLButtonElement>("button")!.click());
    assert.deepEqual(calls, ["once"]);
    await act(async () => root.render(null));
    assert.equal(host.querySelector('[aria-label="Approval dock"]'), null);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("a background approval does not consume digits", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const calls: string[] = [];
  const prompt = { question: "opaque", options: [{ label: "A", value: "accept" }] };
  try {
    await act(async () => root.render(<><ComposerApprovalDock prompt={prompt} tabId="fixture" active={false} onRespond={async (value) => { calls.push(value); }} /></>));
    await act(async () => { host.querySelector("button")!.dispatchEvent(digit("1")); });
    assert.deepEqual(calls, []);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("permission with structured file_diffs renders syntax-highlighted diff and Rule 2 buttons without raw method label", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const calls: string[] = [];
  const prompt: PendingPrompt = {
    question: "Writes src/app.ts (+1/-1 lines)\nEdit src/app.ts\nKind: edit\nAllow this tool call?",
    options: [
      { label: "Allow once", value: "allow_once" },
      { label: "Always allow", value: "allow_always" },
      { label: "Reject", value: "reject_once" },
    ],
    file_diffs: [{
      path: "src/app.ts",
      kind: "modify",
      additions: 1,
      deletions: 1,
      hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-const x = 1;", "+const x = 2;"] }],
    }],
  };
  try {
    await act(async () => root.render(<ComposerApprovalDock prompt={prompt} tabId="diff-tab" active onRespond={async (v) => { calls.push(v); }} />));
    assert.ok(!host.textContent?.includes("request_permission"));
    assert.equal(host.querySelector('[data-testid="approval-dock-title"]')?.textContent, "Edit src/app.ts");
    assert.equal(host.querySelector('[data-testid="approval-dock-diff-stats"]')?.textContent?.trim(), "+1 -1");
    assert.ok(host.querySelector('[data-testid="file-diff-hunks"]'));
    const buttons = [...host.querySelectorAll("button")].map((b) => b.textContent?.trim());
    assert.deepEqual(buttons, ["1Allow once", "2Always allow", "3Reject"]);
    const rejectBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Reject"))!;
    await act(async () => rejectBtn.click());
    assert.deepEqual(calls, ["reject_once"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("form elicitation validates fields, ignores digit hotkeys, and submits JSON payload", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const calls: string[] = [];
  const prompt: PendingPrompt = {
    question: "Configure deploy",
    options: [],
    elicitation: {
      mode: "form",
      message: "Configure deploy",
      required: ["region"],
      fields: [
        { name: "region", type: "string", title: "Region", required: true },
        { name: "dryRun", type: "boolean", title: "Dry run", default: true },
      ],
    },
  };
  try {
    await act(async () => root.render(<ComposerApprovalDock prompt={prompt} tabId="form-tab" active onRespond={async (v) => { calls.push(v); }} />));
    const input = host.querySelector<HTMLInputElement>('input[type="text"]')!;
    await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { code: "Digit1", bubbles: true })));
    assert.deepEqual(calls, []);
    const submitBtn = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submitBtn.click());
    assert.ok(host.querySelector('[role="alert"]')?.textContent?.includes("Region is required"));
    assert.deepEqual(calls, []);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
      setter?.call(input, "eu-west-1");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => submitBtn.click());
    assert.deepEqual(calls, [JSON.stringify({ action: "accept", content: { region: "eu-west-1", dryRun: true } })]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("a form with several choices sends the ones picked and leaves optional fields out", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const calls: string[] = [];
  const prompt: PendingPrompt = { question: "Pick", options: [], elicitation: { mode: "form", message: "Pick", fields: [
    { name: "stages", type: "array", required: true, maxItems: 2, enum: ["build", "test", "ship"] },
    { name: "region", type: "string", enum: ["eu", "us"] },
  ] } };
  try {
    await act(async () => root.render(<ComposerApprovalDock prompt={prompt} tabId="multi" active onRespond={async (value) => { calls.push(value); }} />));
    const boxes = [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    const submit = host.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    await act(async () => submit.click());
    assert.ok(host.querySelector('[role="alert"]'));
    for (const box of boxes) await act(async () => box.click());
    await act(async () => submit.click());
    assert.deepEqual(calls, []);
    await act(async () => boxes[1].click());
    await act(async () => submit.click());
    assert.deepEqual(calls.map((value) => JSON.parse(value)), [{ action: "accept", content: { stages: ["build", "ship"] } }]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("url elicitation displays host safely and opens via host open_url", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const calls: string[] = [];
  const opened: unknown[] = [];
  __setInvokeForTest(async (cmd, args) => {
    opened.push([cmd, args]);
    return undefined as never;
  });
  const prompt: PendingPrompt = {
    question: "Sign in to GitHub",
    options: [{ label: "Open sign-in", value: "accept" }, { label: "Decline", value: "decline" }],
    elicitation: {
      mode: "url",
      message: "Sign in to GitHub",
      url: "https://github.com/login/oauth/authorize?state=secret",
      host: "github.com",
    },
  };
  try {
    await act(async () => root.render(<ComposerApprovalDock prompt={prompt} tabId="url-tab" active onRespond={async (v) => { calls.push(v); }} />));
    assert.equal(host.querySelector('[data-testid="elicitation-url-host"]')?.textContent, "github.com");
    assert.ok(!host.textContent?.includes("state=secret"));
    const openBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Open link"))!;
    await act(async () => openBtn.click());
    assert.deepEqual(opened, [["open_url", { url: "https://github.com/login/oauth/authorize?state=secret" }]]);
    assert.deepEqual(calls, ["accept"]);
  } finally {
    __setInvokeForTest(null);
    await act(async () => root.unmount());
    host.remove();
  }
});

test("several questions toggle their options and one button sends them once", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const calls: string[] = [];
  const prompt: PendingPrompt = {
    question: "Features: Select features",
    options: [],
    elicitation: {
      mode: "questions",
      message: "Features: Select features",
      questions: [
        {
          id: "q-1",
          header: "Features",
          question: "Which features?",
          options: [{ label: "Alpha", description: "First" }, { label: "Beta" }],
          multiSelect: true,
        },
        {
          id: "q-2",
          header: "Codeword",
          question: "Provide a codeword",
          options: [{ label: "Default" }],
          multiSelect: false,
        },
      ],
    },
  };
  try {
    await act(async () => root.render(<ComposerApprovalDock prompt={prompt} tabId="q-tab" active onRespond={async (v) => { calls.push(v); }} />));
    assert.equal(host.querySelectorAll("input").length, 0);
    const button = (label: string) => [...host.querySelectorAll("button")].find((item) => item.textContent?.includes(label))!;
    assert.equal([...host.querySelectorAll("button")].some((item) => /^(Submit|Cancel)$/.test(item.textContent ?? "")), false);
    assert.equal(button("Answer").disabled, true);
    await act(async () => button("Alpha").click());
    await act(async () => button("Beta").click());
    assert.equal(button("Answer").disabled, true);
    await act(async () => button("Default").click());
    assert.deepEqual(calls, []);
    await act(async () => button("Answer").click());
    await act(async () => button("Answer").click());
    assert.deepEqual(calls, [JSON.stringify({ action: "answer", answers: { "q-1": ["Alpha", "Beta"], "q-2": "Default" } })]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("one choice answers on click, and a failed answer can be tried again", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const calls: string[] = [];
  let failing = true;
  const prompt: PendingPrompt = { question: "Which color?", options: [], elicitation: { mode: "questions", message: "Which color?",
    questions: [{ id: "q", header: "Color", question: "Which color?", options: [{ label: "Red" }, { label: "Blue" }] }] } };
  try {
    await act(async () => root.render(<ComposerApprovalDock prompt={prompt} tabId="one" active onRespond={async (value) => {
      calls.push(value);
      if (failing) throw new Error("offline");
    }} />));
    const [red, blue] = host.querySelectorAll("button");
    assert.equal(host.querySelectorAll("button").length, 2);
    await act(async () => red.click());
    failing = false;
    await act(async () => blue.click());
    await act(async () => red.click());
    assert.deepEqual(calls.map((value) => JSON.parse(value).answers.q), ["Red", "Blue"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
