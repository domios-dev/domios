import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { AgentRuntimeQuestion } from "../../lib/agentRuntimeQuestions";
import { ToolCallBubble } from "../../../packages/chat-ui/src/ToolCallBubble";
import { ChatBlockHostProvider } from "../../../packages/chat-ui/src/blocks/ChatBlockHost";
import { useTranscriptBlockHost } from "./useTranscriptBlockHost";
import { RuntimeQuestionCard } from "./RuntimeQuestionCard";

const bridge = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../../lib/bridge", () => bridge);
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("uses the existing question control and sends the native answer once through the durable command", async () => {
  const status = { send_id: "receipt", tab_id: "owned", state: "written" as const, error: null, ledger_id: "ledger", sequence: 1, retained_from: 1 };
  const item: AgentRuntimeQuestion = {
    threadId: "thread", itemId: "item", response: "message", createdAt: 1,
    questions: [{ id: "q", text: "Fixture question", options: [{ value: "native-a", label: "Display A" }], allowFreeText: false }],
  };
  bridge.invoke.mockResolvedValue(status);
  const receipt = vi.fn();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeQuestionCard tabId="owned" item={item} onReceipt={receipt} />));
    const option = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Display A")!;
    expect(option).not.toBeNull();
    expect(option.getAttribute("type")).toBe("button");
    expect(host.querySelector("input")).toBeNull();
    await act(async () => option.click());
    const submit = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Answer"))!;
    await act(async () => { submit.click(); submit.click(); });
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("agent_runtime_answer_question", {
      tabId: "owned", itemId: "item", answers: [{ questionId: "q", values: ["native-a"] }],
    });
    expect(receipt).toHaveBeenCalledExactlyOnceWith(status);
    expect(host.querySelector('[data-testid="interactive-question"]')?.textContent).toContain("Fixture question");
    expect(host.querySelector('[data-testid="interactive-question"]')?.textContent).toContain("Display A");
    expect(host.querySelector('[role="group"][aria-label="Options"]')).toBeNull();
    expect(host.contains(option)).toBe(false);
    expect(host.contains(submit)).toBe(false);
    const deliveryDisclosure = host.querySelector<HTMLButtonElement>('button[aria-label="Sending"][aria-haspopup="dialog"]');
    expect(deliveryDisclosure).not.toBeNull();
    expect([...host.querySelectorAll('button:not(:disabled)')]).toEqual([deliveryDisclosure]);
    await act(async () => root.render(<RuntimeQuestionCard tabId="owned" item={{ ...item, resolved: { answers: [], sendId: "receipt", status } }} onReceipt={receipt} />));
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
  } finally { await act(async () => root.unmount()); }
});

it("keeps the answer visibly sending until the reply resolves and restores the choices on refusal", async () => {
  let reject = (_cause: Error) => {};
  bridge.invoke.mockReset();
  bridge.invoke.mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
  const item: AgentRuntimeQuestion = {
    threadId: "thread", itemId: "pending", response: "message", createdAt: 1,
    questions: [{ id: "q", text: "Fixture question", options: [{ value: "native-a", label: "Display A" }], allowFreeText: false }],
  };
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeQuestionCard tabId="owned" item={item} onReceipt={() => {}} />));
    const option = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === "Display A")!;
    await act(async () => option.click());
    const submit = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.includes("Answer"))!;
    await act(async () => { submit.click(); submit.click(); });
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Sending answer…");
    expect(option.disabled).toBe(true);
    expect(host.textContent).not.toContain("Answered");
    await act(async () => reject(new Error("offline")));
    expect(host.textContent).toContain("offline");
    expect(option.disabled).toBe(false);
    expect(option.getAttribute("aria-pressed")).toBe("true");
  } finally { await act(async () => root.unmount()); }
});


it("keeps the pending record compact when the same native question is already shown", async () => {
  const item: AgentRuntimeQuestion = {
    threadId: "thread", itemId: "call-item", response: "message", createdAt: 1,
    questions: [{ id: "q", text: "Choose a mode?", options: [{ value: "safe", label: "Safe" }], allowFreeText: false }],
  };
  function View({ live }: { live: AgentRuntimeQuestion }) {
    const host = useTranscriptBlockHost({}, undefined, undefined, false, () => null, [live]);
    return <ChatBlockHostProvider value={host}>
      <ToolCallBubble expanded={false} onToggle={() => {}} message={{
        id: "record", type: "tool_call", content: "", toolId: "call-item", toolName: "AskUserQuestion", toolStatus: "running",
        toolInput: { questions: [{ question: "Choose a mode?", options: [{ label: "Safe" }] }] },
      }} />
      <RuntimeQuestionCard tabId="owned" item={live} onReceipt={() => {}} />
    </ChatBlockHostProvider>;
  }
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<View live={item} />));
    expect(host.querySelector('[data-testid="chat-tool-call"]')?.textContent).toContain("Question for you");
    expect(host.querySelector('[data-testid="chat-tool-call"]')?.textContent).not.toContain("Choose a mode?");
    expect(host.textContent?.match(/Choose a mode\?/g)).toHaveLength(1);
    expect(host.querySelector('.ct-motion-spinner, [role="timer"]')).toBeNull();
    await act(async () => root.render(<View live={{ ...item, itemId: "unrelated", questions: [{ ...item.questions[0], text: "Another question?" }] }} />));
    expect(host.querySelector('[data-testid="chat-tool-call"]')?.textContent).toContain("Choose a mode?");
  } finally { await act(async () => root.unmount()); }
});
