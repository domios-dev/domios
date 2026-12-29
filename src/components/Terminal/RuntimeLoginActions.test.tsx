import {act, useState, type ComponentProps} from "react";
import {createRoot} from "react-dom/client";
import {beforeEach,expect,it,vi} from "vitest";
import { AgentRuntimeBanner } from "./AgentRuntimeBanner";
import {RuntimeLoginActions as LoginActions} from "./RuntimeLoginActions";
import {RecoveryDock, RecoveryScope} from "./recovery/RecoveryScope";
import {takeNeighborFocus} from "../Neighbors/neighborFocus";
import {mergeRemoteRuntimeLoginReply} from "../../lib/cloudBootstrap/model";
import {runtimeAuthBlockedSummary, runtimeStateFromSnapshot} from "../../lib/agentRuntimeState";
import type {AgentRuntimeState} from "../../lib/agentRuntimeState";
import { LOGIN_REPLACE_TIMEOUT_MS } from "./useRuntimeLogin";
import { publicLoginView } from "./runtimeLoginIdentity";
const bridge=vi.hoisted(()=>({invoke:vi.fn(),openUrl:vi.fn()}));
const daemon=vi.hoisted(()=>({read:vi.fn(),peer:vi.fn()}));
vi.mock("../../lib/daemonBootstrap",async original=>({...await original<typeof import("../../lib/daemonBootstrap")>(),daemonTransportForPeer:(peer?:string)=>{daemon.peer(peer);return {json:daemon.read};}}));
vi.mock("../../lib/bridge",()=>({invoke:bridge.invoke}));
vi.mock("../../lib/nativeBridge",()=>({nativeBridge:{openUrl:bridge.openUrl}}));
vi.mock("../../store/multiplexer/hooks",()=>({useMuxSelector:(select:(state:unknown)=>unknown)=>select({tabs:{owned:{session_binding_nonce:"own-nonce",agent_session_id:"own-session"}}})}));
(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
const ownerResponses = new Map<string, AgentRuntimeState>();
function RuntimeLoginActions(props:ComponentProps<typeof LoginActions>) {
  const segments = props.tabId.split("/");
  ownerResponses.set(segments[segments.length - 1], props.state);
  return <LoginActions {...props}/>;
}
beforeEach(()=>{
  ownerResponses.clear(); daemon.peer.mockReset();
  daemon.read.mockReset().mockImplementation((_method:string,path:string)=>{
    const tab=decodeURIComponent(path.split("/")[3]);
    const state=ownerResponses.get(tab);
    return state?Promise.resolve(signinReply(state)):Promise.reject(new Error("unavailable"));
  });
});

function signinState(id:string, revision:number):AgentRuntimeState {
  const binding={installationId:"computer",tabId:"owned",providerId:"fixture",nonce:"binding",epoch:1};
  return {state:"loginPending",epoch:1,auth:"signedOut",loginCodeInput:true,loginBinding:binding,
    loginIdentity:{instance:"host-instance",loginId:id,revision,binding},
    login:{status:"pending",loginId:id,method:"browser",url:`https://example.test/${id}`,codeInput:true}};
}
const signinReply=(state:AgentRuntimeState)=>({state,login:state.login,loginBinding:state.loginBinding,loginIdentity:state.loginIdentity});
function startIdAt(index: number) {
  const id = bridge.invoke.mock.calls[index][1].request.startId;
  expect(id).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
  for (const call of bridge.invoke.mock.calls.slice(0, index)) expect(id).not.toBe(call[1].request.startId);
  return id as string;
}
async function enterCode(host:HTMLElement,value:string) {
  const input=host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')!;
  await act(async()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,value);input.dispatchEvent(new Event("input",{bubbles:true}));});
}
async function openOtherWays(host: HTMLElement) {
  const trigger = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Other ways")!;
  await act(async () => trigger.click());
  return document.querySelector<HTMLElement>('[role="dialog"][aria-label="Other ways"]')!;
}

it("a public snapshot never supplies a challenge when the owner-only login read is forbidden",async()=>{
  daemon.read.mockRejectedValue({status:403});
  const state={...signinState("private",1),login:{...signinState("private",1).login!,
    userCode:"opaque-private-device-code",instructions:"opaque-private-instructions",error:"opaque-private-error"},
    codeSubmission:{loginId:"private",status:"uncertain" as const,reason:"opaque-private-submission-reason"}};
  const host=document.createElement("div"),root=createRoot(host);
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={state}/>));
    expect(daemon.read).toHaveBeenCalledTimes(1);
    expect(host.querySelector('a[aria-label="Open sign-in page"]')).toBeNull();
    for(const secret of [state.login.url,state.login.userCode,state.login.instructions,state.login.error])expect(host.textContent).not.toContain(secret);
    expect(host.textContent).not.toContain(state.codeSubmission.reason);
    expect(Array.from(host.querySelectorAll("button")).some(button=>button.textContent==="Start again")).toBe(true);
  } finally {await act(async()=>root.unmount());}
});

it("only an active login identity change reads its owner challenge and ordinary runtime events make no reads",async()=>{
  const a=signinState("A",1),b=signinState("B",2);
  daemon.read.mockResolvedValue(signinReply(a));
  const host=document.createElement("div"),root=createRoot(host);
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={publicLoginView(a)}/>));
    expect(host.querySelector('a[aria-label="Open sign-in page"]')?.getAttribute("href")).toBe(a.login!.url);
    for(const notice of ["opaque-1","opaque-2","opaque-3"]) {
      await act(async()=>root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={{...publicLoginView(a),notice}}/>));
    }
    expect(daemon.read).toHaveBeenCalledTimes(1);
    daemon.read.mockResolvedValue(signinReply(b));
    await act(async()=>root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={publicLoginView(b)}/>));
    expect(daemon.read).toHaveBeenCalledTimes(2);
    expect(host.querySelector('a[aria-label="Open sign-in page"]')?.getAttribute("href")).toBe(b.login!.url);
    await act(async()=>root.render(<RuntimeLoginActions isActive={false} tabId="mesh:peer/owned" state={publicLoginView(signinState("C",3))}/>));
    expect(daemon.read).toHaveBeenCalledTimes(2);
  } finally {await act(async()=>root.unmount());}
});

it("authoritative return supersedes stale A with completed or B and clears code typed for A",async()=>{
  const visibility=vi.spyOn(document,"visibilityState","get");
  try {for(const completed of [false,true]) {
    bridge.invoke.mockReset().mockResolvedValue({});daemon.read.mockReset();
    const a=signinState("A",1),b=signinState("B",2);
    const next:AgentRuntimeState=completed?{...signinState("A",2),state:"loaded",auth:"signedIn",login:{status:"completed",loginId:"A"}}:b;
    daemon.read.mockResolvedValueOnce(signinReply(a)).mockResolvedValueOnce(signinReply(next));
    const host=document.createElement("div"),root=createRoot(host);
    try {
      visibility.mockReturnValue("visible");
      await act(async()=>root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={a}/>));
      await enterCode(host,"opaque-code-A");
      visibility.mockReturnValue("hidden");await act(async()=>document.dispatchEvent(new Event("visibilitychange")));
      visibility.mockReturnValue("visible");await act(async()=>document.dispatchEvent(new Event("visibilitychange")));
      if(completed)expect(host.querySelector('input[aria-label="Sign-in code"]')).toBeNull();
      else {
        expect(host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')?.value).toBe("");
        await act(async()=>host.querySelector('form[aria-label="Sign-in code"]')!.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true})));
      }
      expect(bridge.invoke).not.toHaveBeenCalled();
    } finally {await act(async()=>root.unmount());}
  }} finally {visibility.mockRestore();}
});

it("late A reads and hanging A submissions cannot block or overwrite usable B",async()=>{
  bridge.invoke.mockReset();
  const visibility=vi.spyOn(document,"visibilityState","get").mockReturnValue("visible");
  let readA!:(value:unknown)=>void,codeA!:(value:unknown)=>void,codeB!:(value:unknown)=>void;
  const a=signinState("A",1),b=signinState("B",3);
  daemon.read.mockResolvedValueOnce(signinReply(a)).mockImplementationOnce(()=>new Promise(resolve=>{readA=resolve;}));
  bridge.invoke.mockImplementationOnce(()=>new Promise(resolve=>{codeA=resolve;}))
    .mockResolvedValueOnce(signinReply(b)).mockImplementationOnce(()=>new Promise(resolve=>{codeB=resolve;}));
  const host=document.createElement("div"),root=createRoot(host);
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={a}/>));
    await enterCode(host,"opaque-code-A");
    await act(async()=>host.querySelector('form[aria-label="Sign-in code"]')!.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true})));
    visibility.mockReturnValue("hidden");await act(async()=>document.dispatchEvent(new Event("visibilitychange")));
    visibility.mockReturnValue("visible");await act(async()=>document.dispatchEvent(new Event("visibilitychange")));
    await act(async()=>Array.from(host.querySelectorAll("button")).find(button=>button.textContent==="Start again")!.click());
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')?.disabled).toBe(false);
    await enterCode(host,"opaque-code-B");
    await act(async()=>readA(signinReply(a)));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')?.value).toBe("opaque-code-B");
    await act(async()=>host.querySelector('form[aria-label="Sign-in code"]')!.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true})));
    expect(bridge.invoke.mock.calls[2][1].request).toEqual(expect.objectContaining({loginId:"B",code:"opaque-code-B"}));
    await act(async()=>codeA({...signinReply(signinState("A",2)),outcome:"accepted"}));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')?.disabled).toBe(true);
    expect(bridge.invoke).toHaveBeenCalledTimes(3);
    await act(async()=>codeB({...signinReply({...b,codeSubmission:{loginId:"B",status:"accepted"}}),outcome:"accepted"}));
  } finally {await act(async()=>root.unmount());visibility.mockRestore();}
});

it("a hung replacement has a short deadline and another press cannot be overwritten by its late result",async()=>{
  vi.useFakeTimers();bridge.invoke.mockReset();
  const a=signinState("A",1),b=signinState("B",3);
  daemon.read.mockResolvedValue(signinReply(a));
  let old!:(value:unknown)=>void;
  bridge.invoke.mockImplementationOnce(()=>new Promise(resolve=>{old=resolve;})).mockResolvedValueOnce(signinReply(b));
  const host=document.createElement("div"),root=createRoot(host);
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={a}/>));
    const restart=()=>Array.from(host.querySelectorAll("button")).find(button=>button.textContent==="Start again")!;
    await act(async()=>restart().click());
    await act(async()=>vi.advanceTimersByTimeAsync(LOGIN_REPLACE_TIMEOUT_MS));
    expect(host.textContent).toContain("Start again");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    await act(async()=>restart().click());
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
    await enterCode(host,"opaque-current-code");
    await act(async()=>old(signinReply(signinState("old-B",2))));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')?.value).toBe("opaque-current-code");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')?.disabled).toBe(false);
  } finally {await act(async()=>root.unmount());vi.useRealTimers();}
});

it("only the shown chat reads once for a visibility pageshow and focus return",async()=>{
  daemon.read.mockResolvedValue(signinReply(signinState("A",1)));daemon.peer.mockClear();
  const visibility=vi.spyOn(document,"visibilityState","get").mockReturnValue("visible");
  const host=document.createElement("div"),root=createRoot(host);
  const render=(shown:boolean)=><><RuntimeLoginActions isActive={false} tabId="mesh:hidden/owned" state={{...signinState("hidden",1),login:null}}/>
    <RuntimeLoginActions isActive={shown} tabId="mesh:shown/owned" state={signinState("A",1)}/></>;
  try {
    await act(async()=>root.render(render(true)));
    expect(daemon.read).toHaveBeenCalledTimes(1);expect(daemon.peer).toHaveBeenCalledExactlyOnceWith("shown");
    visibility.mockReturnValue("hidden");await act(async()=>document.dispatchEvent(new Event("visibilitychange")));
    visibility.mockReturnValue("visible");await act(async()=>{document.dispatchEvent(new Event("visibilitychange"));window.dispatchEvent(new Event("pageshow"));});
    await act(async()=>window.dispatchEvent(new Event("focus")));
    expect(daemon.read).toHaveBeenCalledTimes(2);
    expect(daemon.peer.mock.calls.every(call=>call[0]==="shown")).toBe(true);
    await act(async()=>root.render(render(false)));
    await act(async()=>{window.dispatchEvent(new Event("pageshow"));window.dispatchEvent(new Event("focus"));});
    expect(daemon.read).toHaveBeenCalledTimes(2);
  } finally {visibility.mockRestore();await act(async()=>root.unmount());}
});

it("keeps the same pending code flow after mail/Safari return and restores it after a killed page",async()=>{
  bridge.invoke.mockReset().mockResolvedValue({});
  daemon.read.mockReset();daemon.peer.mockReset();
  const state:AgentRuntimeState={state:"loginPending",epoch:3,loginCodeInput:true,
    loginBinding:{nonce:"own-nonce",epoch:3,tabId:"owned",installationId:"peer"},
    login:{status:"pending",loginId:"same-attempt",url:"https://example.test/opaque",codeInput:true,expiresAtMs:Date.now()+900000}};
  daemon.read.mockResolvedValue({state,login:state.login,loginBinding:state.loginBinding});
  const visibility=vi.spyOn(document,"visibilityState","get");
  const host=document.createElement("div");let root=createRoot(host);
  try {
    visibility.mockReturnValue("visible");
    await act(async()=>root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={state}/>));
    expect(host.querySelector('input[aria-label="Sign-in code"]')).not.toBeNull();
    daemon.read.mockClear();
    visibility.mockReturnValue("hidden");
    await act(async()=>document.dispatchEvent(new Event("visibilitychange")));
    await act(async()=>root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={{...state,login:null}}/>));
    visibility.mockReturnValue("visible");
    await act(async()=>{document.dispatchEvent(new Event("visibilitychange"));window.dispatchEvent(new Event("pageshow"));});
    expect(daemon.read).toHaveBeenCalledExactlyOnceWith("GET","/api/tabs/owned/agent/runtime/login",expect.objectContaining({timeoutMs:5000}));
    expect(daemon.peer).toHaveBeenLastCalledWith("peer");
    expect(host.querySelector('input[aria-label="Sign-in code"]')).not.toBeNull();
    expect(host.textContent).toContain("Copy link");
    expect(host.textContent).toContain("You can leave this screen, the sign-in stays open.");
    expect(bridge.invoke).not.toHaveBeenCalled();
    await act(async()=>root.unmount());
    root=createRoot(host);
    await act(async()=>root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={{...state,login:null}}/>));
    expect(daemon.read).toHaveBeenCalledTimes(2);
    expect(host.querySelector('input[aria-label="Sign-in code"]')).not.toBeNull();
    await act(async()=>Array.from(host.querySelectorAll("button")).find(button=>button.textContent==="Cancel")!.click());
    expect(bridge.invoke).toHaveBeenLastCalledWith("agent_runtime_login",{tabId:"mesh:peer/owned",request:{action:"cancel",loginId:"same-attempt",binding:state.loginBinding}});
  } finally {visibility.mockRestore();await act(async()=>root.unmount());}
});

it("shows the supported code field before the link arrives and offers one immediate restart",async()=>{
  bridge.invoke.mockReset().mockResolvedValue({});
  const host=document.createElement("div");const root=createRoot(host);
  const state:AgentRuntimeState={state:"loginPending",epoch:3,loginCodeInput:true,login:{status:"pending",loginId:"pending-no-url",choice:"subscription"}};
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="owned" state={state}/>));
    expect(host.querySelector('input[aria-label="Sign-in code"]')).not.toBeNull();
    const restart=Array.from(host.querySelectorAll("button")).find(button=>button.textContent==="Start again")!;
    await act(async()=>{restart.click();restart.click();});
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("agent_runtime_login",{tabId:"owned",request:{action:"replace",ownerConfirmed:true,method:"browser",methodId:"subscription",loginId:"pending-no-url",startId:startIdAt(0)}});
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  } finally {await act(async()=>root.unmount());}
});

it.each([
  { state: "loaded", epoch: 1, auth: "signedIn", loginMethods: ["browser"] },
  { state: "loaded", epoch: 1, authentication: { state: "authenticated", methods: [] } },
] satisfies AgentRuntimeState[])("renders no sign-in heading or controls for authenticated runtime state", async state => {
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" state={state} />));
    expect(host.querySelector('h3, button, [role="group"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it("starts browser login once, opens the native browser, and renders the device result",async()=>{
  const host=document.createElement("div");const root=createRoot(host);
  const state:AgentRuntimeState={state:"degraded",epoch:1,auth:"signedOut",loginMethods:["browser","device","apiKey"],loginProviderName:"Fixture"};
  let resolve!:(value:unknown)=>void;
  bridge.invoke.mockImplementation(()=>new Promise(done=>{resolve=done;}));
  bridge.openUrl.mockResolvedValue(undefined);
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="owned" state={state}/>));
    const button=Array.from(host.querySelectorAll("button")).find(button=>button.textContent === "Sign in")!;
    await act(async()=>{button.click();button.click();});
    const firstId = startIdAt(0);
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("agent_runtime_login",{tabId:"owned",request:{method:"browser",startId:firstId}});
    await act(async()=>resolve({login:{status:"pending",url:"https://example.test/login"}}));
    expect(bridge.openUrl).toHaveBeenCalledExactlyOnceWith("https://example.test/login");
    await act(async()=>root.render(<RuntimeLoginActions tabId="owned" state={{...state,startId:firstId,loginCodeInput:true,login:{status:"pending",loginId:"fixture",url:"https://example.test/device",userCode:"ABCD-1234"}}}/>));
    expect(host.querySelector('output[aria-label="Device code"]')?.textContent).toBe("ABCD-1234");
    expect(host.querySelector('a[aria-label="Open sign-in page"]')?.getAttribute("href")).toBe("https://example.test/device");
    expect(host.querySelector('button[aria-label="Copy device code"]')).not.toBeNull();
    expect(host.querySelector('input[aria-label="Sign-in code"]')).toBeNull();
    const restart=Array.from(host.querySelectorAll("button")).find(button=>button.textContent === "Start again")!;
    await act(async()=>restart.click());
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
    expect(bridge.invoke).toHaveBeenNthCalledWith(2,"agent_runtime_login",{tabId:"owned",request:{action:"replace",ownerConfirmed:true,method:"browser",loginId:"fixture",startId:startIdAt(1),replacesStartId:firstId}});
    await act(async()=>resolve({}));
  } finally {await act(async()=>root.unmount());}
});

it("requests one phone notification for a remote tab without opening a local browser",async()=>{
  bridge.invoke.mockReset(); bridge.openUrl.mockReset();
  bridge.invoke.mockResolvedValue({notificationId:"opaque-notice"});
  const host=document.createElement("div");const root=createRoot(host);
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="mesh:opaque-peer/owned" state={{state:"loginPending",epoch:1,login:{status:"pending",loginId:"opaque-id",url:"https://example.invalid/opaque-path",userCode:"opaque-token"}}}/>));
    const choices = await openOtherWays(host);
    const button=Array.from(choices.querySelectorAll("button")).find(button=>button.textContent === "Send to my phone")!;
    await act(async()=>{button.click();button.click();});
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("agent_runtime_login",{tabId:"mesh:opaque-peer/owned",request:{action:"notify",loginId:"opaque-id"}});
    const updatedChoices = await openOtherWays(host);
    expect(Array.from(updatedChoices.querySelectorAll("button")).find(button=>button.textContent === "Notification requested")?.disabled).toBe(true);
    expect(bridge.openUrl).not.toHaveBeenCalled();
  } finally {await act(async()=>root.unmount());}
});

it("submits a provider sign-in code through the masked card and clears it immediately", async () => {
  bridge.invoke.mockReset();
  bridge.invoke.mockResolvedValue({ login: { status: "pending", loginId: "own" } });
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="own" providerId="fixture" state={{
      state: "loginPending", epoch: 0, loginCodeInput: true,
      login: { status: "pending", loginId: "own", url: "https://example.test/login" },
    }} />));
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')!;
    expect(input.type).toBe("password");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "opaque-code");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    expect(input.value).toBe("");
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("agent_runtime_login", {
      tabId: "own", request: { action: "code", code: "opaque-code", providerId: "fixture", loginId: "own" },
    });
  } finally { await act(async () => root.unmount()); }
});

it("renders declared authentication methods and submits only an available method ID", async () => {
  bridge.invoke.mockReset();bridge.openUrl.mockReset();
  bridge.invoke.mockResolvedValue({});
  const host=document.createElement("div");const root=createRoot(host);
  const state:AgentRuntimeState={state:"loaded",epoch:4,authentication:{state:"unknown",methods:[
    {id:"opaque-agent",name:"Agent sign-in",available:true},
    {id:"opaque-terminal",name:"Terminal sign-in",available:false,unavailableReason:"Unsupported extra challenge"},
  ]}};
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="owned" state={state}/>));
    const group=host.querySelector('[role="group"][aria-label="Sign in to the agent"]');
    expect(group).not.toBeNull();
    // No raw state word in the card.
    expect(host.querySelector('output[aria-label="Authentication state"]')).toBeNull();
    const choices = await openOtherWays(host);
    const buttons=Array.from(choices.querySelectorAll("button"));
    const terminal=buttons.find(button=>button.textContent === "Terminal sign-in")!;
    expect(terminal.disabled).toBe(true);
    expect(terminal.getAttribute("aria-description")).toBe("Unsupported extra challenge");
    await act(async()=>terminal.click());
    expect(bridge.invoke).not.toHaveBeenCalled();
    const agent=buttons.find(button=>button.textContent === "Agent sign-in")!;
    await act(async()=>agent.click());
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("agent_runtime_login",{tabId:"owned",request:{methodId:"opaque-agent",startId:startIdAt(0)}});
    expect(bridge.openUrl).not.toHaveBeenCalled();
  } finally {await act(async()=>root.unmount());}
});

it("asks for a key before a key-taking declared method and sends both together", async () => {
  bridge.invoke.mockReset();bridge.invoke.mockResolvedValue({});
  const host=document.createElement("div");const root=createRoot(host);
  const state:AgentRuntimeState={state:"loginPending",epoch:2,loginBinding:{nonce:"own-nonce",epoch:2},authentication:{state:"needs_auth",methods:[
    {id:"opaque-key",name:"Key sign-in",available:true,input:"apiKey"},
  ]}};
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="owned" state={state}/>));
    const choices = await openOtherWays(host);
    const method=Array.from(choices.querySelectorAll("button")).find(button=>button.textContent === "Key sign-in")!;
    await act(async()=>method.click());
    expect(bridge.invoke).not.toHaveBeenCalled();
    const input=host.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
    expect(input.type).toBe("password");
    await act(async()=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,"opaque-secret");
      input.dispatchEvent(new Event("input",{bubbles:true}));
    });
    await act(async()=>host.querySelector('form[aria-label="API key sign-in"]')!.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true})));
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("agent_runtime_login",{tabId:"owned",request:{methodId:"opaque-key",apiKey:"opaque-secret",binding:{nonce:"own-nonce",epoch:2},startId:startIdAt(0)}});
    expect(host.querySelector('input[aria-label="API key"]')).toBeNull();
  } finally {await act(async()=>root.unmount());}
});

it("keeps a non-actionable runtime diagnostic out of chat", async () => {
  const host=document.createElement("div");document.body.append(host);const root=createRoot(host);
  const state:AgentRuntimeState={state:"loaded",epoch:4,notice:"Agent notice"};
  try {
    await act(async()=>root.render(<AgentRuntimeBanner tabId="owned" state={state} onRetry={() => {}} />));
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(host.textContent).toBe("");
  } finally {await act(async()=>root.unmount());host.remove();}
});

it("drops old sign-in results and secret input when the runtime binding changes", async () => {
  bridge.invoke.mockReset();bridge.openUrl.mockReset();
  let finish!:(value:unknown)=>void;
  bridge.invoke.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;})).mockResolvedValue({});
  const host=document.createElement("div");const root=createRoot(host);
  const state:AgentRuntimeState={state:"loginPending",epoch:1,loginBinding:{nonce:"old-nonce",epoch:1},authentication:{state:"needs_auth",methods:[
    {id:"opaque-oauth",name:"Browser method",available:true,input:"none"},
    {id:"opaque-key",name:"Key method",available:true,input:"apiKey"},
  ]}};
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="owned" state={state}/>));
    const choices = await openOtherWays(host);
    await act(async()=>Array.from(choices.querySelectorAll("button")).find(button=>button.textContent==="Browser method")!.click());
    const fresh={...state,epoch:2,loginBinding:{nonce:"new-nonce",epoch:2}};
    await act(async()=>root.render(<RuntimeLoginActions tabId="owned" state={fresh}/>));
    await act(async()=>finish({login:{status:"pending",url:"https://example.test/old-account"}}));
    expect(bridge.openUrl).not.toHaveBeenCalled();
    const freshChoices = await openOtherWays(host);
    const key=Array.from(freshChoices.querySelectorAll("button")).find(button=>button.textContent==="Key method")!;
    expect(key.disabled).toBe(false);
    await act(async()=>key.click());
    const input=host.querySelector<HTMLInputElement>('input[aria-label="API key"]')!;
    await act(async()=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,"ephemeral-key");
      input.dispatchEvent(new Event("input",{bubbles:true}));
    });
    await act(async()=>root.render(<RuntimeLoginActions tabId="different" state={fresh}/>));
    expect(host.querySelector('input[aria-label="API key"]')).toBeNull();
    expect(host.textContent).not.toContain("ephemeral-key");
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    expect(bridge.invoke).toHaveBeenCalledWith("agent_runtime_login",{tabId:"owned",request:{methodId:"opaque-oauth",startId:startIdAt(0),binding:{nonce:"old-nonce",epoch:1}}});
  } finally {await act(async()=>root.unmount());}
});

it("submits a challenge code once and allows cancellation while its callback is pending", async () => {
  bridge.invoke.mockReset();bridge.openUrl.mockReset();
  let fail!:(reason:unknown)=>void;
  bridge.invoke.mockImplementationOnce(()=>new Promise((_resolve,reject)=>{fail=reject;})).mockResolvedValue({});
  const host=document.createElement("div");const root=createRoot(host);
  const state:AgentRuntimeState={state:"loginPending",epoch:3,loginBinding:{nonce:"own-nonce",epoch:3},
    login:{status:"pending",loginId:"host-login",url:"https://example.test/login",codeInput:true,instructions:"Challenge instructions"}};
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="owned" state={state}/>));
    const choices = await openOtherWays(host);
    expect(choices.textContent).toContain("Challenge instructions");
    const instructions = Array.from(choices.querySelectorAll("summary")).find(summary => summary.textContent === "Sign-in instructions")!;
    await act(async () => instructions.click());
    expect(instructions.parentElement?.hasAttribute("open")).toBe(true);
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
    const input=host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')!;
    expect(input.type).toBe("password");
    await act(async()=>{
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value")!.set!.call(input,"one-time-secret");
      input.dispatchEvent(new Event("input",{bubbles:true}));
    });
    const form=host.querySelector('form[aria-label="Sign-in code"]')!;
    await act(async()=>{form.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));form.dispatchEvent(new Event("submit",{bubbles:true,cancelable:true}));});
    expect(input.value).toBe("");
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    await act(async()=>Array.from(host.querySelectorAll("button")).find(button=>button.textContent==="Cancel")!.click());
    expect(bridge.invoke).toHaveBeenNthCalledWith(1,"agent_runtime_login",{tabId:"owned",request:{action:"code",code:"one-time-secret",loginId:"host-login",binding:{nonce:"own-nonce",epoch:3}}});
    expect(bridge.invoke).toHaveBeenNthCalledWith(2,"agent_runtime_login",{tabId:"owned",request:{action:"cancel",loginId:"host-login",binding:{nonce:"own-nonce",epoch:3}}});
    await act(async()=>root.render(<RuntimeLoginActions tabId="owned" state={{...state,login:{status:"canceled",loginId:"host-login"}}}/>));
    await act(async()=>fail("stale one-time-secret failure"));
    expect(host.textContent).not.toContain("stale");
    expect(host.textContent).not.toContain("one-time-secret");
    expect(bridge.openUrl).not.toHaveBeenCalled();
  } finally {await act(async()=>root.unmount());}
});

it("keeps a remote key method disabled with an accessible explanation", async () => {
  bridge.invoke.mockReset();bridge.invoke.mockResolvedValue({});
  const host=document.createElement("div");const root=createRoot(host);
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={{state:"loginPending",epoch:1,authentication:{state:"needs_auth",methods:[
      {id:"opaque-key",name:"Key method",available:true,input:"apiKey"},
    ]}}}/>));
    const choices = await openOtherWays(host);
    const button=Array.from(choices.querySelectorAll("button")).find(button=>button.textContent==="Key method")!;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-description")).toBeTruthy();
    await act(async()=>button.click());
    expect(bridge.invoke).not.toHaveBeenCalled();
  } finally {await act(async()=>root.unmount());}
});

it("keeps a live notice across same-epoch snapshots and clears it for a new runtime", () => {
  const state:AgentRuntimeState={state:"loaded",epoch:4,notice:"Transient"};
  expect(runtimeStateFromSnapshot(state,{state:"loaded",epoch:4})?.notice).toBe("Transient");
  expect(runtimeStateFromSnapshot(state,{state:"loaded",epoch:5})?.notice).toBeUndefined();
});

it("restarts the remembered browser choice once after an explicit different-account retry",async()=>{
  daemon.read.mockResolvedValue({login:null});
  bridge.invoke.mockReset().mockResolvedValue({});bridge.openUrl.mockReset();
  const host=document.createElement("div");const root=createRoot(host);
  const state:AgentRuntimeState={state:"loginPending",epoch:3,auth:"signedOut",loginMethods:["browser"],loginChoices:[{id:"work-browser",label:"Browser"}],preferredLoginMethod:{method:"browser",choice:"work-browser",apiKey:false}};
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="private-retry" state={state}/>));
    await act(async()=>root.render(<RuntimeLoginActions tabId="private-retry" state={{...state}}/>));
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("agent_runtime_login",{tabId:"private-retry",request:{method:"browser",account:"work-browser",startId:startIdAt(0)}});
  }finally{await act(async()=>root.unmount());}
});
it("remembers only the API-key method and asks for a fresh masked key on retry",async()=>{
  bridge.invoke.mockReset();
  const host=document.createElement("div");const root=createRoot(host);
  const state:AgentRuntimeState={state:"loginPending",epoch:3,auth:"signedOut",loginMethods:["apiKey"],preferredLoginMethod:{method:"apiKey",apiKey:true}};
  try {
    await act(async()=>root.render(<RuntimeLoginActions tabId="private-retry-key" state={state}/>));
    const input=host.querySelector<HTMLInputElement>('input[aria-label="API key"]');
    expect(input?.type).toBe("password");expect(input?.value).toBe("");
    expect(bridge.invoke).not.toHaveBeenCalled();
  }finally{await act(async()=>root.unmount());}
});

it("renders remote sign-in card, opens link in owner browser, and submits masked code once with exact flow binding", async () => {
  bridge.invoke.mockReset();
  bridge.openUrl.mockReset();
  bridge.openUrl.mockResolvedValue(undefined);
  let resolveSubmit!: (value: unknown) => void;
  bridge.invoke.mockImplementationOnce(() => new Promise(resolve => { resolveSubmit = resolve; }));
  const remoteTabId = "mesh:4974b28eec1a4248bc44693b2d8c4afb/004c7c5c";
  const host = document.createElement("div");
  const root = createRoot(host);
  const state: AgentRuntimeState = {
    state: "loginPending",
    epoch: 4,
    auth: "signedOut",
    loginProviderName: "Claude Code",
    loginCodeInput: true,
    loginChoices: [
      { id: "subscription", label: "Subscription" },
      { id: "console", label: "Console" },
      { id: "sso", label: "SSO" },
    ],
    loginBinding: {
      installationId: "4974b28eec1a4248bc44693b2d8c4afb",
      tabId: "004c7c5c",
      providerId: "claude",
      sessionId: "sess-remote",
      nonce: "remote-nonce",
      epoch: 4,
    },
    login: {
      status: "pending",
      loginId: "remote-flow-9",
      method: "browser",
      url: "https://claude.ai/oauth/authorize?state=remote-flow-9",
    },
  };
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId={remoteTabId} providerId="claude" state={state} />));
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Finish signing in on the page you opened.");
    const link = host.querySelector<HTMLAnchorElement>('a[aria-label="Open sign-in page"]')!;
    await act(async () => { link.click(); });
    expect(bridge.openUrl).toHaveBeenCalledExactlyOnceWith("https://claude.ai/oauth/authorize?state=remote-flow-9");

    const input = host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')!;
    expect(input.type).toBe("password");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "remote-pkce-secret");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const form = host.querySelector('form[aria-label="Sign-in code"]')!;
    await act(async () => {
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(input.value).toBe("");
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Checking your code. This may take a moment.");
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("agent_runtime_login", {
      tabId: remoteTabId,
      request: {
        action: "code",
        code: "remote-pkce-secret",
        providerId: "claude",
        loginId: "remote-flow-9",
        binding: {
          installationId: "4974b28eec1a4248bc44693b2d8c4afb",
          tabId: "004c7c5c",
          providerId: "claude",
          sessionId: "sess-remote",
          nonce: "remote-nonce",
          epoch: 4,
        },
      },
    });
    await act(async () => resolveSubmit({ outcome: "accepted", login: state.login }));
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Checking your code. This may take a moment.");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')?.disabled).toBe(true);
    expect(host.textContent).not.toContain("remote-pkce-secret");
  } finally {
    await act(async () => root.unmount());
  }
});

it("shows uncertain status on remote code submission uncertainty and prevents replay", async () => {
  bridge.invoke.mockReset();
  bridge.invoke.mockResolvedValue({ outcome: "uncertain", reason: "Flush unconfirmed" });
  const remoteTabId = "mesh:4974b28eec1a4248bc44693b2d8c4afb/004c7c5c";
  const host = document.createElement("div");
  const root = createRoot(host);
  const state: AgentRuntimeState = {
    state: "loginPending",
    epoch: 5,
    auth: "signedOut",
    loginCodeInput: true,
    loginBinding: {
      installationId: "4974b28eec1a4248bc44693b2d8c4afb",
      tabId: "004c7c5c",
      providerId: "claude",
      nonce: "remote-nonce",
      epoch: 5,
    },
    login: {
      status: "pending",
      loginId: "remote-flow-10",
      method: "browser",
      url: "https://claude.ai/oauth/authorize?state=remote-flow-10",
    },
  };
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId={remoteTabId} providerId="claude" state={state} />));
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "secret-uncertain-code");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector('form[aria-label="Sign-in code"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
    const status = host.querySelector('[role="status"]');
    expect(status?.textContent).toBe("Still waiting for confirmation. Wait or start again.");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')?.disabled).toBe(true);
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    expect(host.textContent).not.toContain("secret-uncertain-code");
  } finally {
    await act(async () => root.unmount());
  }
});

it("preserves uncertain and refused code reasons when a remote card merges updated loginBinding and epoch", async () => {
  const remoteTabId = "mesh:opaque-peer/tab-remote-code";
  function StatefulRemoteCard({ initial }: { initial: AgentRuntimeState }) {
    const [state, setState] = useState(initial);
    return (
      <RuntimeLoginActions
        tabId={remoteTabId}
        providerId="opaque-provider"
        state={state}
        onLoginReply={(reply) => setState((prev) => mergeRemoteRuntimeLoginReply(prev, reply))}
      />
    );
  }
  const baseState: AgentRuntimeState = {
    state: "loginPending",
    epoch: 1,
    auth: "signedOut",
    loginCodeInput: true,
    loginProviderName: "Opaque Provider",
    loginBinding: {
      installationId: "opaque-peer",
      tabId: "tab-remote-code",
      providerId: "opaque-provider",
      nonce: "nonce-1",
      epoch: 1,
    },
    login: {
      status: "pending",
      loginId: "opaque-flow-20",
      method: "browser",
      url: "https://example.invalid/opaque-login",
    },
  };

  // 1. Uncertain outcome with changed nonce/epoch keeps uncertain status + reason and locks replay.
  bridge.invoke.mockReset();
  bridge.invoke.mockResolvedValue({
    outcome: "uncertain",
    reason: "Flush unconfirmed",
    login: baseState.login,
    loginBinding: { ...baseState.loginBinding, nonce: "nonce-2", epoch: 2 },
  });
  let host = document.createElement("div");
  let root = createRoot(host);
  try {
    await act(async () => root.render(<StatefulRemoteCard initial={baseState} />));
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "opaque-secret-1");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      host.querySelector('form[aria-label="Sign-in code"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    const status = host.querySelector('[role="status"]');
    expect(status?.textContent).toBe("Still waiting for confirmation. Wait or start again.");
    expect(status?.textContent).toContain("Still waiting for confirmation");
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')?.disabled).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }

  // 2. Refused outcome with changed nonce/epoch keeps refused reason visible.
  bridge.invoke.mockReset();
  bridge.invoke.mockResolvedValue({
    outcome: "refused",
    reason: "Invalid verification code",
    login: baseState.login,
    loginBinding: { ...baseState.loginBinding, nonce: "nonce-3", epoch: 3 },
  });
  host = document.createElement("div");
  root = createRoot(host);
  try {
    await act(async () => root.render(<StatefulRemoteCard initial={baseState} />));
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "opaque-secret-2");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () =>
      host.querySelector('form[aria-label="Sign-in code"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    const status = host.querySelector('[role="status"]');
    expect(status?.textContent).toBe("That action didn't finish. Try again or start again.");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("That action didn't finish");
    const choices = await openOtherWays(host);
    expect(choices.textContent).toContain("Invalid verification code");
    expect(host.querySelector('form[aria-label="Sign-in code"]')).not.toBeNull();
  } finally {
    await act(async () => root.unmount());
  }
});

it("reserves the returned-code controls before the owner read and enables them without stealing focus", async () => {
  let resolve!: (value: unknown) => void;
  daemon.read.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const host = document.createElement("div"), root = createRoot(host);
  document.body.append(host);
  const focus = document.createElement("button");
  document.body.append(focus);
  focus.focus();
  try {
    const state = signinState("late-owner", 1);
    await act(async () => root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={{ ...state, login: null }} />));
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')!;
    expect(input.disabled).toBe(true);
    expect(host.querySelector('button[aria-label="Submit code"]')).not.toBeNull();
    expect(host.querySelector('a[aria-label="Open sign-in page"]')).toBeNull();
    expect(document.activeElement).toBe(focus);
    await act(async () => resolve(signinReply(state)));
    expect(host.querySelector('input[aria-label="Sign-in code"]')).toBe(input);
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(focus);
  } finally { await act(async () => root.unmount()); host.remove(); focus.remove(); }
});

it("keeps restart and cancel reachable through checking and failure without duplicate restart actions", async () => {
  const pending = signinState("fixed-actions", 1);
  daemon.read.mockResolvedValue(signinReply(pending));
  const cancel = vi.fn();
  const host = document.createElement("div"), root = createRoot(host);
  const render = (state: AgentRuntimeState) => <RuntimeLoginActions tabId="mesh:peer/owned" state={state} onCancel={cancel} />;
  try {
    await act(async () => root.render(render(pending)));
    await act(async () => root.render(render({ ...pending, loginIdentity: { ...pending.loginIdentity!, revision: 2 },
      codeSubmission: { loginId: "fixed-actions", status: "accepted" } })));
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Sign-in code"]')?.disabled).toBe(true);
    expect(Array.from(host.querySelectorAll("button")).filter(button => button.textContent === "Start again")).toHaveLength(1);
    const cancelButton = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Cancel")!;
    expect(cancelButton.disabled).toBe(false);
    await act(async () => cancelButton.click());
    expect(cancel).toHaveBeenCalledTimes(1);
    await act(async () => root.render(render({ ...pending, loginIdentity: { ...pending.loginIdentity!, revision: 3 },
      login: { status: "failed", loginId: "fixed-actions", error: "opaque failure" } })));
    expect(host.querySelector('input[aria-label="Sign-in code"]')).toBeNull();
    expect(Array.from(host.querySelectorAll("button")).filter(button => button.textContent === "Start again")).toHaveLength(1);
    expect(Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Cancel")).toBe(cancelButton);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("We couldn't sign you in. Start again.");
    expect(host.textContent).not.toContain("opaque failure");
    for (const [index, phase] of (["loaded", "unloaded"] as const).entries()) {
      const idle: AgentRuntimeState = { ...pending, state: phase, login: null, codeSubmission: null,
        loginCodeInput: false, loginTerminal: true, loginMethods: ["browser"],
        loginIdentity: { ...pending.loginIdentity!, revision: 4 + index, loginId: null } };
      daemon.read.mockResolvedValue(signinReply(idle));
      bridge.invoke.mockReset().mockResolvedValue(signinReply(idle));
      await act(async () => root.render(<RuntimeLoginActions key={phase} tabId="mesh:peer/owned" state={idle} />));
      expect(Array.from(host.querySelectorAll("button")).filter(button => button.textContent === "Start again")).toHaveLength(0);
      const signIn = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Sign in")!;
      expect(signIn.disabled).toBe(false);
      await act(async () => signIn.click());
      expect(bridge.invoke).toHaveBeenCalledTimes(1);
      expect(bridge.invoke.mock.calls[0][1].request).toEqual(expect.objectContaining({ method: "browser" }));
      expect(bridge.invoke.mock.calls[0][1].request.action).toBeUndefined();
    }
  } finally { await act(async () => root.unmount()); }
});

it("keeps the existing replacement confirmation and keyboard path behind Other ways", async () => {
  const state = { ...signinState("replace-choice", 1), loginChoices: [{ id: "another-method", label: "Another method" }] };
  daemon.read.mockResolvedValue(signinReply(state));
  bridge.invoke.mockReset().mockResolvedValue({});
  const host = document.createElement("div"), root = createRoot(host);
  document.body.append(host);
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="mesh:peer/owned" state={state} />));
    const select = async () => {
      const choices = await openOtherWays(host);
      await act(async () => Array.from(choices.querySelectorAll("button")).find(button => button.textContent === "Another method")!.click());
      return host.querySelector('[role="group"][aria-label="Replace the open sign-in?"]')!;
    };
    const question = await select();
    expect(bridge.invoke).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(question.querySelector("button"));
    const keep = Array.from(question.querySelectorAll("button")).find(button => button.textContent === "Keep current sign-in")!;
    await act(async () => keep.click());
    expect(document.activeElement?.textContent).toBe("Other ways");
    const confirmation = await select();
    await act(async () => confirmation.querySelector<HTMLButtonElement>("button")!.click());
    expect(bridge.invoke).toHaveBeenCalledExactlyOnceWith("agent_runtime_login", { tabId: "mesh:peer/owned",
      request: { action: "replace", methodId: "another-method", startId: startIdAt(0), ownerConfirmed: true, loginId: "replace-choice", binding: state.loginBinding } });
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("skips redundant sign-in when CLI is authenticated and surfaces plain recovery controls without raw state", async () => {
  bridge.invoke.mockReset();
  bridge.invoke.mockResolvedValueOnce({ ok: true });
  bridge.invoke.mockRejectedValueOnce(new Error("Cannot recheck access while a turn is active; wait for it to finish and try again."));
  const openedPanels: string[] = [];
  const onOpenPanel = (event: Event) => {
    openedPanels.push((event as CustomEvent<{ panel?: string }>).detail?.panel ?? "");
  };
  window.addEventListener("codeterm:open-panel", onOpenPanel);
  const host = document.createElement("div");
  const root = createRoot(host);
  const state: AgentRuntimeState = {
    state: "loaded",
    epoch: 2,
    auth: "signedIn",
    loginProviderName: "Claude Code",
    loginBinding: {
      installationId: "inst-local-1",
      tabId: "owned",
      providerId: "claude",
      account: "default",
      nonce: "n-sub-1",
      epoch: 2,
    },
    loginChoices: [
      { id: "subscription", label: "Subscription" },
      { id: "console", label: "Console" },
    ],
    authAuthority: {
      targetInstallationId: "inst-local-1",
      targetAccount: "default",
      accountLabel: "owner@example.test",
      billingMode: "subscription",
      cliAuth: "authenticated",
      sdkAuth: "missing",
      entitlement: "blocked_unverified",
      skipLogin: true,
      allowedForInference: false,
      recoveryAction: "https://untrusted.invalid/should-not-render",
    },
  };
  try {
    // Non-General tab: offers Account settings + Check again (no misleading Switch provider or Agent settings).
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" providerId="claude" state={state} />));
    const nonGeneralButtons = Array.from(host.querySelectorAll("button")).map((b) => b.textContent?.trim());
    expect(nonGeneralButtons).toEqual(["Account settings", "Check again"]);

    // General Agent tab: offers Account settings, Agent settings (for confirmed handoff), and Check again.
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" providerId="claude" isGeneralAgent state={state} />));
    const status = host.querySelector('[role="status"][aria-label="Claude Code account"]');
    expect(status).not.toBeNull();
    expect(status!.textContent).not.toContain("untrusted.invalid");
    expect(status!.textContent).not.toContain("Switch provider");

    expect(status!.textContent).toContain("owner@example.test");
    for (const raw of ["inst-local-1", "blocked_unverified", "authenticated", "missing", "SDK", "CLI"]) {
      expect(status!.textContent).not.toContain(raw);
    }

    const buttons = Array.from(host.querySelectorAll("button"));
    expect(buttons.map((b) => b.textContent?.trim())).toEqual([
      "Account settings",
      "Agent settings",
      "Check again",
    ]);
    expect(bridge.invoke).not.toHaveBeenCalled();

    await act(async () => { buttons[0].click(); });
    await act(async () => { buttons[1].click(); });
    expect(openedPanels).toEqual(["settings:accounts:claude", "settings:agents"]);

    await act(async () => { buttons[2].click(); });
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    expect(bridge.invoke).toHaveBeenCalledWith("agent_runtime_login", {
      tabId: "owned",
      request: expect.objectContaining({
        action: "check",
        providerId: "claude",
        binding: state.loginBinding,
      }),
    });

    // Failed/busy recheck surfaces an error notice rather than claiming silent success.
    await act(async () => { buttons[2].click(); });
    expect(bridge.invoke).toHaveBeenCalledTimes(2);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("turn is active");
  } finally {
    window.removeEventListener("codeterm:open-panel", onOpenPanel);
    await act(async () => root.unmount());
  }
});

it("renders nothing when signed-in authority is verified and allowed for inference", async () => {
  bridge.invoke.mockReset();
  const host = document.createElement("div");
  const root = createRoot(host);
  const state: AgentRuntimeState = {
    state: "loaded",
    epoch: 3,
    auth: "signedIn",
    loginProviderName: "Claude Code",
    authAuthority: {
      targetInstallationId: "inst-local-1",
      targetAccount: "default",
      billingMode: "api",
      confirmedBillingMethod: "api",
      billingConfirmationRequired: false,
      cliAuth: "authenticated",
      sdkAuth: "authorized",
      entitlement: "api_key_authorized",
      skipLogin: true,
      allowedForInference: true,
    },
  };
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" providerId="claude" state={state} />));
    expect(host.innerHTML).toBe("");
    expect(bridge.invoke).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it("offers explicit owner billing confirmation without reauthentication when authenticated target lacks confirmation", async () => {
  bridge.invoke.mockReset();
  bridge.invoke.mockResolvedValue({ ok: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  const state: AgentRuntimeState = {
    state: "loaded",
    epoch: 4,
    auth: "signedIn",
    loginProviderName: "Claude Code",
    loginBinding: {
      installationId: "inst-local-1",
      tabId: "owned",
      providerId: "claude",
      account: "default",
      nonce: "n-confirm-1",
      epoch: 4,
    },
    loginChoices: [
      { id: "subscription", label: "Subscription" },
      { id: "console", label: "Console" },
    ],
    authAuthority: {
      targetInstallationId: "inst-local-1",
      targetAccount: "default",
      billingMode: "api",
      billingConfirmationRequired: true,
      cliAuth: "authenticated",
      sdkAuth: "authorized",
      entitlement: "blocked_unverified",
      skipLogin: true,
      recoveryAction: "CLI is already signed in for this installation and profile; explicitly confirm the billing method without repeating sign-in.",
    },
  };
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" providerId="claude" state={state} />));
    const confirmBtn = Array.from(host.querySelectorAll("button")).find((b) =>
      b.textContent?.trim() === "Use API key",
    );
    expect(confirmBtn).toBeTruthy();
    await act(async () => { confirmBtn!.click(); });
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    expect(bridge.invoke).toHaveBeenCalledWith("agent_runtime_login", {
      tabId: "owned",
      request: expect.objectContaining({
        action: "confirm_billing",
        account: "console",
        ownerConfirmed: true,
        providerId: "claude",
        binding: state.loginBinding,
      }),
    });
  } finally {
    await act(async () => root.unmount());
  }
});

it("continues with another account only after one click on the account it names", async () => {
  bridge.invoke.mockReset();
  bridge.invoke.mockResolvedValue({ access: "ready" });
  const host = document.createElement("div");
  const root = createRoot(host);
  const state: AgentRuntimeState = {
    state: "loaded", epoch: 5, auth: "signedIn", loginProviderName: "Claude Code",
    loginBinding: { tabId: "owned", providerId: "claude", account: "default", sessionId: "s", nonce: "n", epoch: 5 },
    authAuthority: { billingMode: "subscription", accountLabel: "b@example.test", cliAuth: "authenticated", sdkAuth: "authorized",
      entitlement: "not_required", skipLogin: true, allowedForInference: true },
    accountInUse: { change: { from: "a@example.test", to: "b@example.test", id: "opaque-id" } },
  };
  try {
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" providerId="claude" state={state} />));
    expect(host.textContent).toContain("a@example.test");
    expect(bridge.invoke).not.toHaveBeenCalled();
    const go = Array.from(host.querySelectorAll("button")).find(b => b.textContent === "Continue with b@example.test");
    await act(async () => { go!.click(); });
    expect(bridge.invoke).toHaveBeenCalledTimes(1);
    expect(bridge.invoke).toHaveBeenCalledWith("agent_runtime_login", { tabId: "owned",
      request: expect.objectContaining({ action: "accept_account", account: "opaque-id", ownerConfirmed: true, binding: state.loginBinding }) });
    await act(async () => root.render(<RuntimeLoginActions tabId="owned" providerId="claude" state={{ ...state, accountInUse: { change: null } }} />));
    expect(host.innerHTML).toBe("");
  } finally {
    await act(async () => root.unmount());
  }
});

it("portals every authenticated authority branch through RecoveryDock with working actions and non-duplicate composer copy", async () => {
  bridge.invoke.mockReset();
  bridge.invoke.mockResolvedValue({ ok: true });
  const openedPanels: string[] = [];
  const onOpenPanel = (event: Event) => {
    const panel = (event as CustomEvent<{ panel?: string }>).detail?.panel;
    if (panel) openedPanels.push(panel);
  };
  window.addEventListener("codeterm:open-panel", onOpenPanel);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const friendshipId = "b".repeat(64);
  const baseBinding = { tabId: "owned", providerId: "fixture", account: "default", nonce: "n-dock", epoch: 1 };

  const renderDock = async (props: { state: AgentRuntimeState; neighborFriendshipId?: string; providerDisplayName?: string }) => {
    await act(async () => root.render(
      <RecoveryScope>
        <RuntimeLoginActions
          variant="dock"
          tabId="owned"
          providerId="fixture"
          state={props.state}
          neighborFriendshipId={props.neighborFriendshipId}
          providerDisplayName={props.providerDisplayName}
        />
        <RecoveryDock />
      </RecoveryScope>,
    ));
  };

  try {
    // 1. Concierge personal subscription block
    const conciergeState: AgentRuntimeState = {
      state: "loaded",
      epoch: 1,
      auth: "signedIn",
      loginProviderName: "Fixture Harness",
      loginBinding: baseBinding,
      authAuthority: {
        billingMode: "subscription",
        cliAuth: "authenticated",
        sdkAuth: "missing",
        entitlement: "blocked_unverified",
        skipLogin: true,
        allowedForInference: false,
      },
    };
    await renderDock({ state: conciergeState, neighborFriendshipId: friendshipId, providerDisplayName: "Declared Harness" });
    const dock = host.querySelector(".ct-recovery[data-active]");
    expect(dock).not.toBeNull();
    const conciergeCard = dock?.querySelector('[data-testid="chat-auth-blocked"]');
    expect(conciergeCard).not.toBeNull();
    expect(conciergeCard?.textContent).toContain("This concierge can't answer with your personal Declared Harness subscription");
    expect(conciergeCard?.textContent).toContain("Choose an API key or another agent for it.");
    const changeAgentBtn = Array.from(conciergeCard!.querySelectorAll("button")).find(b => b.textContent?.trim() === "Change agent");
    const settingsBtn = Array.from(conciergeCard!.querySelectorAll("button")).find(b => b.textContent?.trim() === "Account settings");
    await act(async () => { changeAgentBtn!.click(); });
    expect(takeNeighborFocus()).toEqual({ id: friendshipId, section: "concierge" });
    await act(async () => { settingsBtn!.click(); });
    expect(openedPanels).toEqual(["neighbors", "settings:accounts:fixture"]);

    // 2. Account switched
    const switchedState: AgentRuntimeState = {
      state: "loaded",
      epoch: 2,
      auth: "signedIn",
      loginProviderName: "Fixture Harness",
      loginBinding: { ...baseBinding, epoch: 2 },
      authAuthority: {
        billingMode: "subscription",
        cliAuth: "authenticated",
        sdkAuth: "authorized",
        entitlement: "not_required",
        skipLogin: true,
        allowedForInference: true,
      },
      accountInUse: { change: { from: "a@example.test", to: "b@example.test", id: "acct-b" } },
    };
    await renderDock({ state: switchedState });
    const switchedCard = host.querySelector('.ct-recovery[data-active] [data-testid="chat-auth-blocked"]');
    expect(switchedCard?.textContent).toContain("This tab used a@example.test");
    const continueBtn = Array.from(switchedCard!.querySelectorAll("button")).find(b => b.textContent?.trim() === "Continue with b@example.test");
    await act(async () => { continueBtn!.click(); });
    expect(bridge.invoke).toHaveBeenLastCalledWith("agent_runtime_login", {
      tabId: "owned",
      request: expect.objectContaining({ action: "accept_account", account: "acct-b", ownerConfirmed: true }),
    });

    // 3. Billing confirmation required (both choices directly actionable)
    const confirmState: AgentRuntimeState = {
      state: "loaded",
      epoch: 3,
      auth: "signedIn",
      loginProviderName: "Fixture Harness",
      loginBinding: { ...baseBinding, epoch: 3 },
      authAuthority: {
        billingMode: "api",
        billingConfirmationRequired: true,
        cliAuth: "authenticated",
        sdkAuth: "authorized",
        entitlement: "blocked_unverified",
        skipLogin: true,
      },
    };
    await renderDock({ state: confirmState });
    const confirmCard = host.querySelector('.ct-recovery[data-active] [data-testid="chat-auth-blocked"]');
    const confirmBtns = Array.from(confirmCard!.querySelectorAll("button"));
    expect(confirmBtns.map(b => b.textContent?.trim())).toEqual(["Use API key", "Use subscription"]);
    await act(async () => { confirmBtns[0].click(); });
    expect(bridge.invoke).toHaveBeenLastCalledWith("agent_runtime_login", {
      tabId: "owned",
      request: expect.objectContaining({ action: "confirm_billing", account: "console", ownerConfirmed: true }),
    });
    await act(async () => { confirmBtns[1].click(); });
    expect(bridge.invoke).toHaveBeenLastCalledWith("agent_runtime_login", {
      tabId: "owned",
      request: expect.objectContaining({ action: "confirm_billing", account: "subscription", ownerConfirmed: true }),
    });

    // 4. Billing changed
    const changedBillingState: AgentRuntimeState = {
      state: "loaded",
      epoch: 4,
      auth: "signedIn",
      loginProviderName: "Fixture Harness",
      loginBinding: { ...baseBinding, epoch: 4 },
      authAuthority: {
        billingMode: "api",
        confirmedBillingMethod: "subscription",
        cliAuth: "authenticated",
        sdkAuth: "authorized",
        entitlement: "blocked_unverified",
        skipLogin: true,
        allowedForInference: false,
      },
    };
    await renderDock({ state: changedBillingState });
    const changedCard = host.querySelector('.ct-recovery[data-active] [data-testid="chat-auth-blocked"]');
    expect(changedCard?.textContent).toContain("You chose Subscription, but this computer now uses API key");
    const useApiBtn = Array.from(changedCard!.querySelectorAll("button")).find(b => b.textContent?.trim() === "Use API key");
    await act(async () => { useApiBtn!.click(); });
    expect(bridge.invoke).toHaveBeenLastCalledWith("agent_runtime_login", {
      tabId: "owned",
      request: expect.objectContaining({ action: "confirm_billing", account: "console", ownerConfirmed: true }),
    });

    // 5. Composer reason never repeats card title or detail across any branch.
    for (const sample of [
      runtimeAuthBlockedSummary(conciergeState, { isConcierge: true, providerName: "Declared Harness" }),
      runtimeAuthBlockedSummary(switchedState),
      runtimeAuthBlockedSummary(confirmState),
      runtimeAuthBlockedSummary(changedBillingState),
      runtimeAuthBlockedSummary(conciergeState),
    ]) {
      expect(sample).not.toBeNull();
      expect(sample!.composerReason).not.toBe(sample!.title);
      expect(sample!.composerReason).not.toBe(sample!.detail);
      expect(sample!.detail).not.toContain(sample!.composerReason);
    }
  } finally {
    window.removeEventListener("codeterm:open-panel", onOpenPanel);
    await act(async () => root.unmount());
    host.remove();
  }
});
