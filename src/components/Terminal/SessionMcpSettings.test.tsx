// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { __setInvokeForTest, __setListenForTest } from "../../lib/bridge";
import { mcpEditForm, mcpFormChange, mcpRows, type McpEntry } from "./mcpConfigModel";
import { mcpConfigurable, mcpVisible } from "./mcpModel";
import { SessionMcpDetails } from "./SessionMcpDetails";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (patch: Partial<McpEntry> = {}): McpEntry => ({
  name: "dfhack", scope: "user", file: "/home/ann/.codex/config.toml", transport: "stdio",
  command: "python", args: ["server.py"], env: ["TOKEN"], headers: [], envFrom: [], enabled: true, revision: "v1", ...patch,
});

it("uses the closest settings entry and keeps untouched values unsent", () => {
  const rows = mcpRows([], [entry(), entry({ scope: "project", command: "node" }), entry({ name: "other" })]);
  expect(rows.map((row) => [row.name, row.entry?.scope, row.entry?.command])).toEqual([["dfhack", "project", "node"], ["other", "user", "python"]]);
  expect(mcpFormChange(mcpEditForm(entry({ envFrom: ["HOME_DIR"] })))).toEqual({
    kind: "put", scope: "user", name: "dfhack", create: false, command: "python", args: ["server.py"],
    env: [{ name: "TOKEN", value: null }, { name: "HOME_DIR", value: "" }],
  });
  const declared = { mcpConfig: true } as unknown as Parameters<typeof mcpVisible>[0];
  expect([mcpVisible(declared, {}), mcpConfigurable(declared, { remote_peer_id: "peer" }), mcpVisible(undefined, {})]).toEqual([true, false, false]);
});

type Request = { op?: string; action?: string; change?: Record<string, unknown>; revision?: string };

async function dialog(answer: (command: string, request: Request) => unknown) {
  const calls: Array<[string, Request]> = [];
  __setListenForTest(async () => () => undefined);
  __setInvokeForTest(async <T,>(command: string, args?: Record<string, unknown>): Promise<T> => {
    const request = (args?.request ?? {}) as Request;
    calls.push([command, request]);
    return answer(command, request) as T;
  });
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<SessionMcpDetails tabId="tab" configurable />));
  const byLabel = <E extends Element>(label: string) =>
    [...host.querySelectorAll<HTMLElement>("button,input,textarea,select")].find((item) => (item.getAttribute("aria-label") ?? item.textContent) === label) as unknown as E | undefined;
  return {
    host,
    calls,
    byLabel,
    ops: () => calls.map(([command, request]) => request.op ?? request.action ?? command).filter((op) => op !== "status"),
    press: (label: string) => act(async () => {
      const button = byLabel<HTMLButtonElement>(label);
      expect(button, label).toBeDefined();
      button!.click();
    }),
    type: (label: string, value: string) => act(async () => {
      const field = byLabel<HTMLInputElement>(label)!;
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
      field.dispatchEvent(new Event(field.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
    }),
    close: async () => {
      await act(async () => root.unmount());
      __setListenForTest(null);
      __setInvokeForTest(null);
      host.remove();
    },
  };
}

const list = (servers: McpEntry[], toggle = true) => ({
  ok: true, op: "list", toggle, envHint: "Leave a value empty to pass it through.", servers,
  files: [{ scope: "user", path: "/home/ann/.codex/config.toml", exists: true }],
});

it("shows why a server failed, retries it, and writes a change only after it is reviewed", async () => {
  let refuse: string | null = null;
  let enabled = true;
  let disabledInSession = false;
  const view = await dialog((command, request) => {
    if (command === "agent_runtime_mcp") {
      return {
        supported: true, available: true, canReload: true,
        binding: { tabId: "tab", threadId: "root", bindingNonce: "n", epoch: 1, accountId: "default", generation: 1 },
        servers: [{ name: "dfhack", status: disabledInSession ? "disabled" : "failed", transport: "stdio", error: "connection closed: initialize response", canReconnect: false, canToggle: false }],
      };
    }
    if (request.op === "list") return list([entry({ enabled })]);
    if (request.op === "check") return { ok: true, op: "check", answered: false, summary: "It stopped with exit code 1 before answering.", output: "ModuleNotFoundError: dfhack" };
    if (refuse) return { ok: false, error: refuse };
    if (request.op === "plan") return { ok: true, op: "plan", path: "/home/ann/.codex/config.toml", before: "command = \"python\"", after: `enabled = ${request.change?.enabled}`, revision: "r1" };
    enabled = request.change?.enabled === true;
    disabledInSession = true;
    return { ok: true, op: "apply", path: "/home/ann/.codex/config.toml" };
  });
  try {
    await view.press("Retry dfhack");
    expect(view.ops()).toEqual(["list", "reload"]);

    await view.press("Details of dfhack");
    const settings = view.host.querySelector('[aria-label="Settings of dfhack"]')!;
    expect(settings.textContent).toContain("python server.py");
    expect(settings.textContent).toContain("/home/ann/.codex/config.toml");
    expect(settings.textContent).toContain("TOKEN=••••");
    await view.press("Run dfhack once");
    expect(settings.textContent).toContain("exit code 1");
    expect(settings.querySelector("pre")?.textContent).toBe("ModuleNotFoundError: dfhack");

    await view.press("Disable dfhack");
    expect(view.host.querySelector('[data-testid="mcp-review-after"]')?.textContent).toBe("enabled = false");
    expect(view.ops()).not.toContain("apply");

    refuse = "The file changed since you saw this. Review the change again.";
    await view.press("Save");
    expect(view.host.querySelector('[role="alert"]')?.textContent).toBe(refuse);
    expect(view.byLabel("Save")).toBeDefined();

    refuse = null;
    await view.press("Save");
    const applies = view.calls.filter(([, request]) => request.op === "apply");
    const applied = applies[applies.length - 1][1];
    expect([applied.revision, applied.change]).toEqual(["r1", { kind: "enable", scope: "user", name: "dfhack", enabled: false }]);
    expect(view.ops().slice(-3)).toEqual(["apply", "list", "reload"]);
    expect(view.host.querySelector('[role="alert"]')).toBeNull();

    await view.press("Enable dfhack");
    await view.press("Save");
    expect(view.byLabel("Disable dfhack")).toBeDefined();
  } finally {
    await view.close();
  }
});

it("adds, edits and removes a server, then offers the restart when nothing can reload live", async () => {
  let refuse: string | null = "Give either a command or an address.";
  const view = await dialog((command, request) => {
    if (command === "agent_runtime_mcp") return { supported: false, available: false, servers: [] };
    if (command === "restart_agent_tab") return undefined;
    if (request.op === "list") return list([entry()]);
    const removing = request.change?.kind === "remove";
    if (request.op === "plan") return refuse ? { ok: false, error: refuse } : { ok: true, op: "plan", path: "/cfg", before: removing ? "before" : null, after: removing ? null : "after", revision: "r2" };
    return { ok: true, op: "apply", path: "/cfg" };
  });
  try {
    expect(view.host.querySelector('[data-testid="session-mcp-unavailable"]')).toBeNull();
    await view.press("Add server");
    await view.type("Server name", "docs");
    await view.press("Review");
    expect(view.host.querySelector('[role="alert"]')?.textContent).toBe(refuse);
    expect(view.byLabel<HTMLInputElement>("Server name")!.value).toBe("docs");
    expect(view.ops()).not.toContain("apply");

    refuse = null;
    await view.type("Command", "npx");
    await view.type("Arguments, one per line", "-y\ndocs-mcp\n");
    await view.press("Add variable");
    await view.type("Name of variable 1", "KEY");
    expect(view.byLabel<HTMLInputElement>("Value of variable 1")!.type).toBe("password");
    await view.type("Value of variable 1", "secret");
    await view.press("Review");
    expect(view.host.textContent).not.toContain("secret");
    await view.press("Back");
    expect(view.byLabel<HTMLInputElement>("Command")!.value).toBe("npx");
    await view.press("Review");
    await view.press("Save");
    const applies = view.calls.filter(([, request]) => request.op === "apply");
    expect(applies[applies.length - 1][1].change).toEqual({
      kind: "put", scope: "user", name: "docs", create: true, command: "npx", args: ["-y", "docs-mcp"], env: [{ name: "KEY", value: "secret" }],
    });
    expect(view.host.textContent).toContain("takes effect when the agent restarts");
    await view.press("Restart agent");
    expect(view.calls[view.calls.length - 1][0]).toBe("restart_agent_tab");
    expect(view.byLabel("Restart agent")).toBeUndefined();

    await view.press("Details of dfhack");
    await view.press("Edit dfhack");
    expect(view.byLabel<HTMLInputElement>("Value of variable 1")!.placeholder).toBe("unchanged");
    await view.press("Cancel");
    await view.press("Remove dfhack");
    expect(view.host.textContent).toContain("This server is removed.");
  } finally {
    await view.close();
  }
});

it("shows what a project server would run and runs it only after a second press", async () => {
  const view = await dialog((command, request) => {
    if (command === "agent_runtime_mcp") return { supported: false, available: false, servers: [] };
    if (request.op === "list") return list([entry({ scope: "project" })]);
    if (!(request as { confirmed?: boolean }).confirmed) return { ok: true, op: "confirm", command: "python ./server.py ${TOKEN}", folder: "/work/app", variables: ["TOKEN"] };
    return { ok: true, op: "check", answered: true, summary: "It started and answered.", output: "" };
  });
  const checks = () => view.calls.filter(([, request]) => request.op === "check").map(([, request]) => [request.revision, (request as { confirmed?: boolean }).confirmed]);
  try {
    await view.press("Details of dfhack");
    await view.press("Run dfhack once");
    const confirm = view.host.querySelector('[aria-label="Confirm running dfhack"]')!;
    expect(confirm.querySelector("pre")?.textContent).toBe("python ./server.py ${TOKEN}");
    expect(confirm.textContent).toContain("TOKEN");
    expect(checks()).toEqual([["v1", undefined]]);
    await view.press("Run dfhack from the project");
    expect(checks()).toEqual([["v1", undefined], ["v1", true]]);
    expect(view.host.textContent).toContain("It started and answered.");
  } finally {
    await view.close();
  }
});
