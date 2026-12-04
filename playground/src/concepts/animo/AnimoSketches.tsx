import type { ReactNode } from "react";
import "./animoSketches.css";

/**
 * Flat sketches of candidate creatures for the assistant's presence, before any 3D work. Each direction draws the
 * same five expressions so the shapes can be compared on character alone.
 */

export const SKETCH_EXPRESSIONS = ["idle", "wink", "think", "done", "answer"] as const;
export type SketchExpression = typeof SKETCH_EXPRESSIONS[number];

const INK = "var(--ct-bg)";

/** Two eyes centred on (cx, cy); every direction shares them so the faces read as one family. */
function Eyes({ cx, cy, gap = 13, size = 1, expression, ink = INK }: { cx: number; cy: number; gap?: number; size?: number; expression: SketchExpression; ink?: string }) {
  const left = cx - gap / 2;
  const right = cx + gap / 2;
  const rx = 2.6 * size;
  const ry = 4.2 * size;
  const happy = (x: number) => <path d={`M${x - 4 * size} ${cy + 1.5 * size} Q${x} ${cy - 4 * size} ${x + 4 * size} ${cy + 1.5 * size}`} fill="none" stroke={ink} strokeWidth={2.4 * size} strokeLinecap="round" />;
  if (expression === "done") return <g>{happy(left)}{happy(right)}</g>;
  if (expression === "wink") {
    return <g>
      <ellipse cx={left} cy={cy} rx={rx} ry={ry} fill={ink} />
      <path d={`M${right - 4 * size} ${cy} L${right + 4 * size} ${cy}`} stroke={ink} strokeWidth={2.4 * size} strokeLinecap="round" />
      <path d={`M${cx - 4 * size} ${cy + 9 * size} Q${cx} ${cy + 12.5 * size} ${cx + 4 * size} ${cy + 9 * size}`} fill="none" stroke={ink} strokeWidth={2 * size} strokeLinecap="round" />
    </g>;
  }
  const look = expression === "think" ? { dx: 2.2 * size, dy: -2.4 * size } : { dx: 0, dy: 0 };
  return <g className="animo-sketch-blink">
    <ellipse cx={left + look.dx} cy={cy + look.dy} rx={rx} ry={ry} fill={ink} />
    <ellipse cx={right + look.dx} cy={cy + look.dy} rx={rx} ry={ry} fill={ink} />
  </g>;
}

/** Shared props drawn outside the body: thought dots, the done check and the answer chip. */
function Extras({ expression, x = 78, y = 20 }: { expression: SketchExpression; x?: number; y?: number }) {
  if (expression === "think") {
    return <g className="animo-sketch-think" fill="var(--ct-muted-fg)">
      <circle cx={x - 8} cy={y + 4} r={2.2} /><circle cx={x - 1} cy={y} r={2.8} /><circle cx={x + 7} cy={y - 5} r={3.4} />
    </g>;
  }
  if (expression === "done") {
    return <path className="animo-sketch-pop" d={`M${x - 7} ${y} L${x - 2} ${y + 5} L${x + 8} ${y - 6}`} fill="none" stroke="var(--ct-green)" strokeWidth={3.4} strokeLinecap="round" strokeLinejoin="round" />;
  }
  return null;
}

type Direction = { id: string; name: string; idea: string; draw: (expression: SketchExpression) => ReactNode };

export const SKETCH_DIRECTIONS: Direction[] = [
  {
    id: "orb",
    name: "Orb",
    idea: "A soft glowing ball with two eyes. Today's 3D draft, flattened.",
    draw: (expression) => <>
      <defs>
        <radialGradient id="animo-orb" cx="40%" cy="35%" r="70%">
          <stop offset="0" stopColor="color-mix(in srgb, var(--ct-accent) 40%, white)" />
          <stop offset="1" stopColor="var(--ct-accent)" />
        </radialGradient>
      </defs>
      <circle className="animo-sketch-breathe" cx="50" cy="54" r="32" fill="url(#animo-orb)" />
      {expression === "answer"
        ? <g><path d="M50 36 L66 64 L34 64 Z" fill={INK} opacity="0.85" /><text x="50" y="59" textAnchor="middle" className="animo-sketch-answer">Yes</text></g>
        : <Eyes cx={50} cy={50} gap={16} size={1.2} expression={expression} />}
      <Extras expression={expression} />
    </>,
  },
  {
    id: "cloud",
    name: "Cloud",
    idea: "A small puffy cloud. Feels light and friendly; drifts while it thinks.",
    draw: (expression) => <>
      <path className="animo-sketch-breathe" d="M28 70 C14 70 12 52 25 49 C24 35 40 29 48 38 C53 26 72 28 73 42 C86 42 89 60 79 66 C77 69 74 70 70 70 Z"
        fill="color-mix(in srgb, var(--ct-accent) 32%, var(--ct-surface))" stroke="var(--ct-accent)" strokeWidth="2" />
      {expression === "answer"
        ? <text x="51" y="61" textAnchor="middle" className="animo-sketch-answer animo-sketch-answer--fg">Yes</text>
        : <Eyes cx={51} cy={55} gap={15} expression={expression} ink="var(--ct-fg)" />}
      <Extras expression={expression} x={82} y={24} />
    </>,
  },
  {
    id: "dots",
    name: "Dots",
    idea: "Three dots that rearrange into faces, like the typing dots come alive. No body at all.",
    draw: (expression) => {
      const dot = (cx: number, cy: number, r = 6) => <circle cx={cx} cy={cy} r={r} fill="var(--ct-accent)" />;
      if (expression === "think") return <g className="animo-sketch-wave">{dot(30, 54)}{dot(50, 54)}{dot(70, 54)}</g>;
      if (expression === "done") return <g>{dot(34, 54, 5)}{dot(46, 64, 5)}{dot(68, 40, 5)}<path d="M34 54 L46 64 L68 40" fill="none" stroke="var(--ct-accent)" strokeWidth="3" opacity="0.5" /></g>;
      if (expression === "wink") return <g>{dot(38, 46)}<rect x="56" y="43" width="14" height="5" rx="2.5" fill="var(--ct-accent)" />{dot(50, 68, 4)}</g>;
      if (expression === "answer") return <g>{dot(50, 36, 5)}{dot(50, 52, 5)}{dot(50, 70, 7)}</g>;
      return <g className="animo-sketch-breathe">{dot(38, 46)}{dot(62, 46)}{dot(50, 68, 4)}</g>;
    },
  },
  {
    id: "ring",
    name: "Ring",
    idea: "The Team card's status donut, alive. Sits in the same slot, so the sidebar stays one family.",
    draw: (expression) => <>
      <circle cx="50" cy="52" r="30" fill="none" stroke="color-mix(in srgb, var(--ct-fg) 14%, transparent)" strokeWidth="7" />
      {/* The start angle sits on a wrapper, so the CSS motion on the arc never replaces it. */}
      <g transform="rotate(-90 50 52)">
        <circle className={expression === "think" ? "animo-sketch-spin" : undefined} cx="50" cy="52" r="30" fill="none" stroke="var(--ct-accent)" strokeWidth="7"
          strokeLinecap="round" strokeDasharray={expression === "done" ? "189 0" : "120 69"} />
      </g>
      {expression === "answer"
        ? <text x="50" y="57" textAnchor="middle" className="animo-sketch-answer animo-sketch-answer--fg">Yes</text>
        : <Eyes cx={50} cy={50} gap={14} expression={expression} ink="var(--ct-fg)" />}
      {expression !== "done" && <Extras expression={expression} x={84} y={20} />}
    </>,
  },
  {
    id: "eightball",
    name: "8-ball",
    idea: "A dark ball with a window. The face lives in the window; it turns to answer yes or no.",
    draw: (expression) => <>
      <circle cx="50" cy="54" r="32" fill="color-mix(in srgb, var(--ct-fg) 10%, #05070a)" />
      <circle cx="50" cy="52" r="17" fill={expression === "answer" ? "#1b1440" : "var(--ct-accent)"} />
      {expression === "answer"
        ? <g><path d="M50 40 L62 60 L38 60 Z" fill="color-mix(in srgb, var(--ct-accent) 55%, #1b1440)" /><text x="50" y="57" textAnchor="middle" className="animo-sketch-answer">Yes</text></g>
        : <Eyes cx={50} cy={52} gap={11} size={0.85} expression={expression} />}
      <ellipse cx="38" cy="34" rx="8" ry="4" fill="white" opacity="0.12" transform="rotate(-30 38 34)" />
      <Extras expression={expression} />
    </>,
  },
  {
    id: "arch",
    name: "Arch",
    idea: "The Domios mark with eyes peeking under it. The brand itself becomes the assistant.",
    draw: (expression) => <>
      <path className="animo-sketch-breathe" d="M26 78 L26 50 C26 30 74 30 74 50 L74 78" fill="none" stroke="var(--ct-accent)" strokeWidth="10" strokeLinecap="round" />
      {expression === "answer"
        ? <text x="50" y="66" textAnchor="middle" className="animo-sketch-answer animo-sketch-answer--fg">Yes</text>
        : <Eyes cx={50} cy={60} gap={14} expression={expression} ink="var(--ct-fg)" />}
      <Extras expression={expression} x={84} y={22} />
    </>,
  },
];

export function AnimoSketch({ direction, expression, size }: { direction: Direction; expression: SketchExpression; size: number }) {
  return <svg className="animo-sketch" width={size} height={size} viewBox="0 0 100 100" role="img" aria-label={`${direction.name}, ${expression}`}>
    {direction.draw(expression)}
  </svg>;
}

/** The plate slot at the real 34px size, beside the name and a hint, to judge legibility where it will live. */
function PlateSample({ direction }: { direction: Direction }) {
  return <div className="sidebar-team-unit animo-sketch-plate">
    <div className="sidebar-team-header">
      <div className="sidebar-team-card-visual">
        <span className="animo-sketch-plate__slot"><AnimoSketch direction={direction} expression="idle" size={34} /></span>
        <div className="sidebar-team-title-block">
          <span className="sidebar-team-title-row"><span className="sidebar-team-name">Rollo</span></span>
          <span className="animo-sketch-plate__line">Two jobs finished while you were away</span>
        </div>
      </div>
    </div>
  </div>;
}

/* ---------- Space: one liquid creature that knows the space it lives in and uses it ----------
   Home is the plate's 34px slot, in the slot's own rounded shape rather than a ball. From there it can flow
   along the plate, hide behind its edge, become the plate's outline, flood it, split, or turn into a rail in the
   chat. Every scene starts and ends at home, so a behaviour reads as "it went out, did something, came back". */

export const SPACE_SCENES = [
  { id: "rest", name: "Rest", idea: "Home: the slot's own shape, breathing. Not a ball; it takes the form of its space." },
  { id: "stretch", name: "Stretch · working", idea: "Flows along the plate's lower edge as a living progress line, eyes riding the front." },
  { id: "peek", name: "Peek · quiet", idea: "Slips behind the plate's edge in the corner and only its eyes stay up. Nothing to say." },
  { id: "wrap", name: "Wrap · needs you", idea: "Becomes the plate's outline and runs around it once, then settles back. Attention without a badge." },
  { id: "fill", name: "Fill · done", idea: "Floods the whole plate softly behind the text for a moment, then drains back into the slot." },
  { id: "split", name: "Split · delegating", idea: "Buds off small drops that travel right: one per agent it handed work to." },
  { id: "rail", name: "Rail · in its chat", idea: "Inside its own message it becomes a thin rail beside the text; the eyes sit on top." },
] as const;
export type SpaceSceneId = typeof SPACE_SCENES[number]["id"];

function SpaceEyes({ className }: { className: string }) {
  return <g className={className}>
    <ellipse cx="25" cy="38" rx="2.4" ry="3.8" fill="var(--ct-bg)" />
    <ellipse cx="37" cy="38" rx="2.4" ry="3.8" fill="var(--ct-bg)" />
  </g>;
}

export function AnimoSpaceScene({ scene }: { scene: SpaceSceneId }) {
  const clipId = `animo-plate-clip-${scene}`;
  if (scene === "rail") {
    return <svg className="animo-space" data-scene={scene} viewBox="0 0 280 76" role="img" aria-label="Rail in its chat">
      <rect x="2" y="2" width="276" height="72" rx="10" className="animo-space__chat" />
      <rect x="44" y="18" width="190" height="7" rx="3.5" className="animo-space__text" />
      <rect x="44" y="33" width="214" height="7" rx="3.5" className="animo-space__text" />
      <rect x="44" y="48" width="150" height="7" rx="3.5" className="animo-space__text" />
      <rect className="animo-space__body animo-space__body--rail" />
      <SpaceEyes className="animo-space__eyes animo-space__eyes--rail" />
    </svg>;
  }
  return <svg className="animo-space" data-scene={scene} viewBox="0 0 280 76" role="img" aria-label={scene}>
    <defs><clipPath id={clipId}><rect x="2" y="2" width="276" height="72" rx="10" /></clipPath></defs>
    <rect x="2" y="2" width="276" height="72" rx="10" className="animo-space__plate" />
    <g clipPath={`url(#${clipId})`}>
      {scene === "wrap" && <rect x="3" y="3" width="274" height="70" rx="9.5" className="animo-space__outline" pathLength={100} />}
      {scene === "split" && <>
        <rect className="animo-space__drop animo-space__drop--a" />
        <rect className="animo-space__drop animo-space__drop--b" />
      </>}
      <rect className={`animo-space__body animo-space__body--${scene}`} />
      <SpaceEyes className={`animo-space__eyes animo-space__eyes--${scene}`} />
    </g>
    {/* The text stays above the creature, so flooding the plate never hides what the plate says. */}
    <text x="58" y="35" className="animo-space__name">Rollo</text>
    <text x="58" y="51" className="animo-space__hint">Two jobs finished while you were away</text>
  </svg>;
}

export function AnimoSketchBoard({ view }: { view: "board" | "plate" | "space" }) {
  if (view === "space") {
    return <div className="animo-space-board">
      {SPACE_SCENES.map((scene) => <div key={scene.id} className="animo-space-board__item">
        <AnimoSpaceScene scene={scene.id} />
        <div className="animo-sketch-board__head">
          <span className="animo-sketch-board__name">{scene.name}</span>
          <span className="animo-sketch-board__idea">{scene.idea}</span>
        </div>
      </div>)}
    </div>;
  }
  if (view === "plate") {
    return <div className="gallery-sidebar animo-sketch-plates">
      {SKETCH_DIRECTIONS.map((direction) => <div key={direction.id} className="animo-sketch-plates__item">
        <span className="animo-sketch-board__name">{direction.name}</span>
        <PlateSample direction={direction} />
      </div>)}
    </div>;
  }
  return <div className="animo-sketch-board">
    <span />
    {SKETCH_EXPRESSIONS.map((expression) => <span key={expression} className="animo-sketch-board__col">{expression}</span>)}
    {SKETCH_DIRECTIONS.map((direction) => <div key={direction.id} className="animo-sketch-board__row">
      <div className="animo-sketch-board__head">
        <span className="animo-sketch-board__name">{direction.name}</span>
        <span className="animo-sketch-board__idea">{direction.idea}</span>
      </div>
      {SKETCH_EXPRESSIONS.map((expression) => <AnimoSketch key={expression} direction={direction} expression={expression} size={72} />)}
    </div>)}
  </div>;
}
