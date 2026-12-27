import { DropdownSelect } from "../shared/DropdownMenu";
import { useSettingsNavigation, type SettingsRoute as Route } from "../../hooks/useSettingsNavigation";
import { nativeBridge } from "../../lib/nativeBridge";
import { useState, useEffect, useLayoutEffect, useCallback, useContext, useRef } from "react";
import { invoke } from "../../lib/bridge";
import { pushBackDismissal } from "../../lib/backDismissal";
import type { AppConfig } from "../../lib/types";
import { useMuxSelector } from "../../store/multiplexer/hooks";
import { HYDRATED_GENERATION } from "../../store/multiplexer/initialState";
import type { ExtendedState } from "../../store/multiplexer/tree";
import {
  ChevronRight,
  Globe,
  Network,
  Palette,
  MousePointer,
  Power,
  Keyboard,
} from "lucide-react";
import {
  LOCALE_LABELS,
  LOCALE_PREFERENCES,
  applyLocaleChange,
  formatNumber,
  localeFromConfig,
  t,
  type LocalePreference,
} from "../../i18n";
import { BackPill } from "../shared/BackPill";
import { InlineErrorNotice } from "../shared/ErrorNotice";
import { Loader } from "../shared/Loader";

import { RemoteLocalOnlyNotice, SettingsCard, SettingsPage, SettingsPill, Toggle } from "./shared";
import { useSettingsConfig, useSettingsRemoteTarget } from "./useSettingsTarget";
import { KeybindGroup } from "./KeybindGroup";
import { REMOVABLE_APP_SHORTCUTS } from "../../lib/appShortcuts";
import { globalHotkeyNoticeForState, useGlobalHotkeyState, useRecordingHotkeyState } from "../../lib/screenshot/globalHotkeyStatus";
import { readHideDomiosPreference, writeHideDomiosPreference } from "../../lib/screenshot/captureModel";
import { AboutPage } from "./AboutPage";
import { ShellDiagnosticsBanner } from "./ShellDiagnosticsBanner";
import { AgentsOverview, AgentProviderScreen } from "./AgentsTab";
import { ShellProfilesCard } from "./ShellProfilesCard";
import { AppsFolderCard } from "./AppsFolderCard";
import { BrowserUploadFolders } from "./BrowserUploadFolders";
import { BrowserChoiceCard } from "./BrowserChoiceCard";
import { EmbedderCard } from "./embedder/EmbedderCard";
import { GeneralAgentCard } from "./GeneralAgentCard";
import { NotificationsOverview } from "./NotificationsTab";
import { MessengersCard } from "./MessengersCard";
import { SettingsCardAnchor } from "./SettingsCardAnchor";
import { AppearanceLabUndo } from "./AppearanceLabUndo";
import { QuickWallpaper } from "./QuickWallpaper";
import { TerminalFontPicker } from "./TerminalFontPicker";
import { appearanceError, switchAppearanceTheme } from "../../lib/appearanceClient";
import { presetThemeName } from "../../lib/machineIdentity";
import { MachineAppearanceContext } from "../../lib/useMachineAppearance";
import { AccountTab } from "./AccountTab";
import { MeshSettings } from "./MeshSettings";
import { AnalyticsToggle } from "./AnalyticsToggle";
import { SecretsTab } from "./SecretsTab";
import { LogsTab } from "./LogsTab";
import { JobsView } from "../Jobs/JobsView";
import { jobsEntryFilter } from "../Jobs/jobsLayout";
import { HelpPanel } from "../../help/HelpPanel";
import type { GuideRequest } from "../../help/guideNavigation";
import {
  SECTION_ICONS,
  SETTINGS_SECTIONS,
  sectionTitle,
  settingsRouteForHelpTarget,
  type SettingsLinkId,
} from "./sections";

interface SettingsPanelProps {
  config: AppConfig;
  onUpdateConfig: (config: AppConfig) => Promise<void>;
  onClose: () => void;
  generalChat?: import("../../help/AskButton").GuideChatTarget;
  initialSection?: SettingsLinkId;
  guideRequest?: GuideRequest;
  onOpenAppearance?: (showWallpaper?: boolean) => void;
  focusAppearance?: boolean;
  restoreNavigation?: boolean;
}

const selectWorkspaces = (state: ExtendedState) => state.workspaces;
const selectTabs = (state: ExtendedState) => state.tabs;
const selectTeams = (state: ExtendedState) => state.teams;
const selectNavigationReady = (state: ExtendedState) => state.generation > HYDRATED_GENERATION;

function MachineJobsView({ onClose, remotePeerId }: { onClose: () => void; remotePeerId?: string }) {
  const workspaces = useMuxSelector(selectWorkspaces);
  const tabs = useMuxSelector(selectTabs);
  const teams = useMuxSelector(selectTeams);
  const ready = useMuxSelector(selectNavigationReady);
  return ready ? (
    <JobsView
      key={remotePeerId ?? "local"}
      workspaces={workspaces}
      teams={teams}
      tabs={tabs}
      initialFilter={jobsEntryFilter({ kind: "machine" })}
      initialMachineId={remotePeerId}
      onClose={onClose}
    />
  ) : <Loader label={t("Reading jobs…")} />;
}

/** Names the settings dialog from its live header — one panel is mounted at a time. */
const SETTINGS_TITLE_ID = "codeterm-settings-title";

function routeTitle(route: Route): string {
  if (route.kind === "section") return sectionTitle(route.id);
  if (route.kind === "appearance-lab") return t("Appearance Lab");
  return route.kind === "agent-provider" ? t("Harness") : t("Settings");
}

export function SettingsPanel({
  config,
  onUpdateConfig,
  onClose,
  generalChat,
  initialSection,
  guideRequest,
  onOpenAppearance,
  focusAppearance,
  restoreNavigation,
}: SettingsPanelProps) {
  const [stack, setStack] = useSettingsNavigation(initialSection, guideRequest, restoreNavigation);
  const top = stack[stack.length - 1];
  const parent = stack[stack.length - 2];
  const push = useCallback((r: Route) => setStack((s) => [...s, r]), [setStack]);
  const pop = useCallback(
    () => setStack((s) => (s.length > 1 ? s.slice(0, -1) : s)),
    [setStack],
  );
  const back = parent ? pop : onClose;
  const body = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (top.kind === "appearance-lab") onOpenAppearance?.(top.showOwn);
  }, [top, onOpenAppearance]);
  useEffect(() => pushBackDismissal(back), [back, top]);

  // Settings is a full-view modal — Esc closes it (matching the close button).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const globalHotkeyState = useGlobalHotkeyState();
  const screenshotHotkeyNotice = globalHotkeyNoticeForState(globalHotkeyState);
  const recordingHotkeyNotice = globalHotkeyNoticeForState(useRecordingHotkeyState());
  const remoteTarget = useSettingsRemoteTarget();
  const settingsConfig = useSettingsConfig(config, onUpdateConfig, remoteTarget);
  const activeConfig = settingsConfig.config;
  const activeUpdateConfig = settingsConfig.onUpdateConfig;

  const [draft, setDraft] = useState({ config: activeConfig, save: activeUpdateConfig });
  const [saveError, setSaveError] = useState<unknown>(null);
  const localConfig = draft.save === activeUpdateConfig ? draft.config : activeConfig;
  const draftRef = useRef(draft);
  draftRef.current = draft.save === activeUpdateConfig ? draft : { config: activeConfig, save: activeUpdateConfig };
  const activeConfigRef = useRef(activeConfig);
  activeConfigRef.current = activeConfig;
  const draftVersionRef = useRef(0);
  const writeVersionRef = useRef(0);
  const [themes, setThemes] = useState<string[]>([]);
  const machineAppearance = useContext(MachineAppearanceContext);
  const theme = machineAppearance?.appearance.theme ?? localConfig.theme;
  const [themeError, setThemeError] = useState("");
  const [themeBusy, setThemeBusy] = useState(false);
  const [languageBusy, setLanguageBusy] = useState(false);
  const [themesDir, setThemesDir] = useState<string>("");
  const [autostartEnabled, setAutostartEnabled] = useState<boolean | null>(null);
  const [hideDomiosOnScreenshot, setHideDomiosOnScreenshot] = useState<boolean>(() => readHideDomiosPreference());
  const selectedLanguage = localeFromConfig(localConfig);

  const chooseLanguage = useCallback(async (nextPreference: LocalePreference) => {
    if (languageBusy || nextPreference === selectedLanguage || remoteTarget) return;
    setLanguageBusy(true);
    setSaveError(null);
    try {
      const previous = draftRef.current.config;
      const next: AppConfig = {
        ...previous,
        ui: { ...previous.ui, language: nextPreference },
      };
      await applyLocaleChange(nextPreference, () => activeUpdateConfig(next));
    } catch (failure) {
      setSaveError(failure);
      setLanguageBusy(false);
    }
  }, [activeUpdateConfig, languageBusy, remoteTarget, selectedLanguage]);

  const builtinThemes = ["github-dark", "dracula", "catppuccin-mocha", "one-dark", "nord", "github-light", "solarized-light", "pip-boy"];
  const appearancePeerId = machineAppearance?.peerId ?? remoteTarget?.id;
  const themeIds = appearancePeerId ? builtinThemes : themes;
  const selectedThemeId = themeIds.find(name => presetThemeName(name) === theme.name) ?? theme.name;
  const chooseTheme = async (name: string) => {
    if (themeBusy) return;
    setThemeError("");
    setThemeBusy(true);
    try {
      const peer = appearancePeerId;
      await switchAppearanceTheme({ machine: peer ?? "local", peer }, { kind: "settings", name });
    } catch (failure) {
      setThemeError(appearanceError(failure));
    } finally {
      setThemeBusy(false);
    }
  };

  const refreshThemes = useCallback(() => {
    invoke<string[]>("list_themes").then(setThemes).catch(() => setThemes(builtinThemes));
  }, []);

  useEffect(() => {
    draftVersionRef.current++;
    setDraft({ config: activeConfig, save: activeUpdateConfig });
  }, [activeConfig, activeUpdateConfig]);

  useEffect(() => {
    writeVersionRef.current++;
    setSaveError(null);
  }, [activeUpdateConfig]);

  useEffect(() => {
    refreshThemes();
    invoke<string>("get_themes_dir").then(setThemesDir).catch(() => {});
    nativeBridge.autostart?.get()
      .then(setAutostartEnabled)
      .catch(() => setAutostartEnabled(false));
  }, []);

  const handleAutostartToggle = useCallback(async (v: boolean) => {
    setAutostartEnabled(v);
    try {
      await nativeBridge.autostart?.set(v);
    } catch (e) {
      console.error("set_autostart_enabled failed", e);
      // Re-read actual state so the toggle reflects truth on failure.
      nativeBridge.autostart?.get()
        .then(setAutostartEnabled)
        .catch(() => {});
    }
  }, []);

  const saveDraft = useCallback((next: AppConfig) => {
    if (draftRef.current.save !== activeUpdateConfig) return;
    const draftVersion = ++draftVersionRef.current;
    const writeVersion = ++writeVersionRef.current;
    const updated = { config: next, save: activeUpdateConfig };
    draftRef.current = updated;
    setDraft(updated);
    setSaveError(null);
    void activeUpdateConfig(next).catch((failure: unknown) => {
      if (draftRef.current.save !== activeUpdateConfig || writeVersion !== writeVersionRef.current) return;
      if (draftVersion === draftVersionRef.current) {
        const authoritative = { config: activeConfigRef.current, save: activeUpdateConfig };
        draftRef.current = authoritative;
        setDraft(authoritative);
      }
      setSaveError(failure);
    });
  }, [activeUpdateConfig]);

  const update = useCallback(
    <K extends keyof AppConfig>(section: K, patch: Partial<AppConfig[K]>) => {
      const previous = draftRef.current.config;
      saveDraft({ ...previous, [section]: Object.assign({}, previous[section], patch) });
    },
    [saveDraft],
  );

  const switchGeneralProvider = useCallback(async (provider: string) => {
    const previous = draftRef.current.config;
    const next = { ...previous, general_agent: { ...previous.general_agent, agent_provider: provider } };
    const draftVersion = ++draftVersionRef.current;
    writeVersionRef.current++;
    setSaveError(null);
    await activeUpdateConfig(next);
    if (draftRef.current.save === activeUpdateConfig && draftVersion === draftVersionRef.current) {
      const updated = { config: next, save: activeUpdateConfig };
      draftRef.current = updated;
      setDraft(updated);
    }
    if (next.general_agent.enabled !== false) {
      await invoke("restart_general_agent", remoteTarget ? { peerId: remoteTarget.id } : undefined);
    }
  }, [activeUpdateConfig, remoteTarget]);

  const headerTitle = routeTitle(top);
  const jobsPage = top.kind === "section" && top.id === "jobs";
  const appearancePage = top.kind === "appearance-lab";
  const needsRemoteConfig = Boolean(remoteTarget) && (
    top.kind === "agent-provider"
    || (top.kind === "section" && (top.id === "general" || top.id === "notifications" || top.id === "agents" || top.id === "about"))
  );
  const remoteConfigBlocked = needsRemoteConfig && !settingsConfig.ready;

  return (
    <div
      role="dialog"
      aria-modal="true"
      data-shows-tab
      aria-labelledby={SETTINGS_TITLE_ID}
      // Clip, not hidden: a clipping box is no scroll container, so no scrollIntoView inside can shift the layer.
      className="absolute inset-0 flex flex-col overflow-clip bg-[var(--ct-bg)]"
      data-testid="settings-panel"
    >
      <div className="absolute inset-0 flex flex-col pt-[var(--ct-safe-top,0px)] pb-[var(--ct-safe-bottom,0px)]">
        {jobsPage ? (
          <h2 id={SETTINGS_TITLE_ID} className="sr-only" data-testid="settings-header-title">{headerTitle}</h2>
        ) : (
          <div className="ct-jobs-header ct-settings-head">
            {parent
              ? <BackPill label={routeTitle(parent)} onBack={back} testId="settings-back" />
              : <BackPill ariaLabel={t("Close settings")} onBack={back} testId="settings-close" />}
            <h2 id={SETTINGS_TITLE_ID} className="ct-settings-head__title" data-testid="settings-header-title">
              {headerTitle}
            </h2>
            {remoteTarget && (
              <span className="ml-auto" data-testid="settings-remote-target">
                <SettingsPill tone="accent">{remoteTarget.name}</SettingsPill>
              </span>
            )}
          </div>
        )}

        {/* Body */}
        <div className="flex flex-1 min-h-0 relative z-10">
          <div ref={body} className="flex-1 overflow-y-auto px-5 py-5" data-testid="settings-body">
            {saveError != null && !jobsPage && !remoteConfigBlocked && (
              <div className="mb-4 max-w-[720px] mx-auto" data-testid="settings-save-error">
                <InlineErrorNotice
                  error={saveError}
                  operation={remoteTarget ? "saving settings for {machine}" : "saving settings"}
                  operationParams={remoteTarget ? { machine: remoteTarget.name } : undefined}
                  blocking
                />
              </div>
            )}
            {top.kind === "root" && (
              <div role="navigation" aria-label="Settings sections" className="ct-settings-nav">
                {SETTINGS_SECTIONS.map((s) => {
                  const Icon = SECTION_ICONS[s.id];
                  return (
                    <button
                      key={s.id}
                      type="button"
                      data-testid={`settings-section-${s.id}`}
                      onClick={() => push({ kind: "section", id: s.id })}
                      className="ct-card ct-settings-nav__item"
                    >
                      <span className="ct-settings-card__icon" aria-hidden="true"><Icon size={16} strokeWidth={2} /></span>
                      <span className="flex min-w-0 flex-col gap-0.5">
                        <span className="ct-settings-nav__label">{t(s.label)}</span>
                        <span className="ct-settings-nav__desc">{t(s.desc)}</span>
                      </span>
                      <ChevronRight size={14} aria-hidden="true" className="ct-settings-nav__chevron" />
                    </button>
                  );
                })}
              </div>
            )}

            {top.kind === "section" && top.id === "account" && <AccountTab focusCard={top.card} />}
            {top.kind === "section" && top.id === "mesh" && (
              remoteTarget ? (
                <SettingsPage pageId="mesh" title={t("Mesh")}>
                  <SettingsCard
                    icon={<Network size={16} />}
                    title={t("My machines")}
                    description={t("Machines signed in to your Domios account connect automatically when both are online.")}
                  >
                    <RemoteLocalOnlyNotice
                      machineName={remoteTarget.name}
                      subject={t("Mesh pairing and machine enrollment")}
                    />
                  </SettingsCard>
                </SettingsPage>
              ) : <MeshSettings />
            )}
            {appearancePage && <Loader label={t("Opening Appearance Lab…")} />}

            {remoteConfigBlocked && remoteTarget && (
              <SettingsPage title={headerTitle}>
                {settingsConfig.loading ? (
                  <Loader label={t("Loading settings for {machine}…", { machine: remoteTarget.name })} />
                ) : (
                  <InlineErrorNotice
                    error={settingsConfig.error ?? t("Settings are unavailable")}
                    operation="loading settings for {machine}" operationParams={{ machine: remoteTarget.name }}
                    actions={[{ label: t("Try again"), onClick: settingsConfig.retry }]}
                    blocking
                  />
                )}
              </SettingsPage>
            )}

            {!remoteConfigBlocked && top.kind === "section" && top.id === "general" && (
              <SettingsPage pageId="general" title={t("General")}>
                <SettingsCard
                  icon={<Globe size={16} />}
                  title={t("Language")}
                  description={t("Choose the interface language. Prompts and agent messages stay English.")}
                >
                  <div className="ct-settings-toggle">
                    <span>{t("Interface language")}</span>
                    <div className="w-56 max-w-full min-w-0">
                      <DropdownSelect
                        data-testid="settings-language-select"
                        aria-label={t("Interface language")}
                        value={selectedLanguage}
                        disabled={languageBusy || Boolean(remoteTarget)}
                        onChange={(value) => void chooseLanguage(value as LocalePreference)}
                        options={LOCALE_PREFERENCES.map((preference) => ({
                          value: preference,
                          label: preference === "system" ? t("System", undefined, "locale") : LOCALE_LABELS[preference],
                        }))}
                      />
                    </div>
                  </div>
                  {remoteTarget && (
                    <RemoteLocalOnlyNotice
                      machineName={remoteTarget.name}
                      subject={t("Interface language")}
                    />
                  )}
                </SettingsCard>

                <AnalyticsToggle />
                <ShellDiagnosticsBanner onDismissSettings={onClose} />

                <SettingsCard
                  icon={<Power size={16} />}
                  title={t("Startup")}
                  description={nativeBridge.autostart ? t("Resume the daemon, mesh and crons without opening the app.") : t("Background work that runs with Domios.")}
                >
                  {nativeBridge.autostart && <Toggle
                    toggleKey="launch-domios-on-system-start"
                    label={t("Launch Domios on system start")}
                    checked={remoteTarget ? false : (autostartEnabled ?? false)}
                    disabled={Boolean(remoteTarget)}
                    description={remoteTarget ? t("Only available directly on {machine}.", { machine: remoteTarget.name }) : undefined}
                    onChange={remoteTarget ? () => {} : handleAutostartToggle}
                  />}
                  <Toggle
                    toggleKey="enable-librarian-background-skill-vectorizer"
                    label={t("Enable Librarian (background skill vectorizer)")}
                    checked={localConfig.memory?.librarian_enabled ?? true}
                    onChange={(v) => update("memory", { librarian_enabled: v })}
                  />
                </SettingsCard>

                <GeneralAgentCard config={localConfig} peerId={remoteTarget?.id} onUpdate={update} onSwitchProvider={switchGeneralProvider} onOpenGuide={(helpSection) => push({ kind: "section", id: "guide", helpSection })} />

                <SettingsCard icon={<Palette size={16} />} title={t("Appearance")} description={t("Theme and wallpaper for this machine")}
                  headerRight={onOpenAppearance && <button type="button" autoFocus={focusAppearance} className="ct-settings-link" onClick={() => onOpenAppearance()}>Open Appearance Lab ›</button>}>
                  {/* A div, not a label: the row holds the Undo button, which a label would trigger on any click. */}
                  <div className="ct-settings-toggle">
                    <span>Theme</span>
                    <div className="flex items-center gap-1.5 max-w-full min-w-0">
                    <AppearanceLabUndo key={appearancePeerId ?? "local"} peer={appearancePeerId} disabled={themeBusy} compact />
                    <div className="w-56 max-w-full min-w-0">
                      <DropdownSelect
                        data-testid="settings-theme-select"
                        aria-label="Theme"
                        value={selectedThemeId}
                        disabled={themeBusy}
                        onChange={(name) => void chooseTheme(name)}
                        options={[...new Set([...themeIds, selectedThemeId])].map((name) => ({
                          value: name,
                          label: presetThemeName(name),
                          group: builtinThemes.includes(name) ? t("Built-in") : themeIds.includes(name) ? t("Custom") : t("Current look"),
                        }))}
                      />
                    </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex gap-1 flex-1">
                      {[
                        theme.background,
                        theme.foreground,
                        theme.red,
                        theme.green,
                        theme.yellow,
                        theme.blue,
                        theme.magenta,
                        theme.cyan,
                      ].map((color, i) => (
                        <div
                          key={i}
                          data-testid="settings-theme-swatch"
                          className="w-5 h-5 rounded border border-[var(--ct-border)]"
                          style={{ backgroundColor: color }}
                          title={color}
                        />
                      ))}
                    </div>
                    {themesDir && nativeBridge.window && !appearancePeerId && (
                      <button
                        type="button"
                        data-testid="settings-open-themes-folder"
                        onClick={() => nativeBridge.openFolder(themesDir)}
                        className="ct-settings-link text-[12px]"
                        title={t("Open {path}", { path: themesDir })}
                      >
                        Themes folder
                      </button>
                    )}
                    {!appearancePeerId && themes.includes(theme.name) && !builtinThemes.includes(theme.name) && (
                      <button
                        type="button"
                        data-testid="settings-delete-custom-theme"
                        onClick={async () => {
                          await invoke("delete_custom_theme", { themeId: theme.name });
                          await chooseTheme("github-dark");
                          refreshThemes();
                        }}
                        className="ct-bar-pill ct-settings-link text-[var(--ct-red)]"
                      >
                        Delete custom theme
                      </button>
                    )}
                  </div>
                  {themeError && <p role="alert" className="ct-appearance-error">{themeError}</p>}
                  <TerminalFontPicker family={localConfig.font.family} onChange={(family) => update("font", { family })} />
                  <label className="ct-settings-toggle">
                    <span>{t("Size {size}px", { size: localConfig.font.size })}</span>
                    <input
                      type="range"
                      data-testid="settings-font-size-input"
                      min={8}
                      max={28}
                      value={localConfig.font.size}
                      onChange={(e) => update("font", { size: parseInt(e.target.value, 10) })}
                      className="w-56 max-w-full accent-[var(--ct-accent)]"
                    />
                  </label>
                  <Toggle
                    toggleKey="ligatures"
                    label={t("Ligatures")}
                    checked={localConfig.font.ligatures}
                    onChange={(v) => update("font", { ligatures: v })}
                  />
                  <QuickWallpaper config={localConfig} onOpenLab={onOpenAppearance ? () => onOpenAppearance(true) : undefined} />
                </SettingsCard>

                <SettingsCardAnchor id="telegram-bridge" focused={top.card === "telegram-bridge"}>
                  <MessengersCard config={localConfig} onUpdate={update} />
                </SettingsCardAnchor>

                <ShellProfilesCard config={localConfig} onUpdate={update} />
                <AppsFolderCard peerId={remoteTarget?.id} />
                <BrowserChoiceCard peerId={remoteTarget?.id} />
                <BrowserUploadFolders config={localConfig} onSave={async next => {
                  const draftVersion = ++draftVersionRef.current;
                  writeVersionRef.current++;
                  setSaveError(null);
                  await activeUpdateConfig(next);
                  if (draftRef.current.save === activeUpdateConfig && draftVersion === draftVersionRef.current) {
                    const updated = { config: next, save: activeUpdateConfig };
                    draftRef.current = updated;
                    setDraft(updated);
                  }
                }} />
                <EmbedderCard config={localConfig} />

                <SettingsCard icon={<MousePointer size={16} />} title={t("Terminal")}>
                  <label className="ct-settings-toggle">
                    <span>Cursor</span>
                    <select
                      data-testid="settings-cursor-style-select"
                      value={localConfig.terminal.cursor_style}
                      onChange={(e) => update("terminal", { cursor_style: e.target.value })}
                      className="ct-field w-56 max-w-full"
                    >
                      <option value="block">Block</option>
                      <option value="underline">Underline</option>
                      <option value="bar">Bar</option>
                    </select>
                  </label>
                  <Toggle
                    toggleKey="blinking-cursor"
                    label={t("Blinking cursor")}
                    checked={localConfig.terminal.cursor_blink}
                    onChange={(v) => update("terminal", { cursor_blink: v })}
                  />
                  <label className="ct-settings-toggle">
                    <span>{t("Scrollback {lines} lines", { lines: formatNumber(localConfig.terminal.scrollback) })}</span>
                    <input
                      type="range"
                      data-testid="settings-scrollback-input"
                      min={1000}
                      max={100000}
                      step={1000}
                      value={localConfig.terminal.scrollback}
                      onChange={(e) => update("terminal", { scrollback: parseInt(e.target.value, 10) })}
                      className="w-56 max-w-full accent-[var(--ct-accent)]"
                    />
                  </label>
                  <Toggle
                    toggleKey="copy-on-select"
                    label={t("Copy on select")}
                    checked={localConfig.terminal.copy_on_select}
                    onChange={(v) => update("terminal", { copy_on_select: v })}
                  />
                </SettingsCard>

                <SettingsCard icon={<Keyboard size={16} />} title={t("Keybindings")}>
                  <KeybindGroup groupKey="tabs" title={t("Tabs")} bindings={[
                    ["new_tab", t("New Tab")],
                    ["close_tab", t("Close Tab")],
                    ["next_tab", t("Next Tab / Plan Entry")],
                    ["prev_tab", t("Previous Tab / Plan Entry")],
                    ["reopen_tab", t("Reopen Closed Tab")],
                    ["new_workspace", t("New Workspace")],
                  ]} config={localConfig} onUpdate={saveDraft} />
                  <KeybindGroup groupKey="terminal" title={t("Terminal")} bindings={[
                    ["copy", t("Copy Selection")],
                    ["paste", t("Paste")],
                    ["search", t("Find")],
                  ]} config={localConfig} onUpdate={saveDraft} />
                  <KeybindGroup groupKey="view" title={t("View")} bindings={[
                    ["zoom_in", t("Zoom In")],
                    ["zoom_out", t("Zoom Out")],
                    ["zoom_reset", t("Reset Zoom")],
                    ["open_settings", t("Settings")],
                  ]} config={localConfig} onUpdate={saveDraft} />
                  <KeybindGroup
                    groupKey="actions"
                    title={t("Actions")}
                    bindings={[
                      ["screenshot", t("Take screenshot (global)")],
                      ["screen_recording", t("Record screen (global)")],
                      ["dictation", t("Start dictation")],
                    ]}
                    descriptions={{
                      screenshot: t("Drag an area or click a window. Press Enter for full screen, Esc to cancel."),
                      screen_recording: t("Select like a screenshot. Press again to stop; the clip goes to the chat."),
                      dictation: t("Also triggered by holding Space in an empty composer"),
                    }}
                    config={localConfig}
                    onUpdate={saveDraft}
                    removable={REMOVABLE_APP_SHORTCUTS}
                    notices={{
                      screenshot: remoteTarget ? null : screenshotHotkeyNotice,
                      screen_recording: remoteTarget ? null : recordingHotkeyNotice,
                    }}
                    extras={{
                      screenshot: !remoteTarget && nativeBridge.screenshot ? (
                        <div className="pt-1 pb-0.5" data-testid="settings-screenshot-hide-domios">
                          <Toggle
                            toggleKey="hide-domios-during-capture"
                            label={t("Hide Domios during capture")}
                            checked={hideDomiosOnScreenshot}
                            onChange={(next) => {
                              setHideDomiosOnScreenshot(next);
                              writeHideDomiosPreference(next);
                            }}
                          />
                        </div>
                      ) : null,
                    }}
                  />
                </SettingsCard>
              </SettingsPage>
            )}

            {!remoteConfigBlocked && top.kind === "section" && top.id === "notifications" && (
              <SettingsPage pageId="notifications" title={t("Notifications")}>
                <NotificationsOverview
                  config={localConfig}
                  onUpdate={(section, patch) => update(section, patch)}
                  onUpdateFullConfig={saveDraft}
                />
              </SettingsPage>
            )}

            {!remoteConfigBlocked && top.kind === "section" && top.id === "agents" && (
              <SettingsPage pageId="agents" title={t("Agents")}>
                <AgentsOverview
                  onSwitchGeneralProvider={switchGeneralProvider}
                  config={localConfig}
                  onUpdate={(section, patch) => update(section, patch)}
                  onUpdateFullConfig={saveDraft}
                  onOpenProvider={(providerId) => push({ kind: "agent-provider", providerId })}
                  onOpenGuide={(helpSection) => push({ kind: "section", id: "guide", helpSection })}
                  focusCard={top.card}
                />
              </SettingsPage>
            )}

            {!remoteConfigBlocked && top.kind === "agent-provider" && (
              <div className="max-w-[720px] mx-auto">
                <AgentProviderScreen
                  providerId={top.providerId}
                  focusCard={top.card}
                  fullConfig={localConfig}
                  onUpdateFullConfig={saveDraft}
                  onProviderGone={pop}
                />
              </div>
            )}

            {top.kind === "section" && top.id === "secrets" && (
              <SettingsPage pageId="secrets" title={t("Secrets")}>
                <SecretsTab
                  config={localConfig}
                  onUpdate={(section, patch) => update(section, patch)}
                  onCloseSettings={onClose}
                />
              </SettingsPage>
            )}

            {top.kind === "section" && top.id === "jobs" && (
              <div className="-mx-5 -my-5 h-[calc(100%+2.5rem)] min-h-[420px]" data-settings-page="jobs">
                <MachineJobsView onClose={back} remotePeerId={remoteTarget?.id} />
              </div>
            )}

            {top.kind === "section" && top.id === "logs" && (
              <div className="-mx-5 -my-5 h-[calc(100%+2.5rem)] min-h-[420px]" data-settings-page="logs">
                <LogsTab config={localConfig} />
              </div>
            )}

            {top.kind === "section" && top.id === "guide" && (
              <div className="max-w-5xl mx-auto h-full min-h-[420px] flex flex-col" data-testid="settings-page" data-settings-page="guide">
                <p className="sr-only">Guide</p>
                <p className="text-sm text-[var(--ct-muted-fg)] mb-4 shrink-0">
                  What Domios is and how to work with it.
                </p>
                <div className="flex-1 min-h-0">
                  <HelpPanel
                    config={localConfig}
                    initialSection={top.helpSection}
                    focusRequest={guideRequest}
                    generalChat={generalChat}
                    onOpenSettings={(target) => {
                      const route = settingsRouteForHelpTarget(target);
                      push({ kind: "section", id: route.section, card: route.card });
                    }}
                  />
                </div>
              </div>
            )}

            {!remoteConfigBlocked && top.kind === "section" && top.id === "about" && <AboutPage config={localConfig} onUpdate={update} />}
          </div>
        </div>

      </div>
    </div>
  );
}
