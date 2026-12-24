import { describe, expect, it } from "vitest";
import { DraftPersistence } from "../lib/frontendUpdate/draftPersistence";
import type { DraftStorage } from "../lib/frontendUpdate/draftStorage";
import { readNavigation, writeNavigation } from "../lib/viewerNavigation";
import { settingsStack, type SettingsRoute } from "../hooks/useSettingsNavigation";
import { ChatScrollMemory } from "../components/Terminal/chatScrollMemory";
import { loadClientPageSelection, saveClientPageSelection } from "../lib/clientPageSelection";
import { applyLocaleChange } from "./localeStorage";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(key: string) { return map.has(key) ? map.get(key)! : null; },
    key(index: number) { return [...map.keys()][index] ?? null; },
    removeItem(key: string) { map.delete(key); },
    setItem(key: string, value: string) { map.set(key, value); },
  };
}

function createInMemoryDraftStorage(): DraftStorage {
  const disk = new Map<string, string>();
  return {
    async read() { return new Map(disk); },
    async write(scope: string, value: string | null) {
      if (value === null || value === "") disk.delete(scope);
      else disk.set(scope, value);
    },
  };
}

describe("page reload preservation for language switch", () => {
  it("preserves unsent composer drafts when applyLocaleChange flushes before reload", async () => {
    const backing = createInMemoryDraftStorage();
    const beforeReload = new DraftPersistence(backing);
    await beforeReload.initialize();
    beforeReload.edit("tab-session-chat:tab-42", "Unsent Russian switch draft");

    let reloaded = false;
    await applyLocaleChange("ru", async () => {}, {
      storage: createMemoryStorage(),
      flushDrafts: () => beforeReload.flush(),
      reload: () => { reloaded = true; },
    });
    expect(reloaded).toBe(true);

    // Simulate fresh page boot reading from the same persistent backing store.
    const afterReload = new DraftPersistence(backing);
    await afterReload.initialize();
    expect(afterReload.records.get("tab-session-chat:tab-42")).toBe("Unsent Russian switch draft");
  });

  it("preserves the open workspace and tab across reload via clientPageSelection", () => {
    saveClientPageSelection({ workspaceId: "ws-main", tabId: "tab-42" });
    const restored = loadClientPageSelection();
    expect(restored).toEqual({ workspaceId: "ws-main", tabId: "tab-42" });
  });

  it("preserves Settings > General route across reload via session navigation storage", () => {
    const session = createMemoryStorage();
    const stack: SettingsRoute[] = [{ kind: "root" }, { kind: "section", id: "general" }];
    writeNavigation(session, "domios.navigation:self", "settings", stack, settingsStack);
    const restored = readNavigation(session, "domios.navigation:self", "settings", settingsStack);
    expect(restored).toEqual(stack);
  });

  it("preserves detached chat transcript scroll anchor across reload via ChatScrollMemory", () => {
    const session = createMemoryStorage();
    const persistence = { storage: session, key: "codeterm:chat-scroll:self" };
    const beforeReload = new ChatScrollMemory(32, persistence);
    const reading = {
      mode: "detached" as const,
      scrollTop: 1420,
      anchor: { key: "msg-99", ordinal: 0, offset: -18 },
    };
    beforeReload.save("tab-42:session-1", reading);

    // Fresh ChatScrollMemory after page reload reads back the exact anchor.
    const afterReload = new ChatScrollMemory(32, persistence);
    expect(afterReload.read("tab-42:session-1")).toEqual(reading);
  });
});
