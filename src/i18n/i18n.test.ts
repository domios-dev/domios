import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeError } from "../lib/describeError";
import { contextUsage } from "../components/Usage/contextUsage";
import { scopedUsageLabel, usageLimits } from "../components/Usage/usageDetailsModel";
import { extraUsageLabel } from "../components/Usage/extraUsageModel";
import { formatAge, formatDuration, formatSpan, formatUntil } from "../lib/timeLabels";
import { formatCompact, formatExact } from "../lib/formatCompact";
import { formatCount } from "../components/Canvas/missionControl/missionControlBoardModel";
import { oversightLines, oversightSummary, type PlanOversight } from "../components/Canvas/missionControl/planSettingsModel";
import { curatorTabAttention, tabAttention, tabStatusMark } from "../components/Sidebar/tabAttention";
import type { PlanControlLoop } from "../components/Canvas/planControlLoop";
import type { Tab } from "../lib/types";
import { relativeTime } from "../../packages/chat-ui/src/codeterm/relativeTime";
import {
  DEFAULT_LOCALE,
  DEFAULT_LOCALE_PREFERENCE,
  LOCALE_DICT_TIMEOUT_MS,
  LOCALE_STORAGE_KEY,
  SYSTEM_LOCALE_TIMEOUT_MS,
  applyLocaleChange,
  formatDateTime,
  formatNumber,
  getLocale,
  initI18n,
  localeFromConfig,
  normalizeLocalePreference,
  readBrowserSystemLanguages,
  readCachedLocale,
  readUrlLocaleOverride,
  resolveLocale,
  resolveSystemLocale,
  resetI18nStartupStateForTest,
  setLocaleRuntime,
  syncLocaleFromConfig,
  t,
  tp,
  writeCachedLocale,
  type LocaleDictionary,
  type TimeoutClock,
} from "./index";
import { resetLocaleReloadGuardForTest } from "./localeStorage";

const RU_JSON_PATH = path.resolve(__dirname, "./locales/ru.json");
const ruDict = JSON.parse(readFileSync(RU_JSON_PATH, "utf8")) as LocaleDictionary;

afterEach(() => {
  setLocaleRuntime(DEFAULT_LOCALE, null);
  resetLocaleReloadGuardForTest();
  resetI18nStartupStateForTest();
});

function createManualClock(): { clock: TimeoutClock; advanceBy: (ms: number) => void } {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<number, { due: number; fn: () => void }>();
  const clock: TimeoutClock = {
    setTimeout(fn, ms) {
      const id = nextId++;
      tasks.set(id, { due: now + ms, fn });
      return id;
    },
    clearTimeout(handle) {
      tasks.delete(handle as number);
    },
  };
  return {
    clock,
    advanceBy(ms) {
      now += ms;
      for (const [id, task] of [...tasks.entries()].sort((a, b) => a[1].due - b[1].due)) {
        if (task.due <= now && tasks.delete(id)) {
          task.fn();
        }
      }
    },
  };
}

describe("i18n runtime, fallback, context, plurals, and lazy loading", () => {
  it("translates each context limit note and credit summary as complete units", () => {
    setLocaleRuntime("ru", ruDict);
    const cases = [
      [{ used_tokens: 84_000, window_tokens: 200_000 }, "Использовано 84K из 200K · Осталось 116K"],
      [{ used_tokens: 45_500, window_tokens: 131_072, compaction_threshold_tokens: 114_688 }, "Использовано 45.5K из 131.1K · Сжатие контекста примерно при 114.7K"],
      [{ used_tokens: 45_500, compaction_threshold_tokens: 114_688 }, "Использовано 45.5K · Сжатие контекста примерно при 114.7K"],
    ] as const;
    for (const [context, expected] of cases) {
      expect(contextUsage(context, null)?.detailNote).toBe(expected);
    }
    const extra = { enabled: true, effective_enabled: true, spend_limit_reached: false, used: 1234, limit: 10000, currency: "USD", settings_url: "opaque" };
    expect(extraUsageLabel(extra)).toBe("Дополнительные средства включены · Использовано $12.34 · Лимит $100.00/мес.");
    expect(extraUsageLabel({ ...extra, spend_limit_reached: true })).toContain("лимит достигнут");
    expect(extraUsageLabel({ ...extra, enabled: false, disabled_reason: "out_of_credits" })).toBe("Дополнительные средства выключены · средства закончились");
  });

  it("localizes usage wording while preserving provider model labels and readings", () => {
    setLocaleRuntime("ru", ruDict);
    const context = { used_tokens: 12_400, window_tokens: 0 };
    const occupancy = contextUsage(context, null)!;
    expect(occupancy.detailValue).toBe(`Использовано ${occupancy.chipText}`);
    expect(occupancy.detailNote).toBe("Лимит неизвестен");
    expect(context).toEqual({ used_tokens: 12_400, window_tokens: 0 });
    expect(contextUsage({ cost_usd: 0.1 }, null)?.detailNote).toBe("Лимит неизвестен");
    const details = { limits: [{ kind: "weekly_scoped", label: "Weekly · Fable", percent: 47, resets_at: null }] };
    const [limit] = usageLimits(details);
    expect(scopedUsageLabel(limit.label)).toBe("Неделя · Fable");
    expect(limit.label).toBe("Weekly · Fable");
    expect(details.limits[0].label).toBe("Weekly · Fable");
    expect(scopedUsageLabel("Weekly · Memory · Mesh")).toBe("Неделя · Memory · Mesh");
    expect(scopedUsageLabel("Custom allowance")).toBe("Custom allowance");
    setLocaleRuntime("en", null);
    expect(scopedUsageLabel(limit.label)).toBe("Weekly · Fable");
    expect(contextUsage(context, null)?.detailNote).toBe("Limit unknown");
  });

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

  it("resolves system language strictly: ru and ru-* -> ru; everything else or empty -> en", () => {
    expect(resolveSystemLocale(["ru-RU"])).toBe("ru");
    expect(resolveSystemLocale(["ru"])).toBe("ru");
    expect(resolveSystemLocale(["ru-RU", "en-US"])).toBe("ru");
    expect(resolveSystemLocale(["ru-KZ"])).toBe("ru");
    expect(resolveSystemLocale(["RU"])).toBe("ru");
    expect(resolveSystemLocale(["ru_RU"])).toBe("ru");

    expect(resolveSystemLocale(["en-GB"])).toBe("en");
    expect(resolveSystemLocale(["uk-UA"])).toBe("en");
    expect(resolveSystemLocale(["de-DE"])).toBe("en");
    expect(resolveSystemLocale([])).toBe("en");
    expect(resolveSystemLocale(null)).toBe("en");
    // Only primary language (navigator.languages[0]) decides; secondary Russian does not switch.
    expect(resolveSystemLocale(["en-GB", "ru-RU"])).toBe("en");
    // Unrelated 3-letter ISO tag starting with "ru" must not match.
    expect(resolveSystemLocale(["rup"])).toBe("en");

    expect(readBrowserSystemLanguages({ languages: ["de-DE", "ru-RU"], language: "ru-RU" })).toEqual(["de-DE"]);
    expect(readBrowserSystemLanguages({ languages: [], language: "ru-RU" })).toEqual(["ru-RU"]);
    expect(readBrowserSystemLanguages({ languages: [], language: "" })).toEqual([]);
  });

  it("explicit choice always wins over system language, while system resolves per device", async () => {
    expect(resolveLocale("en", ["ru-RU"])).toBe("en");
    expect(resolveLocale("ru", ["en-GB"])).toBe("ru");
    expect(resolveLocale("ru", ["de-DE"])).toBe("ru");
    expect(resolveLocale("system", ["ru-RU"])).toBe("ru");
    expect(resolveLocale("system", ["uk-UA"])).toBe("en");

    const loader = vi.fn(async () => ruDict);
    const detector = vi.fn(async () => ["ru-RU"]);

    // Explicit English ignores Russian OS and never downloads ru.json.
    expect(await initI18n("en", { loader, detectSystemLanguages: detector })).toBe("en");
    expect(detector).not.toHaveBeenCalled();
    expect(loader).not.toHaveBeenCalled();

    // System preference resolves to Russian on a Russian OS before mount.
    expect(await initI18n("system", { loader, detectSystemLanguages: detector })).toBe("ru");
    expect(detector).toHaveBeenCalledTimes(1);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(t("System", undefined, "locale")).toBe("Как в системе");
    expect(t("System")).toBe("Система");

    // Next load after OS language changes picks up the new language cleanly.
    const nextLoader = vi.fn(async () => ruDict);
    expect(await initI18n("system", { loader: nextLoader, detectSystemLanguages: () => ["de-DE"] })).toBe("en");
    expect(nextLoader).not.toHaveBeenCalled();
  });

  it("handles first start, old stored v1 values, and stores only the choice (never the resolved locale)", async () => {
    const map = new Map<string, string>();
    const storage = {
      getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
      setItem: (k: string, v: string) => { map.set(k, v); },
    };

    // First start: empty storage and unset config default to "system".
    expect(readCachedLocale(storage)).toBe(DEFAULT_LOCALE_PREFERENCE);
    expect(localeFromConfig({ ui: { memory_tab_enabled: true, mesh_tab_enabled: true } })).toBe("system");
    expect(normalizeLocalePreference(undefined)).toBe("system");
    expect(normalizeLocalePreference("fr")).toBe("system");

    // Old v1 stored explicit values ("ru" / "en") are preserved verbatim.
    map.set(LOCALE_STORAGE_KEY, "ru");
    expect(readCachedLocale(storage)).toBe("ru");
    expect(await initI18n({ storage, loader: async () => ruDict, detectSystemLanguages: () => ["en-GB"] })).toBe("ru");

    map.set(LOCALE_STORAGE_KEY, "en");
    expect(readCachedLocale(storage)).toBe("en");
    const enLoader = vi.fn(async () => ruDict);
    expect(await initI18n({ storage, loader: enLoader, detectSystemLanguages: () => ["ru-RU"] })).toBe("en");
    expect(enLoader).not.toHaveBeenCalled();

    // Selecting "system" stores "system" even when running on a Russian OS (never stores "ru").
    writeCachedLocale("system", storage);
    expect(map.get(LOCALE_STORAGE_KEY)).toBe("system");
    expect(await initI18n({ storage, loader: async () => ruDict, detectSystemLanguages: () => ["ru-RU"] })).toBe("ru");
    expect(map.get(LOCALE_STORAGE_KEY)).toBe("system");
  });

  it("supports non-persistent ?lang=en URL override for QA scripts and browser automation", async () => {
    const map = new Map<string, string>([[LOCALE_STORAGE_KEY, "ru"]]);
    const storage = { getItem: (k: string) => map.get(k) ?? null };
    const loader = vi.fn(async () => ruDict);

    expect(readUrlLocaleOverride("?lang=en")).toBe("en");
    expect(readUrlLocaleOverride("?foo=1&lang=RU")).toBe("ru");
    expect(readUrlLocaleOverride("?lang=system")).toBe("system");
    expect(readUrlLocaleOverride("?lang=de")).toBeNull();

    const loaded = await initI18n({
      storage,
      search: "?lang=en",
      loader,
      detectSystemLanguages: () => ["ru-RU"],
    });
    expect(loaded).toBe("en");
    expect(loader).not.toHaveBeenCalled();
    // Stored preference is never overwritten by the URL override.
    expect(map.get(LOCALE_STORAGE_KEY)).toBe("ru");
  });

  it("falls back to English within a short bound when get_system_locale rejects or never answers", async () => {
    const loader = vi.fn(async () => ruDict);

    const rejected = await initI18n("system", {
      loader,
      detectSystemLanguages: () => Promise.reject(new Error("native ipc closed")),
    });
    expect(rejected).toBe("en");
    expect(getLocale()).toBe("en");
    expect(loader).not.toHaveBeenCalled();

    vi.useFakeTimers();
    try {
      let settled: string | null = null;
      const pending = initI18n("system", {
        loader,
        detectSystemLanguages: () => new Promise<readonly string[]>(() => {}),
      }).then((result) => {
        settled = result;
        return result;
      });

      await vi.advanceTimersByTimeAsync(SYSTEM_LOCALE_TIMEOUT_MS - 1);
      expect(settled).toBeNull();

      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toBe("en");
      expect(getLocale()).toBe("en");
      expect(loader).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("syncLocaleFromConfig handles same, different, URL override, blocked cache, and single reload", async () => {
    const makeMemoryStorage = () => {
      const map = new Map<string, string>();
      return {
        map,
        storage: {
          getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
          setItem: (k: string, v: string) => { map.set(k, v); },
        },
      };
    };

    // 1. Same resolved language: no flush, no reload.
    {
      const { storage, map } = makeMemoryStorage();
      const flushDrafts = vi.fn(async () => {});
      const reload = vi.fn();
      const reloaded = await syncLocaleFromConfig("system", {
        storage,
        search: "",
        currentLocale: "en",
        detectSystemLanguages: () => ["en-GB"],
        flushDrafts,
        reload,
      });
      expect(reloaded).toBe(false);
      expect(map.get(LOCALE_STORAGE_KEY)).toBe("system");
      expect(flushDrafts).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    }

    // 2. Different resolved language (empty cache / phone): caches, flushes drafts, reloads once.
    {
      const { storage, map } = makeMemoryStorage();
      const order: string[] = [];
      const flushDrafts = vi.fn(async () => { order.push("flush"); });
      const reload = vi.fn(() => { order.push("reload"); });
      const first = await syncLocaleFromConfig("ru", {
        storage,
        search: "",
        currentLocale: "en",
        flushDrafts,
        reload,
      });
      // A second event before reload finishes must not reload twice.
      const second = await syncLocaleFromConfig("ru", {
        storage,
        search: "",
        currentLocale: "en",
        flushDrafts,
        reload,
      });
      expect(first).toBe(true);
      expect(second).toBe(false);
      expect(map.get(LOCALE_STORAGE_KEY)).toBe("ru");
      expect(order).toEqual(["flush", "reload"]);
    }

    // 2b. "system" resolves to THIS device's language, not another device's.
    resetLocaleReloadGuardForTest();
    {
      const { storage, map } = makeMemoryStorage();
      const reload = vi.fn();
      const reloaded = await syncLocaleFromConfig("system", {
        storage,
        search: "",
        currentLocale: "en",
        detectSystemLanguages: () => ["ru-RU"],
        flushDrafts: async () => {},
        reload,
      });
      expect(reloaded).toBe(true);
      expect(map.get(LOCALE_STORAGE_KEY)).toBe("system");
      expect(reload).toHaveBeenCalledTimes(1);
    }

    // 3. ?lang= override active: never reloads even when config differs.
    resetLocaleReloadGuardForTest();
    {
      const { storage } = makeMemoryStorage();
      const flushDrafts = vi.fn(async () => {});
      const reload = vi.fn();
      const reloaded = await syncLocaleFromConfig("ru", {
        storage,
        search: "?lang=en",
        currentLocale: "en",
        flushDrafts,
        reload,
      });
      expect(reloaded).toBe(false);
      expect(flushDrafts).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    }

    // 4. Cache not writable (blocked/private storage): never reloads, preventing a reload loop.
    resetLocaleReloadGuardForTest();
    {
      const blockedStorage = {
        getItem: () => null,
        setItem: () => { throw new Error("SecurityError: storage blocked"); },
      };
      const flushDrafts = vi.fn(async () => {});
      const reload = vi.fn();
      const reloaded = await syncLocaleFromConfig("ru", {
        storage: blockedStorage,
        search: "",
        currentLocale: "en",
        flushDrafts,
        reload,
      });
      expect(reloaded).toBe(false);
      expect(flushDrafts).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    }
  });

  it("bounds Russian dictionary loading at 3s, ignores a late resolution, and retries on next load", async () => {
    const manual = createManualClock();
    let resolveLate!: (dict: LocaleDictionary) => void;
    const slowLoader = vi.fn(() => new Promise<LocaleDictionary>((resolve) => { resolveLate = resolve; }));

    let settled: string | null = null;
    const pending = initI18n("ru", {
      loader: slowLoader,
      clock: manual.clock,
    }).then((result) => {
      settled = result;
      return result;
    });

    await Promise.resolve();
    manual.advanceBy(LOCALE_DICT_TIMEOUT_MS - 1);
    await Promise.resolve();
    expect(settled).toBeNull();

    manual.advanceBy(1);
    expect(await pending).toBe("en");
    expect(getLocale()).toBe("en");
    expect(t("Settings")).toBe("Settings");

    // Late arrival must NOT switch half of the already-mounted page.
    resolveLate(ruDict);
    await Promise.resolve();
    await Promise.resolve();
    expect(getLocale()).toBe("en");
    expect(t("Settings")).toBe("Settings");

    // Next load retries fresh and succeeds.
    const fastLoader = vi.fn(async () => ruDict);
    expect(await initI18n("ru", { loader: fastLoader, clock: manual.clock })).toBe("ru");
    expect(fastLoader).toHaveBeenCalledTimes(1);
    expect(getLocale()).toBe("ru");
    expect(t("Settings")).toBe("Настройки");
  });

  it("does not reload in a loop when Russian dictionary times out and config arrives with ru or system", async () => {
    const makeMemoryStorage = (initial?: string) => {
      const map = new Map<string, string>(initial ? [[LOCALE_STORAGE_KEY, initial]] : []);
      return {
        storage: {
          getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
          setItem: (k: string, v: string) => { map.set(k, v); },
        },
      };
    };

    // Case 1: explicit "ru" preference times out at 3s -> starts in English; config arrives with "ru" -> NO reload.
    {
      const manual = createManualClock();
      const { storage } = makeMemoryStorage("ru");
      const neverLoader = vi.fn(() => new Promise<LocaleDictionary>(() => {}));
      const pending = initI18n({ storage, loader: neverLoader, clock: manual.clock });
      await Promise.resolve();
      manual.advanceBy(LOCALE_DICT_TIMEOUT_MS);
      expect(await pending).toBe("en");
      expect(getLocale()).toBe("en");

      const flushDrafts = vi.fn(async () => {});
      const reload = vi.fn();
      const reloaded = await syncLocaleFromConfig("ru", {
        storage,
        search: "",
        flushDrafts,
        reload,
      });
      expect(reloaded).toBe(false);
      expect(flushDrafts).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    }

    // Case 2: "system" on a Russian device times out at 3s -> starts in English; config arrives with "system" -> NO reload.
    resetLocaleReloadGuardForTest();
    resetI18nStartupStateForTest();
    {
      const manual = createManualClock();
      const { storage } = makeMemoryStorage("system");
      let markLoaderStarted!: () => void;
      const loaderStarted = new Promise<void>((resolve) => { markLoaderStarted = resolve; });
      const neverLoader = vi.fn(() => {
        markLoaderStarted();
        return new Promise<LocaleDictionary>(() => {});
      });
      const pending = initI18n({
        storage,
        loader: neverLoader,
        detectSystemLanguages: () => ["ru-RU"],
        clock: manual.clock,
      });
      await loaderStarted;
      manual.advanceBy(LOCALE_DICT_TIMEOUT_MS);
      expect(await pending).toBe("en");
      expect(getLocale()).toBe("en");

      const flushDrafts = vi.fn(async () => {});
      const reload = vi.fn();
      const reloaded = await syncLocaleFromConfig("system", {
        storage,
        search: "",
        detectSystemLanguages: () => ["ru-RU"],
        flushDrafts,
        reload,
      });
      expect(reloaded).toBe(false);
      expect(flushDrafts).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    }
  });

  it("localizes relative times and number formatting in Russian and guards non-finite timestamps", () => {
    const base = 1_700_000_000_000;
    // English defaults remain exact.
    setLocaleRuntime("en", null);
    expect(formatAge(base - 12 * 60_000, base)).toBe("12m ago");
    expect(formatUntil(base + 5 * 60_000, base)).toBe("in 5m");
    expect(relativeTime(base - 120_000, base)).toBe("2m ago");
    expect(formatAge(Number.NaN, base)).toBe("");
    expect(formatSpan(Number.NaN)).toBe("");
    expect(formatCount(804_000)).toBe("804,000");
    expect(formatCompact(184_200)).toBe("184k");
    expect(formatExact(28_400)).toBe("28,400");

    // Russian localizes units, spacing, and compact suffixes.
    setLocaleRuntime("ru", ruDict);
    expect(formatAge(base - 10_000, base)).toBe("только что");
    expect(formatAge(base - 12 * 60_000, base)).toBe("12 мин назад");
    expect(formatUntil(base + 30_000, base)).toBe("через <1 мин");
    expect(formatUntil(base + 5 * 60_000, base)).toBe("через 5 мин");
    expect(formatDuration(3 * 60_000 + 10_000)).toBe("3 мин 10 с");
    expect(relativeTime(base - 120_000, base)).toBe("2 мин назад");
    expect(relativeTime(base + 3_600_000, base)).toBe("через 1 ч");
    expect(formatAge(Number.NaN, base)).toBe("");
    expect(formatCount(804_000).replace(/\s/g, " ")).toBe("804 000");
    expect(formatExact(28_400).replace(/\s/g, " ")).toBe("28 400");
    expect(formatCompact(184_200)).toBe("184 тыс.");
    expect(formatCompact(1_200_000)).toBe("1,2 млн");
    expect(t("Value", undefined, "verdict")).toBe("Оценка");
    expect(t("Dreams", undefined, "tab")).toBe("Обработка");
  });

  it("translates Curator suspension and fallback reasons by code in Russian while preserving dynamic details", () => {
    setLocaleRuntime("ru", ruDict);
    const now = 1_700_000_000_000;
    const baseOversight: PlanOversight = {
      mode: "curator",
      heartbeat_interval_ms: 30 * 60_000,
      next_at: null,
      last_round_at: null,
      fallback_reason: null,
      paused: false,
      paused_at: null,
      pause_reason: null,
    };

    expect(oversightLines({ ...baseOversight, suspended_reason: "not_approved", status_reason: "Plan is not approved yet" }, now))
      .toEqual([{ tone: "muted", text: "План ещё не утверждён" }]);
    expect(oversightSummary({ ...baseOversight, suspended_reason: "no_curator", status_reason: "Team has no Curator role" }, now))
      .toBe("В команде нет роли куратора");
    expect(oversightLines({ ...baseOversight, suspended_reason: "waiting_on_human", status_reason: "Waiting for your answer: \"Deploy?\" (Elgar)" }, now))
      .toEqual([{ tone: "muted", text: "Ожидание вашего ответа: \"Deploy?\" (Elgar)" }]);
    expect(oversightLines({ ...baseOversight, fallback_reason: "schedule create failed", status_reason: "Schedule could not be created: Team workspace absent" }, now))
      .toEqual([{ tone: "warning", text: "Куратор недоступен, работают напоминания: Не удалось создать расписание: Team workspace absent" }]);
    expect(oversightSummary({ ...baseOversight, fallback_reason: "orchestrator unbound", status_reason: "Orchestrator is not connected" }, now))
      .toBe("Резервные напоминания: Оркестратор не подключён");
    expect(oversightLines({ ...baseOversight, status_reason: "Schedule is being prepared" }, now))
      .toEqual([{ tone: "muted", text: "Расписание подготавливается" }]);
    expect(oversightLines({ ...baseOversight, fallback_reason: "opaque reason", next_at: now + 18 * 60_000 }, now)[0].text)
      .toBe("Куратор недоступен, работают напоминания: opaque reason");

    const tab: Tab = {
      id: "curator",
      title: "Curator",
      tab_type: "Terminal",
      pty_id: "pty",
      cwd: null,
      role_profile: "curator",
    };
    const attention = tabAttention(tab, "Idle", []);
    const baseLoop = { mode: "curator", next_at: null, running: null, suspended_reason: null, fallback_reason: null } as PlanControlLoop;
    expect(tabStatusMark(tab.title, curatorTabAttention(attention, {
      ...baseLoop,
      suspended_reason: "not_approved",
      status_reason: "Plan is not approved yet",
    }))?.label).toBe("Куратор приостановлен: План ещё не утверждён");
    expect(tabStatusMark(tab.title, curatorTabAttention(attention, {
      ...baseLoop,
      fallback_reason: "schedule_create_failed",
      status_reason: "Schedule could not be created: Team workspace absent",
    }))?.label).toBe("Куратор недоступен: Не удалось создать расписание: Team workspace absent");
    expect(tabStatusMark(tab.title, curatorTabAttention(attention, {
      ...baseLoop,
      status_reason: "Schedule is being prepared",
    }))?.label).toBe("Куратор не запланирован: Расписание подготавливается");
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
    expect(ruDict.strings["Workers"]).toBe("Исполнители");
    expect(ruDict.strings["Neighbors"]).toBe("Контакты");
    expect(ruDict.strings["Concierge"]).toBe("Персональный помощник");
    expect(ruDict.strings["Mesh"]).toBe("Mesh");
    expect(ruDict.strings["Spinal Cord"]).toBe("Помощник Spinal Cord");
    expect(ruDict.strings["Could not complete this operation."]).toBe("Не удалось выполнить эту операцию.");
    setLocaleRuntime("ru", ruDict);
    expect(describeError("opaque-unmatched-error", { operation: "loading logs" }).title).toBe("Не удалось загрузить журналы.");
    const generic = describeError("opaque-unmatched-error");
    expect(generic.title).toBe("Не удалось выполнить эту операцию.");
    expect(generic.raw).toBe("opaque-unmatched-error");
  });
});
