// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { hostChange, hostRow } from "./hostTranscript.testSupport";
import { SessionMcpDetails } from "./SessionMcpDetails";
import { mcpSignInHost } from "./mcpModel";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("offers only https pages and pages on this computer", () => {
  expect(["https://signin.example/a", "http://localhost:3000/a", "http://127.0.0.1/a", "http://[::1]:80/a"].map(mcpSignInHost))
    .toEqual(["signin.example", "localhost:3000", "127.0.0.1", "[::1]"]);
  for (const url of [undefined, "file:///etc", "http://signin.example/a", "http://localhost@signin.example.com/a"]) expect(mcpSignInHost(url)).toBeNull();
});

it("signs in through the link dock, refreshes on return and reloads the settings", async () => {
  const actions: string[] = [];
  const opened: unknown[] = [];
  let signedIn = false;
  let refusal: string | null = null;
  let chat: ((event: { payload: unknown }) => void) | undefined;
  __setListenForTest(async (_event, handler) => {
    chat = handler as typeof chat;
    return () => undefined;
  });
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "open_url") {
      opened.push(args?.url);
      return undefined as T;
    }
    const { action } = args?.request as { action: string };
    actions.push(action);
    if (refusal) throw new Error(refusal);
    return {
      supported: true, available: true, canReload: true,
      binding: { tabId: "tab", threadId: "root", bindingNonce: "nonce", epoch: 1, accountId: "default", generation: 1 },
      servers: [{
        name: "remote", status: signedIn ? "connected" : "needs-auth", canReconnect: false, canToggle: false, canSignIn: !signedIn,
        ...(action === "signIn" ? { signInUrl: "https://signin.example/authorize?state=1" } : {}),
      }],
    } as T;
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const press = (label: string) => act(async () => {
    const button = [...host.querySelectorAll("button")].find((entry) => (entry.getAttribute("aria-label") ?? entry.textContent) === label);
    expect(button, label).toBeDefined();
    button!.click();
    button!.click();
  });
  const status = () => host.querySelector('[data-testid="mcp-status-remote"]')?.textContent;
  try {
    await act(async () => root.render(<SessionMcpDetails tabId="tab" />));
    await press("Sign in to remote");
    expect(host.querySelector('[data-testid="elicitation-url-host"]')?.textContent).toBe("signin.example");
    await press("Open link");
    expect(opened).toEqual(["https://signin.example/authorize?state=1"]);
    expect(host.querySelector('[data-dock-mode="elicitation-url"]')).toBeNull();

    signedIn = true;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(host.querySelector('[data-testid="mcp-status-remote"]')?.textContent).toBe("Connected");
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await press("Reload MCP servers from settings");
    expect(actions).toEqual(["status", "signIn", "status", "reload"]);

    signedIn = false;
    await act(async () => {
      chat!({ payload: { tab_id: "tab", transcript_change: hostChange(2, { upserts: [hostRow("reply", 1, "Other")] }) } });
    });
    expect(actions.length).toBe(4);
    await act(async () => {
      chat!({
        payload: {
          tab_id: "tab",
          transcript_change: hostChange(3, { upserts: [hostRow("reply", 1, "Other"), hostRow("mcp-sign-in:login", 2, "Signed in")] }),
        },
      });
    });
    expect([actions.length, status()]).toEqual([5, "Needs auth"]);

    refusal = "HTTP 409: MCP control timed out.";
    await press("Refresh MCP servers");
    expect(status()).toBe("Needs auth");
    expect(host.textContent).toContain("Still loading");
    refusal = "HTTP 409: The agent is working. Reload the MCP servers when it has finished.";
    await press("Reload MCP servers from settings");
    expect(status()).toBe("Needs auth");
    expect(host.textContent).toContain("The agent is working.");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  } finally {
    __setListenForTest(null);
    await act(async () => root.unmount());
    __setInvokeForTest(null);
    host.remove();
  }
});
