import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import MyMachines, { type MyMachinesProps } from "./AddPeerPanel";
import { type AccountPresence } from "./accountMachines";
import { AccountMeshClientProvider } from "./accountMeshClient";
import { deferred, FakeAccountMeshClient, machine, macRow, NOW, pair, selfRow, snapshot, targetOf } from "./accountMachines.testdata";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

function handlers() {
  return { onSignIn: vi.fn(), onFailure: vi.fn(), onChanged: vi.fn() };
}

async function mount(client: FakeAccountMeshClient, account: AccountPresence, props: Partial<MyMachinesProps> = {}) {
  const spies = handlers();
  await act(async () => root.render(
    <AccountMeshClientProvider value={client}>
      <MyMachines account={account} now={() => NOW} {...spies} {...props} />
    </AccountMeshClientProvider>,
  ));
  return spies;
}

const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)
  ?? [...document.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.trim() === name && !candidate.hasAttribute("aria-label"))
  ?? null;
const account = (name: string) => host.querySelector<HTMLLIElement>(`li[aria-label^="${name},"]`);
const click = async (target: HTMLElement | null) => {
  expect(target).not.toBeNull();
  await act(async () => target!.click());
};
async function openMore(name: string) {
  const trigger = button(`More for ${name}`)!;
  expect(trigger).not.toBeNull();
  await act(async () => trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
}
async function choose(name: string, action: string) {
  await openMore(name);
  await click(button(action));
}
function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}


it("requires a named confirmation before signing out another machine and allows cancel", async () => {
  const client = new FakeAccountMeshClient(snapshot());
  await mount(client, "signed_in");
  await choose("MacBook", "Sign out this machine");
  expect(client.sessionRevokeCalls).toEqual([]);
  await click(button("Cancel"));
  expect(client.sessionRevokeCalls).toEqual([]);
  await choose("MacBook", "Sign out this machine");
  await click(button("Confirm sign out"));
  expect(client.sessionRevokeCalls).toEqual([macRow.installation_id]);
  expect(client.revokeCalls).toEqual([]);
});
it("removes the exact selected installation only after confirmation", async () => {
  const client = new FakeAccountMeshClient(snapshot());
  await mount(client, "signed_in");
  await choose("MacBook", "Remove from mesh");
  expect(client.revokeCalls).toEqual([]);
  const checkbox = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  expect(checkbox.checked).toBe(false);
  await click(button("Confirm remove"));
  expect(client.revokeCalls).toEqual([targetOf(macRow)]);
  expect(client.sessionRevokeCalls).toEqual([]);
});
it("keeps a stale installation removable and names green's sign-in cause", async () => {
  const green = machine("green", "green", { presence: "signed_out" });
  const client = new FakeAccountMeshClient(snapshot({ registry: { observed_at: NOW, rows: [selfRow, green] } }));
  await mount(client, "signed_in");
  expect(account("green")?.textContent).toContain("Sign in on green");
  await openMore("green");
  expect(button("Remove from mesh")).not.toBeNull();
  expect(button("Sign out this machine")).toBeNull();
});
it("connects through account state without Add, Approve or Disconnect controls", async () => {
  const client = new FakeAccountMeshClient(snapshot({ pairs: [pair("transport", "MacBook", { installation_id: macRow.installation_id })] }));
  await mount(client, "signed_in");
  expect(account("MacBook")?.textContent).toContain("Connected");
  expect([...host.querySelectorAll("button")].some(element => /^(Connect|Add|Approve|Decline|Disconnect)/.test(element.textContent ?? ""))).toBe(false);
});
it("uses the startup registry on mount and refreshes only on request", async () => {
  const client = new FakeAccountMeshClient(snapshot());
  await mount(client, "signed_in");
  expect(client.listCalls).toBe(0);
  await click(button("Refresh"));
  expect(client.listCalls).toBe(1);
  expect(client.enrollCalls).toBe(0);
});
it("updates registry names on backend events without another registry read", async () => {
  const client = new FakeAccountMeshClient(snapshot());
  await mount(client, "signed_in");
  await act(async () => client.emit(snapshot({ registry: { observed_at: NOW, rows: [selfRow, { ...macRow, display_name: "Travel Mac", metadata_revision: macRow.metadata_revision + 1 }] } })));
  expect(account("Travel Mac")).not.toBeNull();
  expect(client.listCalls).toBe(0);
});
it("renames the current installation using its exact metadata revision", async () => {
  const client = new FakeAccountMeshClient(snapshot());
  await mount(client, "signed_in");
  await choose(selfRow.display_name!, "Rename…");
  const input = document.querySelector<HTMLInputElement>("input[data-machine-name]")!;
  await act(async () => type(input, "Studio"));
  await act(async () => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(client.renameCalls).toEqual([[selfRow.metadata_revision, "Studio"]]);
});
it("offers sign-in without exposing old transport cards when signed out", async () => {
  const client = new FakeAccountMeshClient(snapshot({ pairs: [pair("old", "Old machine")] }));
  const spies = await mount(client, "signed_out");
  expect(host.textContent).not.toContain("Old machine");
  await click(button("Sign in"));
  expect(spies.onSignIn).toHaveBeenCalledTimes(1);
});

it("shows a failed machine action with shared error details and its cause", async () => {
  const client = new FakeAccountMeshClient(snapshot());
  client.revokeOutcomes.push({ ok: false, failure: { reason: "forbidden" } });
  await mount(client, "signed_in");
  await choose("MacBook", "Remove from mesh");
  await click(button("Confirm remove"));
  const failure = account("MacBook")?.querySelector('[role="alert"]');
  expect(failure?.textContent).toContain("Your account does not allow this action.");
  const details = failure?.querySelector("details");
  expect(details?.open).toBe(false);
  expect(details?.querySelector("pre")?.textContent).toBe('{"reason":"forbidden"}');
  expect(details?.querySelector("button")?.textContent).toBe("Copy");
});

it("keeps a failed removal visible after its group is folded during the request", async () => {
  const stale = machine("stale", "Old laptop", { presence: "signed_out" });
  const removed = machine("removed", "Removed laptop", { active: false, eligibility: "revoked" });
  const client = new FakeAccountMeshClient(snapshot({ registry: { observed_at: NOW, rows: [selfRow, stale, removed] } }));
  const result = deferred<Awaited<ReturnType<FakeAccountMeshClient["revoke"]>>>();
  client.revoke = async target => { client.revokeCalls.push(target); return result.promise; };
  await mount(client, "signed_in");
  const group = account("Old laptop")!.closest("details")!;
  expect(group.open).toBe(false);
  expect(group.querySelector("summary")?.textContent).toContain("Sign-in needed · 1");
  expect(account("Removed laptop")!.closest("details")!.querySelector("summary")?.textContent).toContain("Removed · 1");
  await act(async () => { group.open = true; });
  await choose("Old laptop", "Remove from mesh");
  await click(button("Confirm remove"));
  await act(async () => { group.open = false; });
  await act(async () => result.resolve({ ok: false, failure: { reason: "forbidden" } }));
  expect(group.open).toBe(false);
  const failure = host.querySelector('[role="alert"]');
  expect(failure?.textContent).toContain("Your account does not allow this action.");
  expect(failure?.closest("details")).toBeNull();
  expect(failure?.parentElement?.textContent).toContain("Old laptop");
  expect(client.revokeCalls).toEqual([targetOf(stale)]);
});
