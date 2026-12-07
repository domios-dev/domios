import { useEffect, useState, type ReactNode } from "react";
import {
  Bot, Brain, Check, FileText, Globe, Hand, ListChecks, Minimize2, Pencil, Plug, RotateCw, Search, SquareTerminal,
} from "lucide-react";
import "./liveWork.css";

/** How a harness feeds a card today: live = updates while the step runs; start = shown when the step starts,
 *  no progress; gap = the harness sends it but Domios drops it (we can add it); none = not available. */
export type Feed = "live" | "start" | "gap" | "none";
export const HARNESSES = ["Codex", "ACP · Gemini, Qwen…", "OpenCode", "Claude Code", "Cursor", "Rotterdom"] as const;

export type CardKind =
  | "read" | "command" | "search" | "edit" | "web" | "thinking" | "plan" | "agents" | "approval" | "compact" | "retry" | "mcp";

export const CARDS: { kind: CardKind; title: string; feeds: Feed[]; note?: string }[] = [
  { kind: "read", title: "Reading a file", feeds: ["start", "start", "start", "start", "none", "start"] },
  { kind: "command", title: "Running a command", feeds: ["live", "live", "gap", "gap", "none", "gap"], note: "Claude: progress records skipped; OpenCode: metadata.output; Rotterdom: partial stdout" },
  { kind: "search", title: "Searching code", feeds: ["start", "start", "start", "start", "none", "start"], note: "Codex parsed search actions are dropped today" },
  { kind: "edit", title: "Editing a file", feeds: ["live", "live", "gap", "start", "none", "gap"], note: "OpenCode v2 and Rotterdom stream the arguments; we drop the deltas" },
  { kind: "web", title: "Reading the web", feeds: ["start", "start", "start", "start", "none", "start"] },
  { kind: "thinking", title: "Thinking", feeds: ["live", "live", "live", "start", "none", "gap"], note: "Claude writes whole thinking blocks; Rotterdom ignores reasoning deltas" },
  { kind: "plan", title: "Plan progress", feeds: ["live", "live", "gap", "none", "none", "none"], note: "OpenCode todo.updated is not handled; Claude's own todos are off when Domios owns them" },
  { kind: "agents", title: "Sub-agents working", feeds: ["start", "gap", "gap", "start", "none", "none"], note: "Start and end only; inner steps of child agents are dropped everywhere" },
  { kind: "approval", title: "Waiting for approval", feeds: ["live", "live", "live", "live", "none", "none"] },
  { kind: "compact", title: "Compacting", feeds: ["live", "live", "live", "live", "none", "live"] },
  { kind: "retry", title: "Retrying", feeds: ["live", "start", "gap", "live", "none", "none"], note: "OpenCode retry attempt and message become a plain 'working'" },
  { kind: "mcp", title: "Calling a tool (MCP)", feeds: ["live", "start", "start", "start", "none", "none"] },
];

function useTick(ms = 1000) {
  const [n, setN] = useState(0);
  useEffect(() => { const t = setInterval(() => setN((v) => v + 1), ms); return () => clearInterval(t); }, [ms]);
  return n;
}
const clock = (s: number) => (s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`);

function Dots() { return <span className="lw-dots" aria-hidden="true"><i /><i /><i /></span>; }

function Card({ icon, verb, object, mono, time, tone, live = true, children }: {
  icon: ReactNode; verb: string; object: ReactNode; mono?: boolean; time?: string; tone?: "wait" | "accent"; live?: boolean; children?: ReactNode;
}) {
  return (
    <div className="lw-card" data-live={live} data-tone={tone} role="status" aria-live="polite">
      <div className="lw-head">
        <span className="lw-mark">{icon}</span>
        <span className="lw-verb">{verb}</span>
        <span className={`lw-object${mono ? " lw-object--mono" : ""}`}>{object}</span>
        {live && <Dots />}
        {time && <span className="lw-time">{time}</span>}
      </div>
      {children && <div className="lw-body">{children}</div>}
    </div>
  );
}

const TAIL = [
  "  ✓ chatDeliveryState.notice.test.tsx (6 tests) 78ms",
  "  ✓ turnStopCopy.test.ts (4 tests) 12ms",
  "  ✓ MessageBubble.status.test.tsx (6 tests) 61ms",
  "  ✓ PluginTray.test.tsx (8 tests) 140ms",
  "  ✓ AccountTray.test.tsx (33 tests) 402ms",
  "  ✓ TeamUnit.sleeping.test.tsx (10 tests) 95ms",
];
const DIFF = [
  { k: "ctx", t: "  const copy = describeTurnStop(content, reason);" },
  { k: "del", t: "- return <span className=\"min-w-0 truncate\">{label}</span>;" },
  { k: "add", t: "+ return <TurnStopNotice reason={reason} content={content} />;" },
  { k: "add", t: "+ // calm callout: title, next step, Details" },
];

export function LiveCard({ kind, t = 0 }: { kind: CardKind; t?: number }) {
  const s = 3 + t;
  switch (kind) {
    case "read":
      return (
        <Card icon={<FileText size={13} />} verb="Reading" object="src/components/Titlebar/PluginTray.tsx" mono time="lines 640–712">
          <div className="lw-peek lw-mono">
            <span className="n">642</span><span className="l hot">{"<div className=\"ct-plugin-tray__nav\">"}</span>
            <span className="n">643</span><span className="l hot">{"  <div className=\"ct-plugin-tray__nav-side\">"}</span>
            <span className="n">644</span><span className="l">{"    {panel.kind === \"plugin\" && panel.fromTray && …"}</span>
          </div>
        </Card>
      );
    case "command": {
      const shown = TAIL.slice(0, 2 + (t % (TAIL.length - 1)));
      return (
        <Card icon={<SquareTerminal size={13} />} verb="Running" object="npx vitest run src/components" mono time={clock(s)}>
          <div className="lw-tail lw-mono">{shown.slice(-4).map((l, i) => <div key={i}><span className="ok">✓</span>{l.slice(3)}</div>)}</div>
        </Card>
      );
    }
    case "search":
      return (
        <Card icon={<Search size={13} />} verb="Searching for" object={<span className="lw-object--mono">turn_stop_reason</span>} time={`${4 + (t % 3)} matches`}>
          <div className="lw-hits lw-mono">
            <div className="lw-hit"><span className="f">MessageBubble.tsx:584</span><span className="t">if (message.systemSubtype === "<mark>turn_stop_reason</mark>")</span></div>
            <div className="lw-hit"><span className="f">renderability.ts:16</span><span className="t">|| message.systemSubtype === "<mark>turn_stop_reason</mark>"</span></div>
            <div className="lw-hit"><span className="f">chatTurnTail.ts:22</span><span className="t">if (msg.systemSubtype === "<mark>turn_stop_reason</mark>" …</span></div>
          </div>
          <div className="lw-more">in 3 files · still searching</div>
        </Card>
      );
    case "edit": {
      const n = 2 + (t % 3);
      return (
        <Card icon={<Pencil size={13} />} verb="Editing" object="packages/chat-ui/src/MessageBubble.tsx" mono
          time={undefined}>
          <div className="lw-diff lw-mono">
            {DIFF.slice(0, n).map((d, i) => <div key={i} className={`${d.k}${i === n - 1 ? " cursor" : ""}`}>{d.t}</div>)}
          </div>
          <div className="lw-delta" style={{ marginTop: 6 }}><span className="p">+{n - 1}</span><span className="m">−1</span></div>
        </Card>
      );
    }
    case "web":
      return (
        <Card icon={<Globe size={13} />} verb="Reading" object="agentclientprotocol.com" time={clock(s)}>
          <div className="lw-page">
            <span className="lw-fav" aria-hidden="true" />
            <div style={{ minWidth: 0 }}>
              <div className="lw-page-title">Prompt turn · session/update</div>
              <div className="lw-page-url">agentclientprotocol.com/protocol/prompt-turn</div>
            </div>
          </div>
        </Card>
      );
    case "thinking":
      return (
        <Card icon={<Brain size={13} />} verb="Thinking" object="" time={clock(s)}>
          <div className="lw-thought">Comparing which harness events arrive before a tool finishes, so the card can appear the moment the step starts…</div>
        </Card>
      );
    case "plan": {
      const now = 2 + (t % 2);
      const steps = ["Read the error renderer", "Map runtime reasons to plain copy", "Render the callout", "Run focused tests"];
      return (
        <Card icon={<ListChecks size={13} />} verb="Plan" object={`step ${now + 1} of ${steps.length}`} time={clock(s)}>
          <div className="lw-plan">
            {steps.map((step, i) => <div key={step} className="lw-step" data-state={i < now ? "done" : i === now ? "now" : "todo"}><span className="b" />{step}</div>)}
          </div>
          <div className="lw-bar" style={{ marginTop: 8 }}><i style={{ width: `${(now / steps.length) * 100}%` }} /></div>
        </Card>
      );
    }
    case "agents":
      return (
        <Card icon={<Bot size={13} />} verb="Sub-agents" object="3 working" time={clock(s + 40)}>
          <div className="lw-agents">
            <div className="lw-agent"><span className="who">Explore</span><span className="what">Reading provider-acp/runtimeReduce.ts</span><span className="stat">12 steps</span></div>
            <div className="lw-agent"><span className="who">Reviewer</span><span className="what">Searching for “progress” records</span><span className="stat">7 steps</span></div>
            <div className="lw-agent" data-done="true"><span className="who">Tests</span><span className="what">Finished · 54 passed</span><span className="stat">done</span></div>
          </div>
        </Card>
      );
    case "approval":
      return (
        <Card icon={<Hand size={13} />} verb="Needs your OK to run" object="git push origin integ/1.24" mono tone="wait" live={false}>
          <div className="lw-ask">
            <span className="q">Pushes 3 commits to the shared branch.</span>
            <button type="button" className="lw-btn">Deny</button>
            <button type="button" className="lw-btn">Always allow</button>
            <button type="button" className="lw-btn lw-btn--primary">Allow</button>
          </div>
        </Card>
      );
    case "compact":
      return (
        <Card icon={<Minimize2 size={13} />} verb="Compacting the conversation" object="" time={clock(s)}>
          <div className="lw-muted" style={{ fontSize: 12 }}>From 182K to about 40K tokens. The agent continues when it is done.</div>
          <div className="lw-bar" style={{ marginTop: 8 }}><i style={{ width: `${30 + (t % 6) * 12}%` }} /></div>
        </Card>
      );
    case "retry":
      return (
        <Card icon={<RotateCw size={13} />} verb="Retrying" object={`in ${Math.max(1, 12 - (t % 12))}s`} time="attempt 2 of 5">
          <div className="lw-muted" style={{ fontSize: 12 }}>The model is busy (rate limited). Nothing to do — it will continue by itself.</div>
        </Card>
      );
    case "mcp":
      return (
        <Card icon={<Plug size={13} />} verb="Calling" object={<><span className="lw-soft">github ·</span> search_issues</>} time={clock(s)}>
          <div className="lw-mono lw-muted">{"{ \"query\": \"chat error callout\", \"state\": \"open\" }"}</div>
        </Card>
      );
  }
}

function FeedChips({ feeds }: { feeds: Feed[] }) {
  return (
    <div className="lw-feeds">
      {feeds.map((f, i) => f === "none" ? null : <span key={HARNESSES[i]} className="lw-chip" data-q={f} title={f === "live" ? "Updates while it runs" : f === "start" ? "Shown when the step starts" : "Harness sends it; Domios drops it today"}>{HARNESSES[i].split(" ·")[0]}</span>)}
    </div>
  );
}

export function LiveWorkCards() {
  const t = useTick(1400);
  return (
    <div className="lw">
      <div className="lw-intro">
        <h2>What the agent is doing now</h2>
        One live card at the end of the transcript, fed by whatever the harness tells us while a step runs. It
        becomes the finished tool row when the step ends. Chips show which harness can feed it.
        <div className="lw-legend">
          <span><span className="lw-chip" data-q="live">live</span> updates while it runs</span>
          <span><span className="lw-chip">start</span> shown when the step starts</span>
          <span><span className="lw-chip" data-q="gap">gap</span> sent by the harness, dropped by Domios today</span>
        </div>
      </div>
      <div className="lw-grid">
        {CARDS.map((card) => (
          <div key={card.kind} className="lw-cell">
            <div className="lw-cell-label"><b>{card.title}</b></div>
            <LiveCard kind={card.kind} t={t} />
            <FeedChips feeds={card.feeds} />
          </div>
        ))}
      </div>
    </div>
  );
}

const SEQUENCE: CardKind[] = ["thinking", "search", "read", "edit", "command", "approval"];
const DONE: Record<CardKind, string> = {
  thinking: "Thought for 6s", search: "Searched for turn_stop_reason · 4 matches", read: "Read PluginTray.tsx", edit: "Edited MessageBubble.tsx  +3 −1",
  command: "Ran npx vitest run src/components", approval: "Pushed to integ/1.24", web: "", plan: "", agents: "", compact: "", retry: "", mcp: "",
};

export function LiveWorkInChat() {
  const t = useTick(1400);
  const step = Math.floor(t / 4) % SEQUENCE.length;
  const kind = SEQUENCE[step];
  return (
    <div className="lw lw-chat">
      <div className="lw-msg">Make chat turn errors look clean and tell the user what to do next.</div>
      <div className="lw-msg lw-muted">I'll find where stop reasons render, map them to plain copy, then run the focused tests.</div>
      {SEQUENCE.slice(0, step).map((k) => (
        <div key={k} className="lw-done"><Check size={13} className="lw-soft" />{DONE[k]}<span className="ok"><Check size={12} /></span></div>
      ))}
      <LiveCard kind={kind} t={t % 4} />
    </div>
  );
}

const Q_LABEL: Record<Feed, string> = { live: "live", start: "at start", gap: "dropped today", none: "—" };

export function LiveWorkMatrix() {
  return (
    <div className="lw">
      <div className="lw-intro">
        <h2>Which harness can feed which card</h2>
        From the provider adapters in Domios today. “Dropped today” means the harness already sends it and we can pick it up.
        <div className="lw-legend">
          <span><span className="lw-q" data-q="live" /> live</span>
          <span><span className="lw-q" data-q="start" /> at start</span>
          <span><span className="lw-q" data-q="gap" /> dropped today</span>
        </div>
      </div>
      <div className="lw-matrix-wrap"><table className="lw-matrix">
        <thead><tr><th>Card</th>{HARNESSES.map((h) => <th key={h}>{h}</th>)}<th>Note</th></tr></thead>
        <tbody>
          {CARDS.map((card) => (
            <tr key={card.kind}>
              <td>{card.title}</td>
              {card.feeds.map((f, i) => <td key={i} title={Q_LABEL[f]}><span className="lw-q" data-q={f} /></td>)}
              <td className="note">{card.note ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table></div>
    </div>
  );
}
