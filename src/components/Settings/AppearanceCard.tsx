import { useEffect, useState, type CSSProperties } from "react";
import { FlaskConical, Info, Palette } from "lucide-react";
import { deriveColor } from "../../lib/colors";
import { appearanceLookStyle, DEFAULT_APPEARANCE, type AppearanceProposal } from "../../lib/appearance";
import { APPEARANCE_CHANGED, OPEN_APPEARANCE, appearanceError, changeAppearance, isStaleAppearance, listenAppearanceCommit, proposeAppearance, readAppearance, readAppearanceProposal, type AppearanceTarget, type OpenAppearance } from "../../lib/appearanceClient";
import { bindAppearancePress, clearAppearancePress, indicateAppearancePress } from "../../lib/appearanceMotion";
import { useAccountMachineNames, useMeshMachineChoices, useMeshPeerName } from "../../lib/useMeshMachineIdentities";
import { cleanMachineName } from "../../lib/machineIdentity";
import { effectiveWallpaper, WALLPAPER_PATTERNS, wallpaperDefaultOpacity, wallpaperRenderStyle, wallpaperSummary } from "../../lib/chatWallpaper";
import { isLightColor } from "../../lib/themeCss";
import { relayTarget } from "../../lib/webApi";
import { Button } from "../shared/Button";
import { getLocale, t } from "../../i18n";
import "./appearance.css";

const percent = (value: number) => `${Number((value * 100).toFixed(2))}%`;

const CONTRAST_NAMES: Record<string, string> = {
  Text: "Text",
  Muted: "Muted",
  Accent: "Accent",
  Error: "Error",
};

function contrastNameLabel(name: string): string {
  return name in CONTRAST_NAMES ? t(CONTRAST_NAMES[name]) : name;
}

function changes(proposal: AppearanceProposal, wallpaperLabel: string | null): Array<{ kind: string; label: string }> {
  const before = proposal.previous.tuning ?? DEFAULT_APPEARANCE;
  const after = proposal.look.tuning ?? DEFAULT_APPEARANCE;
  const { chat_background: _wallpaper, ...theme } = proposal.look.theme;
  const { chat_background: _previousWallpaper, ...previousTheme } = proposal.previous.theme;
  const previousStrength = proposal.previous.wallpaper?.fill_strength ?? 1;
  const strength = proposal.look.wallpaper?.fill_strength ?? 1;
  return [
    JSON.stringify(theme) !== JSON.stringify(previousTheme) ? { kind: "theme", label: t("Theme") } : null,
    wallpaperLabel ? { kind: "wallpaper", label: wallpaperLabel } : null,
    after.roundness !== before.roundness ? { kind: "roundness", label: t("Roundness {value}", { value: after.roundness }) } : null,
    after.shadow_strength !== before.shadow_strength ? { kind: "shadow", label: t("Shadow {value}", { value: after.shadow_strength }) } : null,
    after.border_strength !== before.border_strength ? { kind: "border", label: t("Border brightness {percent}", { percent: percent(after.border_strength) }) } : null,
    strength !== previousStrength ? { kind: "background", label: t("Background {percent}%", { percent: Math.round(strength * 100) }) } : null,
    after.font_size !== before.font_size ? { kind: "font_size", label: t("Interface text {delta}", { delta: `${after.font_size > 0 ? "+" : ""}${after.font_size}px` }) } : null,
  ].filter((value): value is { kind: string; label: string } => value !== null);
}

function tweakChanges({ previous, look }: AppearanceProposal): string[] {
  const before = previous.tuning ?? DEFAULT_APPEARANCE;
  const after = look.tuning ?? DEFAULT_APPEARANCE;
  const intensity = ({ theme, wallpaper }: AppearanceProposal["look"]) => {
    const { background, palette } = effectiveWallpaper(theme, wallpaper ?? undefined);
    const painted = Boolean(palette || background.color || background.colors?.length);
    return background.opacity ?? wallpaperDefaultOpacity(background.pattern, isLightColor(theme.background), painted);
  };
  const pixels = (value: number) => `${value > 0 ? "+" : ""}${value}px`;
  const controls = [
    [t("Wallpaper"), percent(intensity(previous)), percent(intensity(look))],
    [t("Background"), percent(previous.wallpaper?.fill_strength ?? 1), percent(look.wallpaper?.fill_strength ?? 1)],
    [t("Roundness"), percent(before.roundness), percent(after.roundness)],
    [t("Shadow"), percent(before.shadow_strength), percent(after.shadow_strength)],
    [t("Border brightness"), percent(before.border_strength), percent(after.border_strength)],
    [t("Interface text"), pixels(before.font_size), pixels(after.font_size)],
  ];
  return controls.flatMap(([label, from, to]) => from === to ? [] : [`${label} ${from} → ${to}`]);
}

function AppearanceCard({ id, machine }: { id: string; machine: string }) {
  const machines = useMeshMachineChoices();
  const accountNames = useAccountMachineNames();
  const matchingPeers = machines.peers?.filter(candidate => candidate.instance_name === machine);
  const peer = machines.peers?.find(candidate => candidate.instance_id === machine)?.instance_id ??
    (machine !== machines.local_instance_name && matchingPeers?.length === 1 ? matchingPeers[0].instance_id : undefined);
  const peerName = useMeshPeerName(peer);
  const target: AppearanceTarget = { machine, peer };
  const [record, setRecord] = useState<AppearanceProposal>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // A stale proposal is re-proposed against the current look on Apply; the card then follows the fresh one.
  const [liveId, setLiveId] = useState(id);
  const recordMachine = record?.machine.id ?? machine;
  useEffect(() => {
    let active = true;
    let release: (() => void) | undefined;
    const refresh = () => readAppearanceProposal({ machine, peer }, liveId).then(
      value => { if (active) { setRecord(value); setError(""); } },
      () => { if (active) setError(t("Appearance proposal is unavailable.")); },
    );
    void refresh();
    void listenAppearanceCommit(commit => {
      if (commit.machine === recordMachine) void refresh();
    }, peer).then(fn => { if (active) release = fn; else fn(); }).catch(() => {});
    const onChange = (event: Event) => {
      const next = (event as CustomEvent<{ receipt: AppearanceProposal }>).detail?.receipt;
      if (next?.machine.id !== recordMachine) return;
      if (next?.id === liveId) setRecord(next);
      else if (next) setRecord(current => current && { ...current, can_undo: false });
    };
    window.addEventListener(APPEARANCE_CHANGED, onChange);
    return () => { active = false; release?.(); window.removeEventListener(APPEARANCE_CHANGED, onChange); };
  }, [liveId, machine, peer, recordMachine]);

  if (!record) return <p role="status">{error || t("Reading appearance proposal…")}</p>;
  const { state, look } = record;
  const name = (peer ? peerName : accountNames.local ?? machines.local_instance_name)
    ?? cleanMachineName(record.machine.name, record.machine.id) ?? t("Machine");
  const theme = look.theme;
  const themeWallpaper = theme.chat_background;
  const hasThemeWallpaper = Boolean(themeWallpaper && (themeWallpaper.pattern !== "none" || themeWallpaper.gradient));
  const hidesThemeWallpaper = hasThemeWallpaper && look.wallpaper !== null;
  const exposesThemeWallpaper = hasThemeWallpaper && look.wallpaper === null && record.previous.wallpaper !== null;
  const appliedTime = record.applied_at === null ? "" : new Date(record.applied_at * 1000).toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
  // A local proposal needs no label: the Apply button already says what it is.
  const stateText = state === "proposed" ? (peer ? t("For {name}", { name }) : "")
    // A plain status, not an action, and only what is certain: the look may have changed since this was undone.
    : state === "undone" ? t("Undone")
    : record.can_undo
      ? (peer && appliedTime
        ? t("✓ Applied to {name} · {time}", { name, time: appliedTime })
        : peer
          ? t("✓ Applied to {name}", { name })
          : appliedTime
            ? t("✓ Applied · {time}", { time: appliedTime })
            : t("✓ Applied"))
      : t("Replaced by a newer look");
  const themeWallpaperPattern = WALLPAPER_PATTERNS.find(pattern => pattern.id === themeWallpaper?.pattern);
  const themeWallpaperName = themeWallpaper?.pattern === "none" ? undefined
    : themeWallpaperPattern ? t(themeWallpaperPattern.label)
      : (themeWallpaper?.pattern === "svg" ? "SVG" : themeWallpaper?.pattern);
  const wallpaper = effectiveWallpaper(theme, look.wallpaper ?? undefined);
  const previousWallpaper = effectiveWallpaper(record.previous.theme, record.previous.wallpaper ?? undefined);
  const overrideWallpaper = look.wallpaper ? wallpaperSummary(theme, look.wallpaper) : "";
  const wallpaperLabel = hidesThemeWallpaper
    ? (themeWallpaperName ? t("Theme wallpaper: {name}", { name: themeWallpaperName }) : t("Theme wallpaper"))
    : wallpaper.background.pattern !== "none" || JSON.stringify(wallpaper) !== JSON.stringify(previousWallpaper)
      ? wallpaperSummary(theme, look.wallpaper ?? undefined).replaceAll(" · ", " ") : null;
  const applyLabel = exposesThemeWallpaper ? t("Use theme wallpaper")
    : state === "undone" ? t("Apply again") : peer ? t("Apply to {name}", { name }) : t("Apply");
  const swatches = [
    [t("Base"), theme.background], [t("Surface"), deriveColor(theme.background, 10)], [t("Ink"), theme.foreground],
    [t("Accent"), theme.blue], [t("Success"), theme.green], [t("Warning"), theme.yellow], [t("Error"), theme.red],
  ];
  const ratios = ["Text", "Muted", "Accent", "Error"].flatMap(name =>
    record.contrast.filter(value => value.name === name).sort((a, b) => a.ratio - b.ratio).slice(0, 1));
  const run = async (action: "apply" | "undo" | "use-theme-wallpaper", button: HTMLButtonElement) => {
    if (busy) return;
    const wanted = action === "use-theme-wallpaper" ? { ...look, wallpaper: null } : look;
    if (action !== "undo") {
      indicateAppearancePress(button);
      bindAppearancePress(button, liveId, wanted, peer ?? relayTarget()?.id);
    }
    setBusy(true);
    setError("");
    try { setRecord(await changeAppearance(target, liveId, action)); }
    catch (failure) {
      // The look moved on since this proposal: apply the same look on top of what is current now, quietly.
      if (action !== "undo" && isStaleAppearance(failure)) {
        try {
          const current = await readAppearance(target);
          const fresh = await proposeAppearance(target, wanted, current.look, record.rationale || undefined);
          bindAppearancePress(button, fresh.id, fresh.look, peer ?? relayTarget()?.id);
          setLiveId(fresh.id);
          setRecord(await changeAppearance(target, fresh.id, "apply"));
          return;
        } catch (retry) { failure = retry; }
      }
      clearAppearancePress(button);
      setError(appearanceError(failure));
    }
    finally { setBusy(false); }
  };
  const openLab = () => window.dispatchEvent(new CustomEvent<OpenAppearance>(OPEN_APPEARANCE, { detail: { ...target, proposal: id } }));
  // The card wears the look it proposes: its own palette, roundness and wallpaper, so the owner sees it, not reads it.
  const light = isLightColor(theme.background);
  // Palette, roundness, border and shadow strength all come from the look, so the preview shows them instead of labels.
  const lookStyle = record.tweak ? undefined : (appearanceLookStyle(look) as CSSProperties);
  const stageWallpaper = wallpaperRenderStyle(theme, look.wallpaper ?? undefined, light) as CSSProperties;
  const readable = record.contrast.every(check => check.ratio >= check.floor);
  const stateLabel = state === "proposed" ? t("proposed") : state === "undone" ? t("undone") : t("applied");
  const [previewBeforeCode, previewAfterCode] = t("Messages, {code} and status read like this.").split("{code}");
  return (
    <section role="group" aria-label={t("Appearance {state}: {name}", { state: stateLabel, name: theme.name })} className="ct-appearance-card" data-state={state} data-appearance-proposal={id}
      data-look-preview={record.tweak ? undefined : ""} style={lookStyle}>
      {!record.tweak && <div className="ct-appearance-stage">
        <div className="ct-chat-wallpaper" style={stageWallpaper} aria-hidden="true" />
        <div className="ct-appearance-stage__title">
          <h3><Palette size={15} aria-hidden="true" />{theme.name}</h3>
          {record.rationale && <p>{record.rationale}</p>}
        </div>
        {/* A miniature window, tilted like a thumbnail, so it reads as a preview and never as a place to type. */}
        <div className="ct-appearance-stage__window" aria-hidden="true">
          <div className="ct-appearance-stage__bar"><i /><i /><i /></div>
          <div className="ct-appearance-stage__chat">
            <span className="ct-appearance-stage__me">How does it look?</span>
            <p>{previewBeforeCode}<code>{t("code")}</code>{previewAfterCode}</p>
            <div className="ct-appearance-stage__status">
              <span><i style={{ background: theme.green }} /><span>Done</span></span>
              <span><i style={{ background: theme.yellow }} /><span>Waiting</span></span>
              <span><i style={{ background: theme.red }} /><span>Failed</span></span>
            </div>
            <div className="ct-appearance-stage__composer"><b /><i /></div>
          </div>
        </div>
        <div className="ct-appearance-card__swatches ct-appearance-stage__swatches">{swatches.map(([label, value]) =>
          <span key={label} role="img" aria-label={`${label} ${value}`} title={`${label} ${value}`}><i style={{ background: value }} aria-hidden="true" /></span>)}</div>
      </div>}
      {/* Below the preview only what it cannot show: a readability failure, the text size, the wallpaper note. */}
      {!record.tweak && (() => {
        const unseen = changes(record, wallpaperLabel).filter(change => change.kind === "font_size");
        const failing = ratios.length > 0 && !readable;
        if (!exposesThemeWallpaper && !failing && unseen.length === 0) return null;
        return <div className="ct-appearance-card__body">
          <div className="ct-appearance-card__detail">
            {exposesThemeWallpaper && <p>This look uses the theme wallpaper and clears the machine override.</p>}
            {failing && <div className="ct-appearance-card__ratios">
              {ratios.map(check => <span key={check.name}>{contrastNameLabel(check.name)} <b>{check.ratio.toFixed(1)}:1</b></span>)}
            </div>}
            {unseen.length > 0 && <div className="ct-appearance-card__changes">{unseen.map(change => <span key={change.kind}>{change.label}</span>)}</div>}
          </div>
        </div>;
      })()}
      {!record.tweak && hidesThemeWallpaper && <div className="ct-appearance-card__wallpaper">
        <Info size={13} aria-hidden="true" />
        <p>
          {themeWallpaperName
            ? t("This look includes {name} wallpaper, but the machine’s wallpaper ({override}) stays on top.", { name: themeWallpaperName, override: overrideWallpaper })
            : t("This look includes a theme wallpaper, but the machine’s wallpaper ({override}) stays on top.", { override: overrideWallpaper })}{" "}
          <button type="button" className="ct-appearance-card__wallpaper-link" disabled={busy || (state === "applied" && !record.can_undo)}
            onClick={event => void run("use-theme-wallpaper", event.currentTarget)}>Use theme wallpaper</button>
        </p>
      </div>}
      {error && <p className="ct-appearance-error" role="alert">{error}</p>}
      <footer>
        {record.tweak && <div className="ct-appearance-card__changes">
          {tweakChanges(record).map(change => <span key={change}>{change}</span>)}
        </div>}
        {state === "applied" && record.can_undo && <Button variant="outline" aria-label={t("Undo · back to {name}", { name: record.previous.theme.name })}
          disabled={busy} onClick={event => void run("undo", event.currentTarget)}>Undo</Button>}
        {state !== "applied" && !record.tweak && <Button variant={state === "undone" ? "outline" : "primary"}
          disabled={busy} onClick={event => void run("apply", event.currentTarget)}>{applyLabel}</Button>}
        <Button variant="ghost" onClick={openLab}><FlaskConical size={13} aria-hidden="true" /><span>Open in Lab</span></Button>
        {stateText && <small className="ct-appearance-card__state" role="status">{stateText}</small>}
      </footer>
    </section>
  );
}

export function renderAppearanceCard(id: string, machine: string) {
  return <AppearanceCard id={id} machine={machine} />;
}
