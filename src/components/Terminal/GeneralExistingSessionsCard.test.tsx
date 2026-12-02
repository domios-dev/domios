import "./ChatComposer.composition.harness";
import assert from "node:assert/strict";
import { test } from "node:test";
import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Tab } from "../../lib/types";
import {
  ChatEmptyState,
  GeneralExistingSessionsCard,
} from "./GeneralExistingSessionsCard";
import {
  formatExistingSessionsSummary,
  GENERAL_EXISTING_SESSIONS_ASK_MESSAGE,
  GENERAL_EXISTING_SESSIONS_DISMISSED_KEY,
  GENERAL_EXISTING_SESSIONS_TITLE,
  persistGeneralExistingSessionsDismissed,
  readGeneralExistingSessionsDismissed,
  shouldShowGeneralExistingSessionsCard,
  summarizeLocalSessionHits,
  type LocalSessionCountTransport,
} from "./generalExistingSessionsModel";

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function generalTab(overrides: Partial<Tab> = {}): Tab {
  return {
    id: "main",
    title: "Main",
    protected: true,
    role: "Manager",
    role_profile: "general_agent",
    agent_type: "fixture-a",
    agent_session_id: "self-session-1",
    pty_id: "pty-1",
    tab_type: "Terminal",
    cwd: "/general",
    ...overrides,
  };
}

test("card visibility rule shows only when local General empty state has sessions and is not dismissed", () => {
  const base = {
    isGeneralTab: true,
    isRemoteTab: false,
    isEmptyState: true,
    readOnly: false,
    dismissed: false,
    counts: [{ providerId: "alpha", label: "Alpha", count: 3 }],
  };
  assert.equal(shouldShowGeneralExistingSessionsCard(base), true);
  assert.equal(shouldShowGeneralExistingSessionsCard({ ...base, counts: [] }), false);
  assert.equal(shouldShowGeneralExistingSessionsCard({ ...base, counts: [{ providerId: "alpha", label: "Alpha", count: 0 }] }), false);
  assert.equal(shouldShowGeneralExistingSessionsCard({ ...base, dismissed: true }), false);
  assert.equal(shouldShowGeneralExistingSessionsCard({ ...base, isEmptyState: false }), false);
  assert.equal(shouldShowGeneralExistingSessionsCard({ ...base, isGeneralTab: false }), false);
  assert.equal(shouldShowGeneralExistingSessionsCard({ ...base, isRemoteTab: true }), false);
  assert.equal(shouldShowGeneralExistingSessionsCard({ ...base, readOnly: true }), false);
});

test("summarizeLocalSessionHits excludes General's own session and formats exact multi-provider copy", () => {
  const hits = [
    { meta: { provider: "alpha", session_id: "self-session-1" } },
    ...Array.from({ length: 34 }, (_, idx) => ({ meta: { provider: "alpha", session_id: `a-${idx}` } })),
    { meta: { provider: "alpha", session_id: "a-0" } },
    ...Array.from({ length: 12 }, (_, idx) => ({ meta: { provider: "beta", session_id: `b-${idx}` } })),
  ];
  const counts = summarizeLocalSessionHits(hits, {
    excludeSessionId: "self-session-1",
    resolveLabel: (id) => (id === "alpha" ? "Alpha Code" : id === "beta" ? "Beta" : undefined),
  });
  assert.deepEqual(counts, [
    { providerId: "alpha", label: "Alpha", count: 34 },
    { providerId: "beta", label: "Beta", count: 12 },
  ]);
  assert.equal(
    formatExistingSessionsSummary(counts),
    "Found 34 Alpha and 12 Beta sessions on this machine. General can review them and suggest workspaces and teams. Nothing changes until you accept.",
  );
  assert.equal(
    formatExistingSessionsSummary([{ providerId: "alpha", label: "Alpha", count: 1 }]),
    "Found 1 Alpha session on this machine. General can review it and suggest workspaces and teams. Nothing changes until you accept.",
  );
  assert.equal(
    formatExistingSessionsSummary([
      { providerId: "alpha", label: "Alpha", count: 0 },
      { providerId: "beta", label: "Beta", count: 12 },
    ]),
    "Found 12 Beta sessions on this machine. General can review them and suggest workspaces and teams. Nothing changes until you accept.",
  );
  assert.equal(
    formatExistingSessionsSummary([
      { providerId: "alpha", label: "Alpha", count: 3 },
      { providerId: "beta", label: "Beta", count: 2 },
      { providerId: "gamma", label: "Gamma", count: 1 },
    ]),
    "Found 3 Alpha, 2 Beta, and 1 Gamma sessions on this machine. General can review them and suggest workspaces and teams. Nothing changes until you accept.",
  );
});

test("dismissal storage persists and never returns once dismissed", () => {
  const storage = memoryStorage();
  assert.equal(readGeneralExistingSessionsDismissed(storage), false);
  persistGeneralExistingSessionsDismissed(storage);
  assert.equal(readGeneralExistingSessionsDismissed(storage), true);
  assert.equal(storage.getItem(GENERAL_EXISTING_SESSIONS_DISMISSED_KEY), "1");
});

test("ChatEmptyState stays hidden when only General's own session exists and persists Not now dismissal", async () => {
  const storage = memoryStorage();
  const paths: string[] = [];
  let hits: Array<{ meta: { provider: string; session_id: string } }> = [
    { meta: { provider: "alpha", session_id: "self-session-1" } },
  ];
  const transport: LocalSessionCountTransport = {
    json: async (_method, path) => {
      paths.push(path);
      return { hits } as never;
    },
  };
  const sendPath = {
    tabId: "main",
    addOptimistic: () => "msg-1",
    followSentMessage: () => {},
    observeChatSendStatus: () => {},
    onError: () => {},
  };

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <ChatEmptyState
          active
          tab={generalTab()}
          tabId="main"
          empty
          canAskGeneral
          readOnly={false}
          bottomInset={80}
          emblem={<span data-testid="emblem" />}
          sendPath={sendPath}
          transport={transport}
          storage={storage}
        />,
      );
    });
    assert.equal(paths[0], "/api/sessions/search?q=&limit=500&max_snippets=0");
    assert.ok(host.querySelector('[data-testid="chat-empty-state"]'));
    assert.equal(host.querySelector('[data-testid="general-existing-sessions-card"]'), null);

    hits = [
      { meta: { provider: "alpha", session_id: "self-session-1" } },
      { meta: { provider: "alpha", session_id: "ext-1" } },
      { meta: { provider: "beta", session_id: "ext-2" } },
    ];
    await act(async () => {
      root.render(
        <ChatEmptyState
          active
          tab={generalTab({ agent_session_id: "self-session-2" })}
          tabId="main"
          empty
          canAskGeneral
          readOnly={false}
          bottomInset={80}
          emblem={<span data-testid="emblem" />}
          sendPath={sendPath}
          transport={transport}
          storage={storage}
        />,
      );
    });
    const card = host.querySelector('[data-testid="general-existing-sessions-card"]');
    assert.ok(card, "card should appear when external local sessions exist");
    assert.equal(card.getAttribute("role"), "region");
    assert.equal(card.getAttribute("aria-label"), GENERAL_EXISTING_SESSIONS_TITLE);
    assert.ok(card.textContent?.includes(GENERAL_EXISTING_SESSIONS_TITLE));
    assert.ok(card.textContent?.includes("Found 2 Alpha and 1 Beta sessions on this machine."));
    assert.ok(card.textContent?.includes("Nothing changes until you accept."));

    const dismissButton = host.querySelector<HTMLButtonElement>('[data-testid="general-existing-sessions-dismiss"]');
    assert.ok(dismissButton);
    await act(async () => dismissButton.click());
    assert.equal(host.querySelector('[data-testid="general-existing-sessions-card"]'), null);
    assert.equal(readGeneralExistingSessionsDismissed(storage), true);

    const callsBeforeRemount = paths.length;
    await act(async () => root.unmount());
    const remountRoot = createRoot(host);
    try {
      await act(async () => {
        remountRoot.render(
          <ChatEmptyState
            active
            tab={generalTab()}
            tabId="main"
            empty
            canAskGeneral
            readOnly={false}
            bottomInset={80}
            emblem={<span data-testid="emblem" />}
            sendPath={sendPath}
            transport={transport}
            storage={storage}
          />,
        );
      });
      assert.equal(host.querySelector('[data-testid="general-existing-sessions-card"]'), null);
      assert.equal(paths.length, callsBeforeRemount, "dismissed card must not re-query sessions");
    } finally {
      await act(async () => remountRoot.unmount());
    }
  } finally {
    host.remove();
  }
});

test("GeneralExistingSessionsCard Ask General button sends one ordinary message", async () => {
  const sent: string[] = [];
  let dismissed = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => {
      root.render(
        <GeneralExistingSessionsCard
          counts={[{ providerId: "alpha", label: "Alpha", count: 4 }]}
          onAsk={(message) => { sent.push(message); }}
          onDismiss={() => { dismissed += 1; }}
        />,
      );
    });
    const askButton = host.querySelector<HTMLButtonElement>('[data-testid="general-existing-sessions-ask"]');
    assert.ok(askButton);
    assert.equal(askButton.textContent, "Ask General");
    await act(async () => askButton.click());
    assert.deepEqual(sent, [GENERAL_EXISTING_SESSIONS_ASK_MESSAGE]);
    assert.equal(dismissed, 0);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
