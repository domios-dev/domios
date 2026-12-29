import { readFileSync } from "node:fs";
import path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { NormalizedChatMessage } from "@codeterm/chat-core";
import { SentMessageBubble } from "../../packages/chat-ui/src/codeterm/SentMessageBubble";
import { recognize } from "../../packages/chat-ui/src/codeterm/recognize";
import { AgentRuntimeBanner } from "../components/Terminal/AgentRuntimeBanner";
import { ChatDeliveryState } from "../components/Terminal/ChatDeliveryState";
import {
  __setChatSendRepositoryForTest,
  addChatSend,
  forgetChatSendsInMemory,
  readChatSends,
} from "../components/Terminal/chatSendStore";
import { MemoryChatSendRepository } from "../components/Terminal/chatSendRepository.testSupport";
import { sendTrackedChatMessage } from "../components/Terminal/chatSendStatus";
import {
  MISSING_FOLDER_REFUSAL_CODE,
  ZERO_WRITE_REFUSAL_CODE,
} from "../components/Terminal/chatZeroWriteRefusal";
import { deliveryError, deliveryState, type DeliverySend } from "../components/Terminal/chatDeliveryModel";
import { chatLiveTailAriaLabel } from "../components/Terminal/chatLiveTailLabel";
import { plainPluginErrorReason } from "../components/Extensions/pluginUpdatesModel";
import { canStopJob, clearableJobs, jobStateLabel, mergeJobs, NO_JOBS_FILTER } from "../components/Jobs/jobsModel";
import { JobRow } from "../components/Jobs/JobRow";
import { cronMeta } from "../components/Jobs/jobRowModel";
import { ActivityLogRow } from "../components/Canvas/planView/ActivityLogRow";
import { milestoneKindLabel } from "../components/Canvas/planView/taskActivityModel";
import { GroupCloseConfirmDialog } from "../components/Sidebar/GroupCloseConfirmDialog";
import { MachineOption } from "../components/WebPeerPicker/WebPeerPicker";
import { CronRunHistory } from "../components/MeshPanel/CronDrawerSection/CronRunHistory";
import { paneStateModel } from "../components/shared/paneStateModel";
import { modelDefaultRows } from "../components/Settings/modelDefaultsModel";
import { ProviderCard } from "../components/AgentPicker/ProviderCard";
import { DestinationPicker } from "../components/shared/DestinationPicker";
import { limitHeadline, lockedView } from "../components/billing/freeLimitModel";
import { roleTiming } from "../lib/teamTemplates/startModel";
import { t } from "./index";
import { cronBlockInfo } from "../lib/chatBlocks/jobBlockState";
import { cloudHoursStatusKind } from "../lib/cloudMachines/usageModel";
import { previewFailureMessage } from "../lib/configureLocalPreviews";
import { describeError } from "../lib/describeError";
import { describeSchedule } from "../lib/formatters";
import { roleKindLabel } from "../lib/roleKind";
import { effortDisplayLabel } from "../lib/tabMetaLabel";
import { memoryKindLabel, MEMORY_KIND_LABELS } from "../components/MemoryPanel/nodeKind";
import { RoleBadge } from "../components/Sidebar/RoleBadge";
import { roleShieldLabel, roleShieldTestIdKey } from "../components/Sidebar/orchestrationSections";
import { composePlanReviewMessage } from "../components/Canvas/planView/planAskModel";
import { ThoughtLine } from "../../packages/chat-ui/src/toolcard/ThoughtLine";
import { BlueprintNodeDetails } from "../components/Automation/blueprint/NodeDetails";
import type { BlueprintBody, BlueprintGraphModel, BlueprintGraphNode } from "../components/Automation/blueprint/graphModel";
import { irNodeKind } from "../components/Automation/blueprint/kinds";
import type { BlueprintIrNode } from "../lib/blueprintApi";
import { __setInvokeForTest } from "../lib/bridge";
import type { CronJob } from "../lib/types";
import { DEFAULT_LOCALE, setLocaleRuntime, type LocaleDictionary } from "./index";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const RU_JSON_PATH = path.resolve(__dirname, "./locales/ru.json");
const ruDict = JSON.parse(readFileSync(RU_JSON_PATH, "utf8")) as LocaleDictionary;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  setLocaleRuntime("ru", ruDict);
  forgetChatSendsInMemory();
  __setChatSendRepositoryForTest(new MemoryChatSendRepository());
});

afterEach(() => {
  act(() => { root.unmount(); });
  container.remove();
  setLocaleRuntime(DEFAULT_LOCALE, null);
  forgetChatSendsInMemory();
});

describe("Russian-active behavior invariants (no translated strings treated as English)", () => {
  it("P2-1: AgentRuntimeBanner uses structured kind and maps unavailable runtime via describeRuntimeConnectionError", () => {
    const rawDetail = "provider_refused: internal stack frame 0xdeadbeef";
    act(() => {
      root.render(
        <AgentRuntimeBanner
          tabId="tab-1"
          state={{ state: "degraded", epoch: 1, reason: rawDetail }}
          onRetry={async () => {}}
        />,
      );
    });

    const notice = container.querySelector('[data-testid="runtime-chat-notice"]');
    expect(notice).not.toBeNull();
    // Must show the mapped connection error title, NOT leak raw opaque error text or generic fallback
    const heading = notice!.querySelector("strong, h2, h3, p")?.textContent ?? notice!.textContent ?? "";
    expect(heading).not.toContain("0xdeadbeef");
    expect(heading).not.toContain("provider_refused");
  });

  it("P2-2: describeError flags genericFallback so plainPluginErrorReason reaches the HTTP status branch in Russian", () => {
    const generic = describeError("opaque-unmatched-failure HTTP 503", { operation: "loading plugins" });
    expect(generic.genericFallback).toBe(true);

    const specific = describeError("SpawnFailed: missing binary", { operation: "starting this tab" });
    expect(specific.genericFallback).toBeUndefined();

    const reason = plainPluginErrorReason(
      new Error("upstream gateway error HTTP 503"),
      "loading plugins",
      "fallback",
    );
    expect(reason).toContain("503");
    expect(reason).not.toBe(generic.title);
  });

  it("P2-3: stored requestError stays language-neutral across locale switches while legacy stored rows still render", async () => {
    const tabId = "ru-send-tab";
    const zeroWritePayload = JSON.stringify({
      ok: false,
      error: { code: "plan_limit_locked", bytes_written: false, delivery_state: "refused", detail: "plan_limit_locked" },
    });

    addChatSend(tabId, { id: "b-1", correlationId: "tok-1", content: "hello", sentAtMs: 1000 });
    __setInvokeForTest(async () => {
      throw new Error(zeroWritePayload);
    });

    await expect(sendTrackedChatMessage(tabId, "tok-1", "hello")).rejects.toThrow();
    const [stored] = readChatSends(tabId);
    expect(deliveryState(stored)).toBe("failed");
    // Stored requestError and deliveryError must both stay language-neutral (not frozen translated sentences)
    expect(stored.requestError).toBeDefined();
    expect(/[А-Яа-яЁё]/.test(stored.requestError!)).toBe(false);
    expect(deliveryError(stored)).toBe(stored.requestError);

    const countNotSent = (text: string) =>
      (text.match(/Not sent|Не отправлено/gi) ?? []).length;
    const deliveryDialog = () => [...document.querySelectorAll('[role="dialog"]')].find(dialog => dialog.getAttribute("aria-label") === t("Delivery actions"));

    // Renders in Russian when locale is ru, with exactly one "not sent" statement
    act(() => {
      root.render(
        <>
          <ChatDeliveryState state={deliveryState(stored)} error={deliveryError(stored)} onRetry={() => {}} />
        </>,
      );
    });
    const ruStatus = container.querySelector('[role="status"]')?.getAttribute("aria-label") ?? "";
    act(() => container.querySelector<HTMLButtonElement>(".ct-delivery__trigger")!.click());
    expect(deliveryDialog()).toBeDefined();
    const ruNotice = deliveryDialog()!.textContent?.trim() ?? "";
    expect(ruStatus).not.toContain("{");
    expect(/[А-Яа-яЁё]/.test(ruStatus)).toBe(true);
    expect(/[А-Яа-яЁё]/.test(ruNotice)).toBe(true);
    expect(countNotSent(ruStatus)).toBe(1);
    expect(countNotSent(ruNotice)).toBe(1);

    // Switching back to English re-renders the SAME stored record in English (not stuck in Russian)
    setLocaleRuntime("en", null);
    act(() => {
      root.render(
        <>
          <ChatDeliveryState state={deliveryState(stored)} error={deliveryError(stored)} onRetry={() => {}} />
        </>,
      );
    });
    const enStatus = container.querySelector('[role="status"]')?.getAttribute("aria-label") ?? "";
    expect(deliveryDialog()).toBeDefined();
    const enNotice = deliveryDialog()!.textContent?.trim() ?? "";
    expect(enStatus).not.toBe(ruStatus);
    expect(/[А-Яа-яЁё]/.test(enStatus)).toBe(false);
    expect(countNotSent(enStatus)).toBe(1);
    expect(countNotSent(enNotice)).toBe(1);

    // missing_folder_refusal, zero_write_refusal, and rows stored by 1.25.0 show exactly one "not sent" in both languages
    const cases: DeliverySend[] = [
      { id: "m-1", correlationId: "c-m1", content: "x", sentAtMs: 1, requestFailed: true, requestError: MISSING_FOLDER_REFUSAL_CODE },
      { id: "z-1", correlationId: "c-z1", content: "x", sentAtMs: 2, requestFailed: true, requestError: ZERO_WRITE_REFUSAL_CODE },
      { id: "l-1", correlationId: "c-l1", content: "x", sentAtMs: 3, requestFailed: true, requestError: "Not sent — the folder of this chat is gone." },
      { id: "l-2", correlationId: "c-l2", content: "x", sentAtMs: 4, requestFailed: true, requestError: "Not sent — legacy detail" },
    ];
    for (const [locale, dict] of [["ru", ruDict], ["en", null]] as const) {
      setLocaleRuntime(locale, dict);
      for (const item of cases) {
        const err = deliveryError(item);
        expect(err).toBe(item.requestError);
        act(() => {
          root.render(
            <>
              <ChatDeliveryState state={deliveryState(item)} error={err} onRetry={() => {}} />
            </>,
          );
        });
        const statusText = container.querySelector('[role="status"]')?.getAttribute("aria-label") ?? "";
        const trigger = container.querySelector<HTMLButtonElement>(".ct-delivery__trigger")!;
        if (trigger.getAttribute("aria-expanded") !== "true") act(() => trigger.click());
        expect(deliveryDialog()).toBeDefined();
        const noticeText = deliveryDialog()!.textContent?.trim() ?? "";
        expect(countNotSent(statusText)).toBe(1);
        expect(countNotSent(noticeText)).toBe(1);
      }
    }
  });

  it("P2-4: SentMessageBubble preserves failed alert detail and interrupted status kind in Russian", () => {
    const inv = recognize('domios send "hello" --tab tab-1')!;
    expect(inv).not.toBeNull();

    // Failed send must keep error status AND render the alert detail
    act(() => {
      root.render(
        <SentMessageBubble
          inv={inv}
          result={JSON.stringify({ ok: false, error: { message: "target tab closed" } })}
          activityStatus="error"
        />,
      );
    });
    act(() => container.querySelector<HTMLButtonElement>("[data-message-menu-trigger]")!.click());
    const failedAlert = document.querySelector('[role="alert"]');
    expect(failedAlert?.textContent).toContain("target tab closed");
    expect(container.querySelector('[data-testid="chat-sent-to-card"]')?.getAttribute("data-tool-status")).toBe("error");

    // Interrupted send must keep interrupted card status (NOT become an error card)
    act(() => {
      root.render(
        <SentMessageBubble
          inv={inv}
          result={JSON.stringify({ delivery: "interrupted" })}
          activityStatus="interrupted"
        />,
      );
    });
    expect(container.querySelector('[data-testid="chat-sent-to-card"]')?.getAttribute("data-tool-status")).toBe("interrupted");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("P3-5/P3-6 & audit extras: live-tail aria label, running cron state, cloud hours exhausted, and preview offline work in Russian", () => {
    // Live-tail aria label translates whole phrase with no English gerund leftovers
    const readMsg: NormalizedChatMessage = {
      id: "t-read",
      type: "tool_call",
      content: "",
      toolKind: "read",
      toolTitle: "Read a.ts",
      toolInput: { command: "cat a.ts", commandActions: [{ type: "read", name: "a.ts", path: "src/a.ts" }] },
      toolStatus: "running",
    };
    const aria = chatLiveTailAriaLabel(readMsg);
    expect(aria).toContain("a.ts");
    expect(aria).not.toMatch(/\breading\b/i);
    expect(/[А-Яа-яЁё]/.test(aria)).toBe(true);

    // Running cron job stays active, stoppable, non-clearable, and state === "running" in Russian
    const runningCron: CronJob = {
      id: "c-1",
      name: "Nightly job",
      schedule: "0 4 * * *",
      prompt: "run",
      workspace_id: "ws-1",
      enabled: false,
      last_run: { status: "Running", started_at: Date.now() },
    } as unknown as CronJob;
    const merged = mergeJobs({ workspaceId: null, teamId: null }, [runningCron], []);
    expect(merged[0].active).toBe(true);
    expect(canStopJob(merged[0])).toBe(true);
    expect(clearableJobs(merged)).toHaveLength(0);
    expect(cronBlockInfo(runningCron).state).toBe("running");

    // Cloud hours exhausted uses structured kind in Russian
    expect(cloudHoursStatusKind(null, true)).toBe("exhausted");

    // Preview offline message translates in Russian
    const offlineMsg = previewFailureMessage(new Error("peer_unreachable"), "mesh:rog/tab-1", true);
    expect(/[А-Яа-яЁё]/.test(offlineMsg)).toBe(true);
  });

  it("P2 screens: relative schedules, memory kinds, roles, effort labels, ThoughtLine, SentMessageBubble, and Property 3 plan review", () => {
    // Jobs relative duration ("in 24h", "in 1h30m") translates in RU and stays EN in EN
    const ru24h = describeSchedule("in 24h");
    expect(/[А-Яа-яЁё]/.test(ru24h)).toBe(true);
    expect(ru24h).not.toMatch(/\bin\s+24h\b/i);
    const ru1h30 = describeSchedule("in 1h30m");
    expect(/[А-Яа-яЁё]/.test(ru1h30)).toBe(true);

    // Memory graph categories: all 11 known kinds translate in Russian
    for (const kind of Object.keys(MEMORY_KIND_LABELS)) {
      const label = memoryKindLabel(kind);
      expect(/[А-Яа-яЁё]/.test(label), `expected Russian for memory kind "${kind}", got "${label}"`).toBe(true);
    }

    // Roles: translated display, stable English testIdKey even when role_label repeats a built-in role
    const orchLabel = roleKindLabel({ role: "Manager", role_profile: "orchestrator" });
    expect(orchLabel).not.toBeNull();
    expect(/[А-Яа-яЁё]/.test(orchLabel!)).toBe(true);
    act(() => {
      root.render(<RoleBadge label={orchLabel!} testIdKey="Orchestrator" />);
    });
    const badge = container.querySelector('[data-testid="role-badge-orchestrator"]');
    expect(badge).not.toBeNull();
    expect(/[А-Яа-яЁё]/.test(badge!.textContent ?? "")).toBe(true);

    const curatorTab = { role: "Manager" as const, role_profile: "curator", role_label: "Curator" };
    const curatorLabel = roleShieldLabel(curatorTab);
    const curatorKey = roleShieldTestIdKey(curatorTab);
    expect(curatorLabel).not.toBeNull();
    expect(/[А-Яа-яЁё]/.test(curatorLabel!)).toBe(true);
    expect(curatorKey).toBe("curator");
    act(() => {
      root.render(<RoleBadge label={curatorLabel!} testIdKey={curatorKey} />);
    });
    const curatorBadge = container.querySelector('[data-testid="role-badge-curator"]');
    expect(curatorBadge).not.toBeNull();
    expect(/[А-Яа-яЁё]/.test(curatorBadge!.textContent ?? "")).toBe(true);

    // Effort suffix translates lowercase & title-case in RU; preserves fallback in EN
    const ruLow = effortDisplayLabel("low", { lowercase: true });
    expect(/[А-Яа-яЁё]/.test(ruLow ?? "")).toBe(true);
    const ruHigh = effortDisplayLabel("high");
    expect(/[А-Яа-яЁё]/.test(ruHigh ?? "")).toBe(true);

    // ThoughtLine defaults to Russian label while keeping persistence independent of locale
    act(() => {
      root.render(<ThoughtLine text="Checking file structure" />);
    });
    const thoughtLabel = container.querySelector(".ct-thought-label")?.textContent ?? "";
    expect(/[А-Яа-яЁё]/.test(thoughtLabel)).toBe(true);

    // SentMessageBubble translates "tab {id}" and "AgentPad payload: {path}" in Russian
    const sendInv = recognize('domios send --tab tab-42 --from-pad /tmp/msg.md')!;
    expect(sendInv).not.toBeNull();
    act(() => {
      root.render(<SentMessageBubble inv={sendInv} result={JSON.stringify({ ok: false, error: { message: "closed" } })} activityStatus="error" />);
    });
    const cardText = container.textContent ?? "";
    expect(/[А-Яа-яЁё]/.test(cardText)).toBe(true);
    expect(cardText).not.toContain("AgentPad payload:");

    // Property 3: agent-bound plan review message stays strictly English in Russian mode
    const reviewMsg = composePlanReviewMessage(
      {
        mode: "selection",
        planId: "pl-1",
        document: "plan",
        specId: null,
        sectionId: "sec-1",
        sectionTitle: "Architecture",
        quote: "example quote",
        source: { start: 0, end: 13 },
        rendered: { start: 0, end: 13 },
      },
      "request_change",
      "Needs detail",
      "rev-1",
    );
    expect(reviewMsg).toContain("Request change");
    expect(/[А-Яа-яЁё]/.test(reviewMsg)).toBe(false);

    // Final polish: Jobs run status + locale-aware history timestamp, workspace recovery sentence, default effort, free tokens, Memory dreaming
    const runMeta = cronMeta({
      id: "c-run",
      name: "Job",
      schedule: "in 24h",
      prompt: "run",
      workspace_id: "ws-1",
      enabled: true,
      last_run: { run_id: "r1", started_at: 1, finished_at: null, status: "Running", tab_id: null },
    } as unknown as CronJob);
    expect(/[А-Яа-яЁё]/.test(runMeta)).toBe(true);
    expect(runMeta).not.toMatch(/\bRunning\b/);

    const cancelMeta = cronMeta({
      id: "c-can",
      name: "Job",
      schedule: "in 24h",
      prompt: "run",
      workspace_id: "ws-1",
      enabled: true,
      last_run: { run_id: "r2", started_at: 1, finished_at: 2, status: "Cancelled", tab_id: null },
    } as unknown as CronJob);
    expect(cancelMeta).not.toMatch(/\bCancelled\b/);

    act(() => {
      root.render(
        <CronRunHistory
          runs={[{ run_id: "r3", status: "Success", started_at: Date.UTC(2026, 11, 25, 4, 41, 26), finished_at: Date.UTC(2026, 11, 25, 4, 41, 40), tab_id: null }]}
          allowed
          onOpen={() => {}}
        />,
      );
    });
    const timeText = container.querySelector("time")?.textContent ?? "";
    expect(timeText).not.toMatch(/\bDec\b|\bAM\b|\bPM\b/);

    const recovery = paneStateModel("workspace_cwd_missing", { scope: "workspace" });
    expect(/[А-Яа-яЁё]/.test(recovery.sentence)).toBe(true);
    expect(recovery.sentence).not.toContain("Choose a folder");

    const ruDefaultEffort = effortDisplayLabel("default", { lowercase: true });
    expect(/[А-Яа-яЁё]/.test(ruDefaultEffort ?? "")).toBe(true);

    const memRows = modelDefaultRows({
      agents: {},
      memory: { dreaming_model: "claude-sonnet-4-6", dreaming_agent: "claude" },
    } as never);
    const dreamingSubject = memRows.find((r) => r.key === "memory.dreaming_model")?.subject;
    expect(dreamingSubject).toBeDefined();
    expect(/[А-Яа-яЁё]/.test(t(dreamingSubject!))).toBe(true);

    act(() => {
      root.render(
        <ProviderCard
          provider={{ id: "opencode", display_name: "OpenCode", badge: "free tokens", availability: "available" } as never}
          selected={false}
          onSelect={() => {}}
        />,
      );
    });
    const badgeEl = container.querySelector(".agent-provider-card-badge")?.textContent ?? "";
    expect(/[А-Яа-яЁё]/.test(badgeEl)).toBe(true);
    expect(badgeEl).not.toBe("free tokens");
  });

  it("compared-in-code operations, billing limits, schedule ranges, and context splits work in Russian", () => {
    // Raw English operation strings still match describeError branches in Russian mode
    const sleepConflict = describeError({ code: "lifecycle_conflict" }, { operation: "putting this tab to sleep" });
    expect(sleepConflict.genericFallback).toBeUndefined();
    expect(/[А-Яа-яЁё]/.test(sleepConflict.title)).toBe(true);

    const switchErr = describeError("provider_switch_unavailable: Provider not installed: opaque", { operation: "switching providers" });
    expect(switchErr.genericFallback).toBeUndefined();

    // Billing limit headline and lockedView have no leftover English nouns in Russian
    const tabsLimit = limitHeadline("agent.tabs", 5);
    expect(/[А-Яа-яЁё]/.test(tabsLimit)).toBe(true);
    expect(tabsLimit).not.toContain("tabs running at once");
    for (const key of ["workspaces", "teams", "agent.tabs"] as const) {
      const view = lockedView(key, { locked: true });
      expect(view.locked).toBe(true);
      if (view.locked) {
        expect(/[А-Яа-яЁё]/.test(view.label)).toBe(true);
        expect(view.label).not.toMatch(/\b(Workspace|Team|Tab)\b/);
      }
    }

    // Team template schedule ranges translate cleanly without English "to" / "min" / "h"
    const rangeMin = roleTiming({ schedule: "5m..15m" });
    expect(rangeMin).toContain("от 5 до 15 мин");
    expect(rangeMin).not.toMatch(/\bto\b|\bmin\b/);
    const rangeMixed = roleTiming({ schedule: "45m..2h" });
    expect(rangeMixed).not.toMatch(/\bto\b|\bmin\b|\bh\b/);

    // Context splits resolve to distinct senses in Russian
    expect(t("General")).toBe("Общие");
    expect(t("General", undefined, "agent")).toBe("Главный агент");
    expect(t("General", undefined, "workspace")).toBe("Главное пространство");
    expect(t("View")).toBe("Вид");
    expect(t("View", undefined, "action")).toBe("Открыть");
    expect(t("About")).toBe("О программе");
    expect(t("About", undefined, "plugin")).toBe("О плагине");
    expect(t("Previous plans")).toBe("Предыдущие планы");
    expect(t("Previous plans", undefined, "billing")).toBe("Предыдущие тарифы");
    expect(t("More")).toBe("Ещё");
    expect(t("More", undefined, "scale")).toBe("Больше");
    expect(t("Inspect")).toBe("Просмотр");
    expect(t("Inspect", undefined, "action")).toBe("Проверить");
  });

  it("DestinationPicker opens cleanly for general, workspace, and team kinds in Russian without crashing", () => {
    act(() => {
      root.render(
        <DestinationPicker
          value={{ kind: "general" }}
          onChange={() => {}}
          workspaces={[{ id: "ws-general", name: "General", protected: true }]}
          teams={[]}
        />,
      );
    });

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-haspopup="dialog"]');
    expect(trigger).not.toBeNull();
    expect(trigger!.textContent).toContain("Главное пространство");
    expect(trigger!.textContent).not.toContain("Общие");

    act(() => { trigger!.click(); });
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();

    const generalTab = dialog!.querySelector<HTMLButtonElement>('[role="tab"][data-value="general"]');
    const workspaceTab = dialog!.querySelector<HTMLButtonElement>('[role="tab"][data-value="workspace"]');
    const teamTab = dialog!.querySelector<HTMLButtonElement>('[role="tab"][data-value="team"]');
    expect(generalTab?.textContent).toBe("Главное пространство");
    expect(dialog!.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Главное пространство");

    // Switch to workspace kind (exercises search input, listbox aria-label, and empty-state caption)
    act(() => { workspaceTab!.click(); });
    expect(dialog!.querySelector('input[type="search"]')).not.toBeNull();
    expect(dialog!.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Рабочие пространства");
    expect(/[А-Яа-яЁё]/.test(dialog!.querySelector(".ct-menu-caption")?.textContent ?? "")).toBe(true);

    // Switch to team kind
    act(() => { teamTab!.click(); });
    expect(dialog!.querySelector('input[type="search"]')).not.toBeNull();
    expect(dialog!.querySelector('[role="listbox"]')?.getAttribute("aria-label")).toBe("Команды");
    expect(/[А-Яа-яЁё]/.test(dialog!.querySelector(".ct-menu-caption")?.textContent ?? "")).toBe(true);
  });

  it("Jobs cron states show Russian labels with the exact English dot classes, plus ActivityLogRow, MachineOption, and CloseConfirmDialog data-kind invariants", () => {
    const enabledCron = {
      id: "c-en", name: "Scheduled", schedule: "0 4 * * *", task: "run", workspace_id: "ws-1", enabled: true, last_run: null,
    } as unknown as CronJob;
    const runningCron = {
      id: "c-run", name: "Running", schedule: "0 4 * * *", task: "run", workspace_id: "ws-1", enabled: false,
      last_run: { run_id: "r1", status: "Running", started_at: 1, finished_at: null, tab_id: null },
    } as unknown as CronJob;
    const pausedCron = {
      id: "c-off", name: "Paused", schedule: "0 4 * * *", task: "run", workspace_id: "ws-1", enabled: false, last_run: null,
    } as unknown as CronJob;

    const renderDots = (locale: "en" | "ru") => {
      setLocaleRuntime(locale, locale === "ru" ? ruDict : null);
      const merged = mergeJobs(NO_JOBS_FILTER, [enabledCron, runningCron, pausedCron], []);
      const byId = new Map(merged.map((job) => [job.kind === "cron" ? job.cron.id : "", job]));
      const out: Record<string, { state: string; label: string; dotClass: string }> = {};
      for (const id of ["c-en", "c-run", "c-off"]) {
        const job = byId.get(id)!;
        const label = jobStateLabel(job.state);
        act(() => {
          root.render(
            <ul>
              <JobRow jobKey={id} icon={null} name={job.title} meta="meta" type="Cron" tone="cron" state={label} stateCode={job.state} actionItems={[]} onOpen={() => {}} onTriggerRef={() => {}} error={null} />
            </ul>,
          );
        });
        const dot = container.querySelector<HTMLSpanElement>("span.rounded-full");
        out[id] = { state: job.state, label, dotClass: dot?.className ?? "" };
      }
      return out;
    };

    const en = renderDots("en");
    const ru = renderDots("ru");

    expect(en["c-en"].label).toBe("scheduled");
    expect(en["c-run"].label).toBe("running");
    expect(en["c-off"].label).toBe("stopped");
    expect(ru["c-en"].label).toBe("запланировано");
    expect(ru["c-run"].label).toBe("выполняется");
    expect(ru["c-off"].label).toBe("остановлено");
    // Exact same dot colour class in Russian as in English (scheduled=green, running=green, stopped=grey)
    expect(ru["c-en"].dotClass).toBe(en["c-en"].dotClass);
    expect(ru["c-en"].dotClass).toContain("bg-[var(--ct-green)]");
    expect(ru["c-run"].dotClass).toBe(en["c-run"].dotClass);
    expect(ru["c-run"].dotClass).toContain("bg-[var(--ct-green)]");
    expect(ru["c-off"].dotClass).toBe(en["c-off"].dotClass);
    expect(ru["c-off"].dotClass).toContain("bg-[var(--ct-muted)]");

    // ActivityLogRow formats worker reports with Markdown & stripped prefix in Russian via rawKind
    const reportText = "In Review: ## Changes\n\nNo source changes.\n\n- Kept **formatting**";
    act(() => {
      root.render(
        <ActivityLogRow
          kind={milestoneKindLabel("worker_report")}
          rawKind="worker_report"
          age="сейчас"
          text={reportText}
        />,
      );
    });
    expect(container.querySelector(".ct-activity-row__text")?.textContent).toBe("No source changes.");
    act(() => { container.querySelector<HTMLButtonElement>("button")!.click(); });
    expect(container.querySelector(".ct-activity-row__full strong")?.textContent).toBe("formatting");

    // MachineOption stays ready when online=true and status is Russian "в сети" (ready omitted)
    act(() => {
      root.render(
        <MachineOption
          name="ROG"
          status={t("online")}
          working={0}
          online={true}
          selected={false}
          viewer={{ background: "#111111", foreground: "#eeeeee" } as never}
          onSelect={() => {}}
        />,
      );
    });
    expect(container.querySelector(".ct-machine-option__dot")?.getAttribute("data-online")).toBe("true");

    // GroupCloseConfirmDialog keeps stable English data-kind while displaying Russian role labels
    act(() => {
      root.render(
        <GroupCloseConfirmDialog
          mode="team"
          orchestratorTitle="Elgar"
          members={[
            { tabId: "t1", title: "Elgar", role: "Manager", roleProfile: "orchestrator" },
            { tabId: "t2", title: "Lingua", role: "Worker", roleProfile: "worker" },
          ]}
          onConfirm={() => {}}
          onCancel={() => {}}
        />,
      );
    });
    const dialogRoot = document.body.querySelector('[role="dialog"]') ?? container;
    const orchRow = dialogRoot.querySelector('[data-kind="Orchestrator"]');
    const workerRow = dialogRoot.querySelector('[data-kind="Worker"]');
    expect(orchRow).not.toBeNull();
    expect(workerRow).not.toBeNull();
    expect(orchRow!.textContent).toContain("Оркестратор");
    expect(workerRow!.textContent).toContain("Исполнитель");
  });

  it("BlueprintNodeDetails chooses Command vs Code heading from raw node definition in Russian", () => {
    const makeNode = (definition: BlueprintIrNode, body: BlueprintBody): BlueprintGraphNode => {
      const kind = irNodeKind(definition, false);
      return {
        key: definition.id,
        id: definition.id,
        type: kind.type,
        icon: kind.icon,
        kindLabel: kind.label,
        title: definition.id,
        body,
        inputs: [],
        outputs: [],
        callPath: [],
        scope: "[]",
        definition,
        routes: [],
        evidence: null,
      };
    };

    const commandNode = makeNode(
      { id: "run_cmd", run: "echo hi" },
      { kind: "code", text: "echo hi", language: "shell" },
    );
    const probeNode = makeNode(
      { id: "run_probe", uses: "probe", with: { command: { lit: "echo ready" } } },
      { kind: "code", text: "echo ready", language: "shell" },
    );
    const codeNode = makeNode(
      { id: "run_code", code: { lang: "ts", src: "return 1;" } },
      { kind: "code", text: "return 1;", language: "ts" },
    );
    expect(commandNode.kindLabel).toBe("Команда");
    expect(probeNode.kindLabel).toBe("Проверка");
    expect(codeNode.kindLabel).toBe("TypeScript");

    const model: BlueprintGraphModel = {
      nodes: [commandNode, probeNode, codeNode],
      wires: [],
      scopes: [],
      mode: "definition",
    };

    const renderHeading = (node: BlueprintGraphNode) => {
      act(() => {
        root.render(
          <BlueprintNodeDetails node={node} model={model} expanded={false} onExpand={() => {}} onClose={() => {}} />,
        );
      });
      return [...container.querySelectorAll("section > h4")].map((heading) => heading.textContent);
    };

    expect(renderHeading(commandNode)).toContain("Команда");
    expect(renderHeading(commandNode)).not.toContain("Код");
    expect(renderHeading(probeNode)).toContain("Команда");
    expect(renderHeading(probeNode)).not.toContain("Код");
    expect(renderHeading(codeNode)).toContain("Код");
    expect(renderHeading(codeNode)).not.toContain("Команда");
  });
});
