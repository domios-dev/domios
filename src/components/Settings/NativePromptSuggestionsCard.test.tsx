import { act, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig, ProviderDescriptor } from "../../lib/types";
import { defaultConfig } from "../../hooks/useConfig";

const fixture = vi.hoisted(() => ({
  providers: [] as ProviderDescriptor[],
}));

vi.mock("../../hooks/useAgentProviders", () => ({
  useAgentProviders: () => ({ providers: fixture.providers, loading: false, error: null }),
}));
vi.mock("./ModelDefaultsCard", () => ({ ModelDefaultsCard: () => null }));
vi.mock("./SupporterAgentCard", () => ({ SupporterAgentCard: () => null }));
vi.mock("./TeamChannelsCard", () => ({ TeamChannelsCard: () => null }));
vi.mock("./ProviderInstallCard", () => ({ ProviderInstallCard: () => null }));
vi.mock("./ProviderAccountsSection", () => ({ ProviderAccountsSection: () => null }));
vi.mock("./ProviderIntegrationHealthCard", () => ({ ProviderIntegrationHealthCard: () => null }));
vi.mock("./AcpProfilesCard", () => ({ AcpProfilesCard: () => null }));
vi.mock("./model_endpoints/ModelEndpointsCard", () => ({ ModelEndpointsCard: () => null }));
vi.mock("./SchemaRenderer", () => ({ SchemaRenderer: () => null }));
vi.mock("../Extensions/PresetManager", () => ({ PresetManager: () => null }));
vi.mock("../AgentIcon", () => ({ AgentIcon: () => null }));

import { AgentProviderScreen, AgentsOverview } from "./AgentsTab";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let cleanup: (() => Promise<void>) | undefined;
async function unmount() {
  await cleanup?.();
  cleanup = undefined;
}
afterEach(async () => {
  await unmount();
  fixture.providers = [];
});

function makeProvider(id: string, displayName: string, nativePromptSuggestions: boolean): ProviderDescriptor {
  return {
    id,
    display_name: displayName,
    agent_runtime: nativePromptSuggestions
      ? { sdkRuntime: { nativePromptSuggestions: true } }
      : undefined,
  } as unknown as ProviderDescriptor;
}

function makeConfig(overrides: { prompt_suggestions_enabled?: boolean; agent?: Partial<AppConfig["agent"]> } = {}): AppConfig {
  const defaults = defaultConfig();
  return {
    ...defaults,
    ...overrides,
    agent: { ...defaults.agent, ...overrides.agent },
  };
}

async function mount(node: ReactElement) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanup = async () => {
    await act(async () => root.unmount());
    host.remove();
  };
  await act(async () => root.render(node));
  return host;
}

describe("NativePromptSuggestionsCard on AgentsOverview and AgentProviderScreen", () => {
  it("renders a single header switch with capability-derived provider name and no raw config keys on AgentsOverview", async () => {
    fixture.providers = [
      makeProvider("acme-sdk", "Acme SDK", true),
      makeProvider("other-cli", "Other CLI", false),
    ];
    const onUpdate = vi.fn();
    const onUpdateFullConfig = vi.fn();
    const host = await mount(
      <AgentsOverview
        config={makeConfig()}
        onUpdate={onUpdate}
        onUpdateFullConfig={onUpdateFullConfig}
        onOpenProvider={vi.fn()}
        onOpenGuide={vi.fn()}
      />,
    );

    const card = host.querySelector<HTMLElement>('[data-testid="settings-native-prompt-suggestions"]');
    expect(card).not.toBeNull();
    const switches = card!.querySelectorAll<HTMLButtonElement>('[role="switch"]');
    expect(switches).toHaveLength(1);
    const toggle = switches[0];
    expect(toggle.getAttribute("aria-label")).toBe("Suggest the next message");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(toggle.disabled).toBe(false);
    expect(card!.querySelector("header")?.contains(toggle)).toBe(true);
    expect(card!.textContent).toContain(
      "After some replies, Acme SDK drafts your next message in the empty input. Press Tab or tap Use to edit it. Nothing is sent until you send it.",
    );
    expect(card!.textContent).not.toContain("prompt_suggestions_enabled");
    expect(card!.textContent).not.toContain("native_prompt_suggestions");
    expect(card!.textContent).not.toContain("Suggestions are off for all agents.");
    expect(Array.from(card!.querySelectorAll("button")).filter((b) => b.textContent?.trim() === "Turn on")).toHaveLength(0);

    await act(async () => toggle.click());
    expect(onUpdate).toHaveBeenCalledTimes(1);
    expect(onUpdate).toHaveBeenCalledWith("agent", { native_prompt_suggestions: false });
    expect(onUpdateFullConfig).not.toHaveBeenCalled();

    // Multiple supporting providers use plural grammar ("draft").
    await unmount();
    fixture.providers = [
      makeProvider("acme-sdk", "Acme SDK", true),
      makeProvider("beta-sdk", "Beta SDK", true),
    ];
    const pluralHost = await mount(
      <AgentsOverview
        config={makeConfig()}
        onUpdate={vi.fn()}
        onUpdateFullConfig={vi.fn()}
        onOpenProvider={vi.fn()}
        onOpenGuide={vi.fn()}
      />,
    );
    const pluralCard = pluralHost.querySelector<HTMLElement>('[data-testid="settings-native-prompt-suggestions"]')!;
    expect(pluralCard.textContent).toContain(
      "After some replies, Acme SDK and Beta SDK draft your next message in the empty input. Press Tab or tap Use to edit it. Nothing is sent until you send it.",
    );
  });

  it("replaces the toggle with Turn on when globally off and preserves explicit native opt-out on AgentsOverview", async () => {
    fixture.providers = [makeProvider("acme-sdk", "Acme SDK", true)];
    const onUpdate = vi.fn();
    const onUpdateFullConfig = vi.fn();
    const config = makeConfig({
      prompt_suggestions_enabled: false,
      agent: { native_prompt_suggestions: false },
    });
    const host = await mount(
      <AgentsOverview
        config={config}
        onUpdate={onUpdate}
        onUpdateFullConfig={onUpdateFullConfig}
        onOpenProvider={vi.fn()}
        onOpenGuide={vi.fn()}
      />,
    );

    const card = host.querySelector<HTMLElement>('[data-testid="settings-native-prompt-suggestions"]')!;
    expect(card.querySelectorAll('[role="switch"]')).toHaveLength(0);
    expect(card.textContent).toContain("Suggestions are off for all agents.");
    expect(card.textContent).not.toContain("prompt_suggestions_enabled");
    expect(card.textContent).not.toContain("native_prompt_suggestions");

    const buttons = Array.from(card.querySelectorAll<HTMLButtonElement>("button"));
    expect(buttons).toHaveLength(1);
    const turnOn = buttons[0];
    expect(turnOn.textContent?.trim()).toBe("Turn on");
    expect(card.querySelector("header")?.contains(turnOn)).toBe(true);
    await act(async () => turnOn.click());
    expect(onUpdate).not.toHaveBeenCalled();
    expect(onUpdateFullConfig).toHaveBeenCalledTimes(1);
    expect(onUpdateFullConfig).toHaveBeenCalledWith({
      ...config,
      prompt_suggestions_enabled: true,
    });
    expect(onUpdateFullConfig.mock.calls[0][0].agent?.native_prompt_suggestions).toBe(false);
  });

  it("renders on AgentProviderScreen only for supporting providers and handles header toggle + global Turn on", async () => {
    fixture.providers = [
      makeProvider("acme-sdk", "Acme SDK", true),
      makeProvider("other-cli", "Other CLI", false),
    ];

    const nonSupportingHost = await mount(
      <AgentProviderScreen
        providerId="other-cli"
        fullConfig={makeConfig()}
        onUpdateFullConfig={vi.fn()}
        onProviderGone={vi.fn()}
      />,
    );
    expect(nonSupportingHost.querySelector('[data-testid="settings-native-prompt-suggestions"]')).toBeNull();
    await unmount();

    const onUpdateFullConfig = vi.fn();
    const enabledConfig = makeConfig();
    const enabledHost = await mount(
      <AgentProviderScreen
        providerId="acme-sdk"
        fullConfig={enabledConfig}
        onUpdateFullConfig={onUpdateFullConfig}
        onProviderGone={vi.fn()}
      />,
    );
    const card = enabledHost.querySelector<HTMLElement>('[data-testid="settings-native-prompt-suggestions"]')!;
    const toggle = card.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(card.querySelectorAll('[role="switch"]')).toHaveLength(1);
    expect(card.querySelector("header")?.contains(toggle)).toBe(true);
    expect(card.textContent).toContain("After some replies, Acme SDK drafts your next message");
    await act(async () => toggle.click());
    expect(onUpdateFullConfig).toHaveBeenCalledWith({
      ...enabledConfig,
      agent: { ...enabledConfig.agent, native_prompt_suggestions: false },
    });
    await unmount();

    const onGlobalEnable = vi.fn();
    const globalOffConfig = makeConfig({
      prompt_suggestions_enabled: false,
      agent: { native_prompt_suggestions: false },
    });
    const offHost = await mount(
      <AgentProviderScreen
        providerId="acme-sdk"
        fullConfig={globalOffConfig}
        onUpdateFullConfig={onGlobalEnable}
        onProviderGone={vi.fn()}
      />,
    );
    const offCard = offHost.querySelector<HTMLElement>('[data-testid="settings-native-prompt-suggestions"]')!;
    expect(offCard.querySelectorAll('[role="switch"]')).toHaveLength(0);
    expect(offCard.textContent).toContain("Suggestions are off for all agents.");
    const offButtons = Array.from(offCard.querySelectorAll<HTMLButtonElement>("button"));
    expect(offButtons).toHaveLength(1);
    const turnOn = offButtons[0];
    expect(turnOn.textContent?.trim()).toBe("Turn on");
    expect(offCard.querySelector("header")?.contains(turnOn)).toBe(true);
    await act(async () => turnOn.click());
    expect(onGlobalEnable).toHaveBeenCalledTimes(1);
    expect(onGlobalEnable).toHaveBeenCalledWith({
      ...globalOffConfig,
      prompt_suggestions_enabled: true,
    });
    expect(onGlobalEnable.mock.calls[0][0].agent?.native_prompt_suggestions).toBe(false);
  });
});

describe("Idle compaction setting", () => {
  it("appears only with a provider that reports its cache lifetime, and is off until switched on", async () => {
    const render = (onUpdate = vi.fn()) => mount(
      <AgentsOverview
        config={makeConfig()}
        onUpdate={onUpdate}
        onUpdateFullConfig={vi.fn()}
        onOpenProvider={vi.fn()}
        onOpenGuide={vi.fn()}
      />,
    );
    fixture.providers = [makeProvider("acme-sdk", "Acme SDK", true)];
    const name = '[role="switch"][aria-label="Compact long idle chats"]';
    expect((await render()).querySelector(name)).toBeNull();
    await unmount();

    fixture.providers = [{
      id: "cache-sdk",
      display_name: "Cache SDK",
      agent_runtime: { sdkRuntime: { promptCacheLifetime: true } },
    } as unknown as ProviderDescriptor];
    const onUpdate = vi.fn();
    const toggle = (await render(onUpdate)).querySelector<HTMLButtonElement>(name)!;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle.click());
    expect(onUpdate).toHaveBeenCalledWith("agent", { compact_idle_chats: true });
  });
});

describe("Agent child process priority setting", () => {
  it("defaults on and updates agent.lower_agent_child_priority hot", async () => {
    const onUpdate = vi.fn();
    const host = await mount(
      <AgentsOverview
        config={makeConfig()}
        onUpdate={onUpdate}
        onUpdateFullConfig={vi.fn()}
        onOpenProvider={vi.fn()}
        onOpenGuide={vi.fn()}
      />,
    );
    const selector = '[role="switch"][aria-label="Give Domios priority over programs started by agents"]';
    const toggle = host.querySelector<HTMLButtonElement>(selector)!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    await act(async () => toggle.click());
    expect(onUpdate).toHaveBeenCalledWith("agent", { lower_agent_child_priority: false });

    await unmount();
    const onEnable = vi.fn();
    const disabledHost = await mount(
      <AgentsOverview
        config={makeConfig({ agent: { lower_agent_child_priority: false } })}
        onUpdate={onEnable}
        onUpdateFullConfig={vi.fn()}
        onOpenProvider={vi.fn()}
        onOpenGuide={vi.fn()}
      />,
    );
    const offToggle = disabledHost.querySelector<HTMLButtonElement>(selector)!;
    expect(offToggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => offToggle.click());
    expect(onEnable).toHaveBeenCalledWith("agent", { lower_agent_child_priority: true });
  });
});
