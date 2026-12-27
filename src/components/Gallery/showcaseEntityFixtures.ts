// i18n-ignore-file: dev-only component gallery fixture data
import { decodeEntityKey, type EntityCardHost, type EntityCardState, type EntityMember } from "@codeterm/chat-ui";
import type { NormalizedChatMessage } from "@codeterm/chat-core";

const member = (tabId: string, name: string, role: string, model: string, state: EntityMember["state"]): EntityMember => ({
  tabId, name, role, provider: null, model, state, statusLine: null, task: null, peer: null, canStop: false, providerId: null,
});

/** What a General Agent shows after creating things: live data for each showcase marker id. */
const SHOWCASE_ENTITIES: Record<string, EntityCardState> = {
  "team:team_showcase": {
    kind: "ready",
    info: {
      title: "Checkout redesign",
      goal: "Ship a one-page checkout with saved cards and Apple Pay, without a drop in conversion.",
      state: "active",
      members: [
        member("sc-orch", "Atlas", "Orchestrator", "claude-opus-5-5", "working"),
        member("sc-plan", "Mira", "Planner", "gpt-6.1-sol", "idle"),
        member("sc-w1", "Kepler", "Worker", "claude-sonnet-5-5", "working"),
        member("sc-w2", "Iris", "Worker", "claude-sonnet-5-5", "waiting"),
      ],
      progress: { label: "Checkout redesign", done: 3, total: 8 },
      facts: [{ label: "Workspace", value: "Storefront" }],
      board: true,
    },
  },
  "plan:pl_showcase": {
    kind: "ready",
    info: {
      title: "Release 1.24.2",
      goal: "Entity cards, Team picker polish and the stream-mux fix ship together.",
      state: "active",
      members: [],
      progress: { label: "Tasks", done: 11, total: 14 },
      facts: [{ label: "Team", value: "Domios" }, { label: "Workspace", value: "Domios" }],
      board: true,
    },
  },
  "workspace:ws_showcase": {
    kind: "ready",
    info: {
      title: "Storefront",
      goal: null,
      state: "open",
      members: [],
      progress: null,
      facts: [{ label: "Folder", value: "~/Developer/storefront" }, { label: "Tabs", value: "6" }, { label: "Teams", value: "1" }],
      board: false,
    },
  },
  "app:conversion-dashboard": {
    kind: "ready",
    info: {
      title: "Conversion dashboard",
      goal: "Live funnel from cart to paid order, refreshed every minute.",
      state: "running",
      members: [],
      progress: null,
      facts: [{ label: "Team", value: "Checkout redesign" }, { label: "Driven by", value: "Atlas" }],
      board: false,
    },
  },
};

const MISSING: EntityCardState = { kind: "missing" };

export function createShowcaseEntityHost(fire: (text: string) => void): EntityCardHost {
  return {
    binding: {
      subscribe: () => () => {},
      read: (key) => {
        const ref = decodeEntityKey(key);
        return (ref && SHOWCASE_ENTITIES[`${ref.kind}:${ref.id}`]) ?? MISSING;
      },
      refresh: () => {},
    },
    open: (key, target) => fire(`Action fired: open ${target} -> ${decodeEntityKey(key)?.id ?? key}`),
    openMember: (tabId) => fire(`Action fired: open member -> ${tabId}`),
  };
}

export const ENTITY_CARD_MESSAGES: readonly NormalizedChatMessage[] = [
  {
    id: "sc-entity-team",
    type: "assistant",
    timestamp: "2026-11-29T14:50:00.000Z",
    content: `Done. Here is the Team I created for the checkout work:

<domios type="team" id="team_showcase" />

Inside a sentence the same marker is a chip: <domios type="team" id="team_showcase" /> is on the board now.`,
  },
  {
    id: "sc-entity-family",
    type: "assistant",
    timestamp: "2026-11-29T14:51:00.000Z",
    content: `I also set up the plan, the workspace and a dashboard:

<domios type="plan" id="pl_showcase" />
<domios type="workspace" id="ws_showcase" />
<domios type="app" id="conversion-dashboard" />

A Team that has since closed:

<domios type="team" id="team_closed" />`,
  },
];
