import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bot, Clock, Globe, LayoutGrid, Radio, Rocket, Server } from "lucide-react";
import { Button } from "../../../../src/components/shared/Button";
import { SidebarSectionHeader } from "../../../../src/components/Sidebar/SidebarSectionHeader";
import type { SidebarSectionKind } from "../../../../src/components/Sidebar/sidebarSectionModel";
import {
  ANIMO_MOVES, ANIMO_MOVE_SPECS, ANIMO_STRENGTHS, createAnimoView, formatAnimoTag, parseAnimoStrip,
  type AnimoMove, type AnimoStrength, type AnimoView,
} from "./animoEngine";
import "../../../../src/components/Apps/workspaceApps.css";
import "./animoLab.css";

const STRENGTHS = Object.keys(ANIMO_STRENGTHS) as AnimoStrength[];

const SAY: Record<AnimoMove, string> = {
  blink: "", wink: "Release notes are out", smile: "Good to see you", wave: "Hi, I'm here", think: "Looking into it…",
  done: "CI is green", oracle: "Ships today? Yes", celebrate: "All 57 tasks done", sleep: "Quiet for now", wake: "Back",
};

/** "theme" follows the live accent; the rest are an owner's personal colour for their assistant. */
const HUES = [["Theme accent", "theme"], ["Violet", "#a78bfa"], ["Mint", "#5fc6a0"], ["Amber", "#f0a45d"], ["Rose", "#f472b6"]] as const;

const DEFAULT_STRIP = `@animo 1
|[think 1.6s soft] -0.3- [done "CI is green"] -0.4- [celebrate strong "Release notes are out"]|`;

interface Row { title: string; icon: ReactNode; trailing: string; running?: boolean }

const SYSTEM: { kind: SidebarSectionKind; rows: Row[] }[] = [
  { kind: "apps", rows: [
    { title: "Browser", icon: <Globe size={11} />, trailing: "running", running: true },
    { title: "Canvas", icon: <LayoutGrid size={11} />, trailing: "running", running: true },
  ] },
  { kind: "jobs", rows: [{ title: "Morning brief", icon: <Clock size={11} />, trailing: "09:00" }] },
  { kind: "services", rows: [
    { title: "Telemetry", icon: <Server size={11} />, trailing: "running", running: true },
    { title: "Mesh relay", icon: <Radio size={11} />, trailing: "running", running: true },
  ] },
  { kind: "utilities", rows: [{ title: "CliUpdate", icon: <Rocket size={11} />, trailing: "done" }] },
];
const SYSTEM_COUNT = SYSTEM.reduce((sum, section) => sum + section.rows.length, 0);

const AGENTS: Row[] = [
  { title: "Dali", icon: <Bot size={11} />, trailing: "" },
  { title: "Chopin", icon: <Bot size={11} />, trailing: "" },
];

const wait = (seconds: number) => new Promise((resolve) => setTimeout(resolve, seconds * 1000));

function resolveHue(choice: string) {
  if (choice !== "theme") return choice;
  return getComputedStyle(document.documentElement).getPropertyValue("--ct-accent").trim() || "#58a6ff";
}

function useAnimoFace(hue: string, calm = false) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const view = useRef<AnimoView | null>(null);
  useEffect(() => {
    if (!canvas.current) return;
    const created = createAnimoView(canvas.current, { hue: resolveHue(hue), calm });
    view.current = created;
    return () => { created.dispose(); view.current = null; };
    // The view lives as long as its canvas; hue and calm are pushed below without recreating it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => { view.current?.set({ hue: resolveHue(hue), calm }); }, [hue, calm]);
  return { canvas, view };
}

/** One face that repeats a move on a loop, so every strength can be compared side by side. */
function LoopTile({ move, strength, hue, delay }: { move: AnimoMove; strength: AnimoStrength; hue: string; delay: number }) {
  const { canvas, view } = useAnimoFace(hue);
  useEffect(() => {
    const every = Math.max(3.2, ANIMO_MOVE_SPECS[move].dur + 1.4) * 1000;
    let timer = 0;
    const first = window.setTimeout(() => {
      view.current?.play(move, strength);
      timer = window.setInterval(() => view.current?.play(move, strength), every);
    }, delay * 1000);
    return () => { window.clearTimeout(first); window.clearInterval(timer); };
  }, [move, strength, delay, view]);
  return <canvas ref={canvas} className="ct-animo-face ct-animo-face--tile" aria-label={`${move}, ${strength}`} />;
}

/** The same row markup the sidebar uses for scoped apps, so the concept wears the shipped row style. */
function SidebarRow({ row }: { row: Row }) {
  return (
    <div className="scoped-app-row" data-state={row.running ? "running" : "stopped"}>
      <button type="button" className="scoped-app-row-main">
        <span className="scoped-app-icon-tile" aria-hidden="true">{row.icon}</span>
        <span className="scoped-app-title">{row.title}</span>
        {row.trailing && (row.running
          ? <span className="scoped-app-running" data-state="running"><span className="scoped-app-running-dot" aria-hidden="true" />{row.trailing}</span>
          : <span className="ct-animo-row-meta">{row.trailing}</span>)}
      </button>
    </div>
  );
}

function SidebarGroup({ kind, rows, initiallyOpen = true }: { kind: SidebarSectionKind; rows: Row[]; initiallyOpen?: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <div role="group" className="sidebar-team-section">
      <SidebarSectionHeader kind={kind} count={rows.length} expanded={open} onClick={() => setOpen((value) => !value)} />
      {open && <div className="sidebar-team-member-list">{rows.map((row) => <SidebarRow key={row.title} row={row} />)}</div>}
    </div>
  );
}

export type AnimoLabPart = "plate" | "strength" | "lab";

export function AnimoLab({ part, chatting: initialChatting = false, systemOpen: initialSystemOpen = false }: {
  part: AnimoLabPart;
  chatting?: boolean;
  systemOpen?: boolean;
}) {
  const [hue, setHue] = useState<string>("theme");
  const [strength, setStrength] = useState<AnimoStrength>("normal");
  const [chatting, setChatting] = useState(initialChatting);
  const [systemOpen, setSystemOpen] = useState(initialSystemOpen);
  const [tag, setTag] = useState(formatAnimoTag("wave", "normal", SAY.wave));
  const [bubble, setBubble] = useState("");
  const [plateLine, setPlateLine] = useState("Two jobs finished while you were away");
  const [chatLine, setChatLine] = useState("On it. I'll tell you when it's out.");
  const [strip, setStrip] = useState(DEFAULT_STRIP);
  const [stripError, setStripError] = useState("");
  const [playing, setPlaying] = useState(false);
  const stage = useAnimoFace(hue);
  const plate = useAnimoFace(hue, chatting);
  const inline = useAnimoFace(hue);
  const bubbleTimer = useRef(0);

  const perform = (move: AnimoMove, level: AnimoStrength = strength, say = SAY[move]) => {
    stage.view.current?.play(move, level);
    // While the owner is talking to the assistant, the move plays in its message; otherwise the sidebar plate plays it.
    (chatting ? inline : plate).view.current?.play(move, level);
    if (say) (chatting ? setChatLine : setPlateLine)(say);
    setTag(formatAnimoTag(move, level, say || undefined));
    setBubble(say);
    window.clearTimeout(bubbleTimer.current);
    bubbleTimer.current = window.setTimeout(() => setBubble(""), 2600);
  };

  useEffect(() => {
    if (part === "strength") return;
    const opening = window.setTimeout(() => perform("wave"), 700);
    return () => { window.clearTimeout(opening); window.clearTimeout(bubbleTimer.current); };
    // Played once on mount as the specimen's single opening moment.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const playStrip = async () => {
    setStripError("");
    let cues;
    try { cues = parseAnimoStrip(strip); } catch (error) { setStripError((error as Error).message); return; }
    setPlaying(true);
    for (const cue of cues) {
      if (cue.kind === "gap") { await wait(cue.seconds); continue; }
      perform(cue.move, cue.strength, cue.say ?? SAY[cue.move]);
      await wait(cue.seconds ?? ANIMO_MOVE_SPECS[cue.move].dur);
    }
    setPlaying(false);
  };

  const moveControls = (
    <div className="ct-animo__controls">
      <div className="ct-animo__moves" role="group" aria-label="Moves">
        {ANIMO_MOVES.map((move) => <Button key={move} variant="ghost" size="sm" onClick={() => perform(move)}>{move}</Button>)}
      </div>
      <div className="ct-animo__moves" role="radiogroup" aria-label="Strength">
        {STRENGTHS.map((level) => (
          <Button key={level} role="radio" aria-checked={strength === level} variant={strength === level ? "accent" : "ghost"} size="sm"
            onClick={() => setStrength(level)}>{level}</Button>
        ))}
      </div>
    </div>
  );

  const hues = (
    <div className="ct-animo__hues" role="radiogroup" aria-label="Colour">
      {HUES.map(([name, value]) => (
        <button key={value} type="button" role="radio" aria-checked={hue === value} aria-label={name} title={name}
          data-theme-swatch={value === "theme" ? "" : undefined}
          style={value === "theme" ? undefined : { background: value }} onClick={() => setHue(value)} />
      ))}
    </div>
  );

  if (part === "strength") {
    return (
      <div className="ct-animo">
        {hues}
        <div className="ct-animo__grid">
          <span />
          {STRENGTHS.map((level) => <span key={level} className="ct-animo__col">{level}</span>)}
          {ANIMO_MOVES.map((move, row) => (
            <div key={move} className="ct-animo__row">
              <span className="ct-animo__rowlabel">{move}</span>
              {STRENGTHS.map((level) => <LoopTile key={level} move={move} strength={level} hue={hue} delay={0.4 + row * 0.3} />)}
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (part === "plate") {
    return (
      <div className="ct-animo">
        {moveControls}
        <div className="ct-animo__context">
          <aside className="gallery-sidebar ct-animo-sidebar" aria-label="Sidebar preview">
            <section className="sidebar-team-unit ct-animo-plate" data-chatting={chatting ? "" : undefined} aria-label="Rollo">
              <div className="sidebar-team-header">
                <div className="sidebar-team-card-visual">
                  <button type="button" className="sidebar-team-status-trigger ct-animo-plate__orb" aria-label={chatting ? "Back to Video Studio" : "Open chat with Rollo"}
                    aria-pressed={chatting} onClick={() => setChatting((value) => !value)}>
                    <canvas ref={plate.canvas} className="ct-animo-face ct-animo-face--plate" aria-hidden="true" />
                  </button>
                  <div className="sidebar-team-title-block" onClick={() => setChatting((value) => !value)}>
                    <span className="sidebar-team-title-row"><span className="sidebar-team-name">Rollo</span></span>
                    <span key={chatting ? "chat" : plateLine} className="sidebar-team-readout ct-animo-plate__line">{chatting ? "In chat with you" : plateLine}</span>
                  </div>
                </div>
              </div>
              <div className="sidebar-team-body">
                <SidebarGroup kind="agents" rows={AGENTS} />
                {systemOpen && SYSTEM.map((section) => <SidebarGroup key={section.kind} kind={section.kind} rows={section.rows} initiallyOpen={section.kind === "apps"} />)}
              </div>
              {SYSTEM_COUNT > 0 && (
                <button type="button" className="sidebar-team-disclosure-bar" aria-expanded={systemOpen}
                  aria-label={systemOpen ? "Hide apps, jobs and services" : `Show apps, jobs and services, ${SYSTEM_COUNT} items`}
                  onClick={() => setSystemOpen((value) => !value)}>
                  <svg className="sidebar-team-disclosure-glyph" viewBox="0 0 26 8" aria-hidden="true"><path d="M1 4 L13 4 L25 4" /></svg>
                  <span className="sidebar-team-disclosure-label" aria-hidden="true">{systemOpen ? "Hide" : "Show"}</span>
                  {!systemOpen && <span className="sidebar-team-disclosure-count" aria-hidden="true">{SYSTEM_COUNT} more</span>}
                </button>
              )}
            </section>
            <div className="sidebar-structural-header ct-animo-sidebar__ws"><span className="sidebar-structural-label">WORKSPACES</span></div>
          </aside>

          <div className="ct-animo-chat">
            <div className="ct-animo-chat__head">{chatting ? "Rollo" : "Video Studio"}</div>
            <div className="ct-animo-chat__log">
              <div className="ct-animo-chat__me">Ship the release notes when CI is green</div>
              <div className="ct-animo-chat__reply">
                <canvas ref={inline.canvas} hidden={!chatting} className="ct-animo-face ct-animo-face--inline" aria-hidden="true" />
                <p>{chatting ? chatLine : "Watching CI. Rollo will tell you when it's out."}</p>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="ct-animo">
      <div className="ct-animo__top">
        <div className="ct-animo__stage">
          <canvas ref={stage.canvas} className="ct-animo-face ct-animo-face--stage" aria-label="Animo preview" />
          <span className="ct-animo__bubble" data-on={bubble ? "" : undefined}>{bubble}</span>
        </div>
        <div className="ct-animo__controls">
          {moveControls}
          <code className="ct-animo__tag">{tag}</code>
          {hues}
        </div>
      </div>

      <textarea className="ct-animo__strip" rows={3} spellCheck={false} value={strip} onChange={(event) => setStrip(event.target.value)} aria-label="Cue strip" />
      <div className="ct-animo__strip-actions">
        <Button variant="primary" size="sm" loading={playing} onClick={() => void playStrip()}>Play strip</Button>
        {stripError && <span role="alert" className="ct-animo__error">{stripError}</span>}
      </div>

      <ul className="ct-animo__rules">
        <li><b>Only while you work with it.</b> Moves play while you're active in Domios, never while you're away and never while you type.</li>
        <li><b>Moves mirror real events.</b> <code>done</code> only after a verified success, <code>oracle</code> only for a yes/no question, <code>sleep</code> after a quiet stretch.</li>
        <li><b>Strength follows weight.</b> <code>soft</code> for acknowledgements, normal by default, <code>strong</code> only for rare milestones.</li>
        <li><b>Rare, not chatty.</b> One move per event, and the same move never twice within 30 seconds.</li>
        <li><b>Few words.</b> <code>say</code> is six words at most; the details belong in the chat.</li>
        <li><b>The open chat plays it.</b> While you're talking to the assistant, the sidebar plate stays calm.</li>
      </ul>
    </div>
  );
}
