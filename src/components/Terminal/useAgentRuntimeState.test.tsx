import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useAgentRuntimeState } from "./useAgentRuntimeState";
import type { AgentRuntimeState } from "../../lib/agentRuntimeState";
const bridge=vi.hoisted(()=>({invoke:vi.fn(),listen:vi.fn()}));
vi.mock("../../lib/bridge",()=>bridge);
(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true;

it("routes loaded-history Retry to the checkpoint endpoint and accepts the resulting history state",async()=>{
  bridge.listen.mockResolvedValue(()=>{});
  bridge.invoke.mockResolvedValue({state:"loaded",epoch:1,history:"complete",historyPages:12});
  const host=document.createElement("div"),root=createRoot(host);
  const snapshot:AgentRuntimeState={state:"loaded",epoch:1,history:"failed",historyPages:8,historyError:"fixture-deadline"};
  let view:ReturnType<typeof useAgentRuntimeState>|undefined;
  function Harness(){view=useAgentRuntimeState("own-tab","nonce",snapshot);return null;}
  try {
    await act(async()=>root.render(<Harness/>));
    await act(async()=>view!.retry());
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("agent_runtime_retry",{tabId:"own-tab"});
    expect(view!.state).toMatchObject({state:"loaded",history:"complete",historyPages:12});
  } finally {await act(async()=>root.unmount());}
});

it("preserves authAuthority across restored snapshot hydration and live updates",async()=>{
  bridge.listen.mockResolvedValue(()=>{});
  const host=document.createElement("div"),root=createRoot(host);
  const authority={
    targetInstallationId:"inst-1",
    targetAccount:"default",
    accountLabel:"owner@example.test",
    billingMode:"subscription" as const,
    cliAuth:"authenticated" as const,
    sdkAuth:"authorized" as const,
    entitlement:"blocked_unverified" as const,
    skipLogin:true,
    allowedForInference:false,
  };
  let view:ReturnType<typeof useAgentRuntimeState>|undefined;
  function Harness({snapshot}:{snapshot:AgentRuntimeState}){view=useAgentRuntimeState("restored-tab","nonce-1",snapshot);return null;}
  try {
    await act(async()=>root.render(<Harness snapshot={{state:"loaded",epoch:2,auth:"signedIn",authAuthority:authority}}/>));
    expect(view!.state?.authAuthority).toEqual(authority);
    await act(async()=>root.render(<Harness snapshot={{state:"loaded",epoch:2,auth:"signedIn",history:"complete"}}/>));
    expect(view!.state?.authAuthority).toEqual(authority);
  } finally {await act(async()=>root.unmount());}
});

const DETAILS: Record<string, NonNullable<AgentRuntimeState["pendingPromptDetail"]>> = {
  question: { requestId: "r1", elicitation: { mode: "questions", message: "Pick", questions: [
    { id: "q", header: "Color", question: "Which?", multiSelect: false, options: [{ label: "Red" }, { label: "Blue" }] }] } },
  form: { requestId: "r1", elicitation: { mode: "form", message: "Fill", fields: [{ name: "key", type: "string" }] } },
  diff: { requestId: "r1", fileDiffs: [{ path: "a.ts", additions: 1, deletions: 0, lines: [] }] as never },
};

/** Every field set, so a field the hook forgets to carry fails here. */
const FULL: Required<Omit<AgentRuntimeState, "reason" | "restoreState" | "storeMismatch">> = {
  openingLarge: true, autoRestart: { attempt: 1, limit: 3 }, agentName: "Agent", iconSvg: "<svg/>", binaryVersion: "1.2.3",
  backgroundProcesses: { rootThreadId: "t", bindingNonce: "n", epoch: 1, processes: [] } as never,
  controls: { models: [] } as never, authentication: {} as never, startupNote: "getting", notice: "note", accessFailure: "blocked", requiredSecrets: ["KEY"],
  apiKeyMethods: ["key"], loginBinding: { nonce: "n", epoch: 1 }, auth: "signedIn",
  loginIdentity: {instance: "host", revision: 1, loginId: "l", binding: {nonce: "n", epoch: 1}},
  startId: "4e6d4506-29ca-4b54-a41e-0b2f6d2b2c88",
  authAuthority: { cliAuth: "authenticated", sdkAuth: "authorized", entitlement: "verified", skipLogin: true },
  accountInUse: { change: { from: "a", to: "b", id: "c" } },
  loginCodeInput: true, codeSubmission: { status: "accepted", loginId: "l" }, preferredLoginMethod: { apiKey: false },
  loginChoices: [{ id: "a", label: "A" }], loginMethods: ["browser"], loginProviderName: "P", loginTerminal: true,
  login: { status: "completed" }, state: "loaded", epoch: 1, failureCode: "deadline", unavailableModels: ["m"],
  active_turn_started_at_ms: 5, active_turn_flow_id: "opaque-flow", last_turn_duration_ms: 6, history: "complete", historyPages: 2, historyError: "none",
  sessionCapabilities: { fork: true }, pendingPromptDetail: DETAILS.question, compaction: null,
};

async function mounted(snapshot: AgentRuntimeState, request: string | null) {
  let emit: (event: { payload: unknown }) => void = () => {};
  bridge.listen.mockImplementation(async (_name: string, handler: typeof emit) => { emit = handler; return () => {}; });
  const root = createRoot(document.createElement("div"));
  let view!: ReturnType<typeof useAgentRuntimeState>;
  const questions: never[] = [];
  function Harness(props: { snapshot: AgentRuntimeState; request: string | null }) {
    view = useAgentRuntimeState("tab", "nonce", props.snapshot, questions, props.request);
    return null;
  }
  const render = (next: AgentRuntimeState, id: string | null) => act(async () => root.render(<Harness snapshot={next} request={id} />));
  await render(snapshot, request);
  return {
    view: () => view, render,
    event: (state: AgentRuntimeState, extra = {}) => act(async () => emit({ payload: { tab_id: "tab", session_binding_nonce: "nonce", state, ...extra } })),
    unmount: () => act(async () => root.unmount()),
  };
}

it("carries the whole snapshot and keeps its identity while nothing changes", async () => {
  const scene = await mounted(structuredClone(FULL), "r1");
  const first = scene.view();
  expect(first.state).toEqual(FULL);
  await scene.render(structuredClone(FULL), "r1");
  await scene.event(structuredClone(FULL));
  expect(scene.view()).toBe(first);
  await scene.event({ ...structuredClone(FULL), last_turn_duration_ms: 7 });
  expect(scene.view().state?.controls).toBe(first.state?.controls);
  expect(scene.view().promptDetail).toBe(first.promptDetail);
  await scene.render(structuredClone(FULL), "r1");
  expect(scene.view().state?.last_turn_duration_ms).toBe(7);
  await scene.unmount();
});

it.each(Object.entries(DETAILS))("keeps the %s detail exactly as long as its prompt is open", async (_kind, detail) => {
  const bare: AgentRuntimeState = { state: "loaded", epoch: 1 };
  const scene = await mounted({ ...bare, pendingPromptDetail: detail }, "r1");
  expect(scene.view().promptDetail).toEqual(detail);
  await scene.event(bare);
  expect(scene.view().promptDetail).toEqual(detail);
  await scene.event(bare, { questions: [] });
  expect(scene.view().promptDetail).toEqual(detail);
  await scene.render({ ...bare, pendingPromptDetail: detail }, null);
  expect(scene.view().promptDetail).toBeNull();
  await scene.render(bare, "r2");
  expect(scene.view().promptDetail).toBeNull();
  await scene.event({ ...bare, pendingPromptDetail: { ...detail, requestId: "r2" } });
  expect(scene.view().promptDetail?.requestId).toBe("r2");
  await scene.unmount();
});

it("a question event changes only the core state it reports", async () => {
  const scene = await mounted(structuredClone(FULL), "r1");
  await scene.event({ state: "loaded", epoch: 1 }, { questions: [] });
  expect(scene.view().state).toMatchObject({ auth: "signedIn", loginBinding: FULL.loginBinding, controls: FULL.controls });
  expect(scene.view().state?.failureCode).toBeUndefined();
  await scene.unmount();
});

it("clears pre-sleep runtime state and accepts a fresh lower-epoch loaded session on wake", async () => {
  let emit!: (event: { payload: { tab_id: string; session_binding_nonce: string | null; state: AgentRuntimeState } }) => void;
  bridge.listen.mockImplementation(async (_name: string, handler: typeof emit) => { emit = handler; return () => {}; });
  const root = createRoot(document.createElement("div"));
  const questions: never[] = [];
  let view!: ReturnType<typeof useAgentRuntimeState>;
  function Harness(props: { snapshot: AgentRuntimeState | null; frozen: boolean }) {
    view = useAgentRuntimeState("tab", "nonce", props.snapshot, questions, null, props.frozen);
    return null;
  }
  const render = (snapshot: AgentRuntimeState | null, frozen: boolean) =>
    act(async () => root.render(<Harness snapshot={snapshot} frozen={frozen} />));
  try {
    await render({ state: "loaded", epoch: 2, history: "complete" }, false);
    expect(view.state).toMatchObject({ state: "loaded", epoch: 2 });
    // Tab goes to sleep: snapshot clears and frozen flips true.
    await render(null, true);
    expect(view.state).toBeNull();
    // Tab wakes into a fresh session whose epoch starts at 1 under the same binding nonce.
    await render(null, false);
    await act(async () => emit({
      payload: { tab_id: "tab", session_binding_nonce: "nonce", state: { state: "loaded", epoch: 1, history: "complete" } },
    }));
    expect(view.state).toMatchObject({ state: "loaded", epoch: 1, history: "complete" });
  } finally {
    await act(async () => root.unmount());
  }
});

it("does not trigger an extra render when snapshotQuestions is a fresh equal array, and updates when a real question arrives", async () => {
  bridge.listen.mockResolvedValue(() => {});
  const root = createRoot(document.createElement("div"));
  let renders = 0;
  let view!: ReturnType<typeof useAgentRuntimeState>;
  function Harness(props: { snapshot: AgentRuntimeState; questions: import("../../lib/agentRuntimeQuestions").AgentRuntimeQuestion[] }) {
    renders += 1;
    view = useAgentRuntimeState("tab-q", "nonce-q", props.snapshot, props.questions);
    return null;
  }
  const snap = (): AgentRuntimeState => ({ state: "loaded", epoch: 1, auth: "signedIn" });
  try {
    await act(async () => root.render(<Harness snapshot={snap()} questions={[]} />));
    const afterMount = renders;
    const initialView = view;
    // Fresh cloned snapshot + fresh empty questions array must not schedule a second render.
    await act(async () => root.render(<Harness snapshot={snap()} questions={[]} />));
    expect(renders).toBe(afterMount + 1);
    expect(view).toBe(initialView);

    // Real waiting question must update immediately.
    const question = { threadId: "t1", itemId: "item-1", questions: [{ id: "q1", header: "Confirm", question: "Continue?", options: [] }] } as unknown as import("../../lib/agentRuntimeQuestions").AgentRuntimeQuestion;
    await act(async () => root.render(<Harness snapshot={snap()} questions={[question]} />));
    expect(view.questions).toHaveLength(1);
    expect(view.questions[0].itemId).toBe("item-1");

    // Re-rendering with a cloned equal question array must not trigger an extra render.
    const afterQuestion = renders;
    const questionView = view;
    await act(async () => root.render(<Harness snapshot={snap()} questions={[structuredClone(question)]} />));
    expect(renders).toBe(afterQuestion + 1);
    expect(view).toBe(questionView);
  } finally {
    await act(async () => root.unmount());
  }
});
