import { RELAY_PROTOCOL_VERSION, type MeshPeersResponse } from "../../lib/types";

type SelectionHarness = {
  act: (action: () => void | Promise<void>) => unknown;
  actions: { setActiveTab: (workspaceId: string, tabId: string, opts?: { background?: boolean }) => void };
  toasts: readonly { id: string }[];
  inventory: { generals: readonly { availability: string }[] };
  unmount: () => Promise<void>;
};
type Mount = (options?: { roster?: () => MeshPeersResponse["paired"] }) => Promise<SelectionHarness>;

export async function verifyRemoteChatOpenSelection(mount: Mount, peer: MeshPeersResponse["paired"][number]) {
  const offline = { ...peer, online: false, relay_protocol_version: RELAY_PROTOCOL_VERSION };
  for (const options of [undefined, { roster: () => [offline] }]) {
    const harness = await mount(options);
    try {
      if (options && harness.inventory.generals[0]?.availability !== "offline") throw new Error("Expected offline peer fixture");
      for (const tabId of ["mesh:peer/main", "mesh:"]) {
        const before = harness.toasts.length;
        await harness.act(() => harness.actions.setActiveTab("ws-renewal", tabId, { background: true }));
        if (harness.toasts.length !== before) throw new Error("Background restoration must not publish a refusal notice");
        await harness.act(() => harness.actions.setActiveTab("ws-renewal", tabId));
        if (harness.toasts.length !== before + 1 || !harness.toasts.some(toast => toast.id === `remote-chat-open:${tabId}`)) {
          throw new Error("An explicit click must explain its refused selection");
        }
      }
    } finally { await harness.unmount(); }
  }
}
