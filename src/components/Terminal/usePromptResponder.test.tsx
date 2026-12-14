import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { __setInvokeForTest } from "../../lib/bridge";
import { usePromptResponder, type AskedPrompt } from "./usePromptResponder";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const asked = (request: string): AskedPrompt => ({ kind: "permission",
  prompt: { request_id: request, question: request, options: [{ label: "Allow once", value: "allow_once" }] } });
const first = asked("read");
const second = asked("bash");

let host: HTMLDivElement;
let root: Root;
let sent: string[];
let settle: Array<() => void>;
let respond: ReturnType<typeof usePromptResponder>;

function Harness({ readOnly = false }: { latest: AskedPrompt; readOnly?: boolean }) {
  respond = usePromptResponder({ tabId: "tab", readOnly, onSending: () => {}, onAnswered: () => {}, onFailed: () => {} });
  return null;
}
const show = (latest: AskedPrompt, readOnly?: boolean) => act(async () => root.render(<Harness latest={latest} readOnly={readOnly} />));

beforeEach(() => {
  sent = [];
  settle = [];
  __setInvokeForTest(((command: string, args: { identity?: { request_id?: string } }) => {
    if (command === "mux_respond_prompt") sent.push(args.identity?.request_id ?? "unbound");
    return new Promise<void>((resolve) => { settle.push(resolve); });
  }) as never);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  __setInvokeForTest(null);
});

it("answers the request of the card that was clicked, not the one that replaced it", async () => {
  await show(first);
  await show(second);
  void respond(first, "allow_once");
  expect(sent).toEqual(["read"]);
});

it("delivers an answer while the answer to another request is on its way", async () => {
  await show(first);
  void respond(first, "allow_once");
  void respond(second, "allow_once");
  expect(sent).toEqual(["read", "bash"]);
});

it("tells the caller when an answer was not sent, so typed text is never taken for delivered", async () => {
  await show(first);
  const pending = respond(first, "allow_once");
  await expect(respond(first, "allow_once")).rejects.toThrow(/being sent/);
  settle.forEach((done) => done());
  await pending;
  await show(first, true);
  await expect(respond(first, "allow_once")).rejects.toThrow(/closed/);
  expect(sent).toEqual(["read"]);
});
