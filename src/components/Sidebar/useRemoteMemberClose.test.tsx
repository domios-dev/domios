import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Tab } from "../../lib/types";
import { useRemoteMemberClose } from "./useRemoteMemberClose";

vi.mock("../../lib/bridge", () => ({ invoke: vi.fn(async () => { throw new Error("peer offline"); }) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => { document.body.innerHTML = ""; });

it("asks about an offline member by its own name, never by the machine's raw peer id", async () => {
  const peerId = "06531b5a-971a-4e7a-87c3-32fa76a83d96";
  const tab = { id: `mesh:${peerId}/15d6a3cc`, title: "Fulton", team_id: "team_1", remote_team_member: true,
    remote_peer_name: peerId } as unknown as Tab;
  let gate: ReturnType<typeof useRemoteMemberClose>["gate"] | undefined;
  function Probe() {
    const close = useRemoteMemberClose(() => undefined);
    gate = close.gate;
    return <>{close.dialog}</>;
  }
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  await act(async () => root.render(<Probe />));
  let decision: string | undefined;
  await act(async () => { decision = await gate!(tab); });
  expect(decision).toBe("handled");
  const text = document.body.textContent ?? "";
  expect(text).toContain("Remove Fulton from this Team?");
  expect(text).toContain("The other computer is offline, so Fulton stays open there.");
  expect(text).not.toContain(peerId);
  await act(async () => root.unmount());
});
