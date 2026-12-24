import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  applyLocaleChange,
  formatDateTime,
  formatNumber,
  getLocale,
  initI18n,
  setLocaleRuntime,
  t,
  tp,
  type LocaleDictionary,
} from "./index";

const RU_JSON_PATH = path.resolve(__dirname, "./locales/ru.json");
const ruDict = JSON.parse(readFileSync(RU_JSON_PATH, "utf8")) as LocaleDictionary;

afterEach(() => {
  setLocaleRuntime(DEFAULT_LOCALE, null);
});

describe("i18n runtime, fallback, context, plurals, and lazy loading", () => {
  it("defaults to English and never calls the Russian loader in English mode", async () => {
    const loader = vi.fn(async () => ruDict);
    const loaded = await initI18n("en", loader);
    expect(loaded).toBe("en");
    expect(getLocale()).toBe("en");
    expect(loader).not.toHaveBeenCalled();
    expect(t("Settings")).toBe("Settings");
    expect(t("Open task {name}", { name: "Memory" })).toBe("Open task Memory");
  });

  it("loads Russian lazily and falls back to English for missing keys or Object.prototype names", async () => {
    const loader = vi.fn(async () => ruDict);
    const loaded = await initI18n("ru", loader);
    expect(loaded).toBe("ru");
    expect(loader).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledWith("ru");
    expect(t("Settings")).toBe("Настройки");
    expect(t("This key does not exist anywhere")).toBe("This key does not exist anywhere");
    expect(t("Open {label}", { label: "Memory" })).toBe("Открыть: Memory");
    // Must not collide with Object.prototype methods
    expect(t("constructor")).toBe("constructor");
    expect(t("toString")).toBe("toString");
  });

  it("falls back safely to English if loading the Russian chunk fails", async () => {
    const failingLoader = vi.fn(async () => {
      throw new Error("network error");
    });
    const loaded = await initI18n("ru", failingLoader);
    expect(loaded).toBe("en");
    expect(getLocale()).toBe("en");
    expect(t("Settings")).toBe("Settings");
  });

  it("supports optional context keys without bleeding across meanings", () => {
    setLocaleRuntime("ru", ruDict);
    expect(t("Open", undefined, "action")).toBe("Открыть");
    expect(t("Open", undefined, "state")).toBe("Открыто");
    expect(t("on", undefined, "toggle")).toBe("вкл");
    expect(t("off", undefined, "toggle")).toBe("выкл");
    // Unknown context falls back to English rather than picking a wrong Russian sense
    expect(t("Open", undefined, "unknown_ctx")).toBe("Open");
  });

  it("selects accurate Russian plural forms across one/few/many categories", () => {
    setLocaleRuntime("ru", ruDict);
    const stop = (n: number) =>
      tp("Stop and send the queued message (Esc)", "Stop and send {count} queued messages (Esc)", n);
    expect(stop(1)).toBe("Остановить и отправить сообщение из очереди (Esc)");
    expect(stop(2)).toBe("Остановить и отправить 2 сообщения из очереди (Esc)");
    expect(stop(4)).toBe("Остановить и отправить 4 сообщения из очереди (Esc)");
    expect(stop(5)).toBe("Остановить и отправить 5 сообщений из очереди (Esc)");
    expect(stop(11)).toBe("Остановить и отправить 11 сообщений из очереди (Esc)");
    expect(stop(14)).toBe("Остановить и отправить 14 сообщений из очереди (Esc)");
    expect(stop(21)).toBe("Остановить и отправить сообщение из очереди (Esc)");
    expect(stop(22)).toBe("Остановить и отправить 22 сообщения из очереди (Esc)");
    expect(stop(25)).toBe("Остановить и отправить 25 сообщений из очереди (Esc)");

    const reflexes = (n: number) =>
      tp("Live · {count} reflex today", "Live · {count} reflexes today", n);
    expect(reflexes(0)).toBe("Активен · 0 рефлексов сегодня");
    expect(reflexes(1)).toBe("Активен · 1 рефлекс сегодня");
    expect(reflexes(2)).toBe("Активен · 2 рефлекса сегодня");
    expect(reflexes(5)).toBe("Активен · 5 рефлексов сегодня");
    expect(reflexes(11)).toBe("Активен · 11 рефлексов сегодня");
    expect(reflexes(21)).toBe("Активен · 21 рефлекс сегодня");

    // Missing plural key falls back cleanly to English
    expect(tp("{count} custom item", "{count} custom items", 1)).toBe("1 custom item");
    expect(tp("{count} custom item", "{count} custom items", 3)).toBe("3 custom items");
  });

  it("formats dates and numbers via Intl for the active locale", () => {
    const sampleDate = new Date(Date.UTC(2026, 4, 15, 12, 0, 0));
    setLocaleRuntime("en", null);
    const enDate = formatDateTime(sampleDate, { month: "long", timeZone: "UTC" });
    const enNum = formatNumber(10000);

    setLocaleRuntime("ru", ruDict);
    const ruDate = formatDateTime(sampleDate, { month: "long", timeZone: "UTC" });
    const ruNum = formatNumber(10000);

    expect(enDate).toBe("May");
    expect(ruDate.toLowerCase()).toBe("май");
    expect(enNum).toContain("10");
    expect(ruNum).not.toBe(enNum);
  });

  it("applyLocaleChange saves config, updates localStorage, flushes drafts, then reloads only this window", async () => {
    const order: string[] = [];
    const stored = new Map<string, string>();
    const storage = { setItem: (k: string, v: string) => { order.push(`storage:${k}=${v}`); stored.set(k, v); } };

    await applyLocaleChange("ru", async () => { order.push("persist"); }, {
      storage,
      flushDrafts: async () => { order.push("flush"); },
      reload: () => { order.push("reload"); },
    });

    expect(order).toEqual([
      "persist",
      `storage:${LOCALE_STORAGE_KEY}=ru`,
      "flush",
      "reload",
    ]);
    expect(stored.get(LOCALE_STORAGE_KEY)).toBe("ru");
  });

  it("applyLocaleChange does not reload if persisting AppConfig fails", async () => {
    const reload = vi.fn();
    await expect(
      applyLocaleChange("ru", async () => { throw new Error("disk full"); }, {
        storage: { setItem: vi.fn() },
        flushDrafts: vi.fn(async () => {}),
        reload,
      }),
    ).rejects.toThrow("disk full");
    expect(reload).not.toHaveBeenCalled();
  });

  it("cleaned ru.json has no anonymous placeholders, no fragment keys, and honors DEVELOPER.md terminology", () => {
    for (const [k, v] of Object.entries(ruDict.strings)) {
      expect(k, `fragment key: ${JSON.stringify(k)}`).toBe(k.trim());
      expect(k).not.toMatch(/\{(?:…|x)\}/);
      expect(v).not.toMatch(/\{(?:…|x)\}/);
    }
    expect(ruDict.strings["Workspace"]).toBe("Рабочее пространство");
    expect(ruDict.strings["Team"]).toBe("Команда");
    expect(ruDict.strings["General Agent"]).toBe("Главный агент");
    expect(ruDict.strings["Orchestrator"]).toBe("Оркестратор");
    expect(ruDict.strings["Planner"]).toBe("Планировщик");
    expect(ruDict.strings["Worker"]).toBe("Исполнитель");
    expect(ruDict.strings["Curator"]).toBe("Куратор");
    expect(ruDict.strings["Neighbors"]).toBe("Контакты");
    expect(ruDict.strings["Concierge"]).toBe("Персональный помощник");
    expect(ruDict.strings["Mesh"]).toBe("Сеть компьютеров");
    expect(ruDict.strings["Spinal Cord"]).toBe("Помощник Spinal Cord");
  });
});
