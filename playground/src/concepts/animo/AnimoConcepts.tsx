import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import "./animoConcepts.css";

/**
 * Faceless sketches for the General assistant's presence. No eyes, no mascot: each concept expresses state
 * through the plate's own material (light, shape, rhythm, text). Every concept is shown in the shipped plate
 * markup in the same five states, so they compare on behaviour alone.
 */

export const STATES = ["idle", "working", "done", "needs", "quiet"] as const;
export type PresenceState = typeof STATES[number];

const STATE_LABEL: Record<PresenceState, string> = {
  idle: "Idle", working: "Working", done: "Done", needs: "Needs you", quiet: "Quiet",
};

const HINT: Record<PresenceState, string> = {
  idle: "Two jobs finished while you were away",
  working: "Writing the release notes",
  done: "Release notes are out",
  needs: "Approve the deploy to staging",
  quiet: "Nothing new",
};

export const CONCEPTS = ["edge", "island", "glyph", "bars", "halo", "line"] as const;
export type ConceptId = typeof CONCEPTS[number];

/* ---------- Glyph matrix: a 7×7 grid of dots that draws tiny pictograms, like a phone's back-light glyphs ---------- */

const N = 7;
const at = (r: number, c: number) => r * N + c;
const RING = [
  ...[1, 2, 3, 4, 5].map((c) => at(0, c)), ...[1, 2, 3, 4, 5].map((r) => at(r, 6)),
  ...[5, 4, 3, 2, 1].map((c) => at(6, c)), ...[5, 4, 3, 2, 1].map((r) => at(r, 0)),
];
const CHECK = [at(3, 0), at(4, 1), at(5, 2), at(4, 3), at(3, 4), at(2, 5), at(1, 6)];
const BANG = [at(0, 3), at(1, 3), at(2, 3), at(3, 3), at(4, 3), at(6, 3)];
const CENTER = [at(3, 3)];
const CROSS = [at(2, 3), at(4, 3), at(3, 2), at(3, 4)];

function glyphFrames(state: PresenceState): number[][] {
  switch (state) {
    case "working": return RING.map((_, i) => [RING[i], RING[(i + 1) % RING.length], RING[(i + 2) % RING.length]]);
    case "done": return [...CHECK.map((_, i) => CHECK.slice(0, i + 1)), ...Array(10).fill(CHECK), [], [], ...Array(2).fill(CENTER)];
    case "needs": return [BANG, BANG, BANG, BANG, [], []];
    case "quiet": return [[]];
    default: return [CENTER, CENTER, CENTER, [...CENTER, ...CROSS], [...CENTER, ...CROSS], CENTER];
  }
}

function GlyphMatrix({ state }: { state: PresenceState }) {
  const frames = glyphFrames(state);
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    if (frames.length < 2 || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const timer = window.setInterval(() => setFrame((value) => (value + 1) % frames.length), state === "working" ? 70 : 160);
    return () => window.clearInterval(timer);
  }, [frames.length, state]);
  const lit = new Set(frames[frame % frames.length]);
  return <svg className="ax-glyph" data-state={state} viewBox="0 0 70 70" aria-hidden="true">
    {Array.from({ length: N * N }, (_, i) => (
      <circle key={i} cx={5 + (i % N) * 10} cy={5 + Math.floor(i / N) * 10} r={3.2} data-lit={lit.has(i) ? "" : undefined} />
    ))}
  </svg>;
}

/* ---------- Slot contents per concept ---------- */

function DomiosMark() {
  return <svg className="ax-mark" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 20V11a6 6 0 0 1 12 0v9" /></svg>;
}

function Slot({ concept, state }: { concept: ConceptId; state: PresenceState }) {
  switch (concept) {
    case "glyph": return <GlyphMatrix state={state} />;
    case "bars": return <span className="ax-bars" data-state={state} aria-hidden="true"><i /><i /><i /><i /></span>;
    case "halo": return <span className="ax-halo" data-state={state} aria-hidden="true"><i /></span>;
    case "island": return <span className="ax-island-home" aria-hidden="true" />;
    default: return <span className="ax-tile" aria-hidden="true"><DomiosMark /></span>;
  }
}

/** The island is the slot itself opening into a capsule that carries the message, then closing again. */
function Island({ state }: { state: PresenceState }) {
  const content: Record<PresenceState, ReactNode> = {
    idle: <><span className="ax-island__dot" />2 jobs finished</>,
    working: <><span className="ax-island__spin" />Writing notes<span className="ax-island__meter"><i /></span></>,
    done: <><svg className="ax-island__check" viewBox="0 0 16 16"><path d="M3 8.5 6.5 12 13 4.5" /></svg>Release notes are out</>,
    needs: <><span className="ax-island__dot ax-island__dot--warn" />Approve deploy</>,
    quiet: null,
  };
  return <span className="ax-island" data-state={state} aria-hidden="true">
    <span className="ax-island__content">{content[state]}</span>
  </span>;
}

function Plate({ concept, state }: { concept: ConceptId; state: PresenceState }) {
  return <div className="sidebar-team-unit ax-plate" data-concept={concept} data-state={state}>
    {concept === "edge" && <span className="ax-edge" aria-hidden="true" />}
    <div className="sidebar-team-header">
      <div className="sidebar-team-card-visual">
        <span className="ax-slot"><Slot concept={concept} state={state} /></span>
        <div className="sidebar-team-title-block">
          <span className="sidebar-team-title-row"><span className="sidebar-team-name">Rollo</span></span>
          <span className="ax-hint" data-text={HINT[state]}>{HINT[state]}</span>
        </div>
      </div>
    </div>
    {concept === "island" && <Island state={state} />}
  </div>;
}

const CONCEPT_NOTES: Record<ConceptId, { name: string; idea: string }> = {
  edge: { name: "Edge light", idea: "The plate's own border carries a soft light. It sweeps while working, flashes once when done and glows warm when it needs you." },
  island: { name: "Island", idea: "The slot opens into a capsule that carries one short message, then closes again, like a phone's live island." },
  glyph: { name: "Glyph", idea: "A 7×7 dot matrix that draws tiny pictograms: a spinner, a check drawn stroke by stroke, a blinking mark. Like GIFs it picks itself." },
  bars: { name: "Pulse", idea: "Four bars, like a voice level. Low and slow at rest, rolling while working, all up for done, two amber beats for you." },
  halo: { name: "Halo", idea: "A small swirl of colour, like a voice assistant listening. State is only its speed, size and palette." },
  line: { name: "Living line", idea: "No figure at all: the hint line itself is alive. It types in, shimmers while working, ticks when done and underlines what needs you." },
};

export function AnimoConcept({ concept }: { concept: ConceptId }) {
  return <div className="ax-concept">
    <p className="ax-concept__idea">{CONCEPT_NOTES[concept].idea}</p>
    <div className="ax-concept__states">
      {STATES.map((state) => <figure key={state} className="ax-concept__state">
        <figcaption>{STATE_LABEL[state]}</figcaption>
        <div className="gallery-sidebar ax-concept__sidebar" style={{ "--ax-delay": `${STATES.indexOf(state) * -0.4}s` } as CSSProperties}>
          <Plate concept={concept} state={state} />
        </div>
      </figure>)}
    </div>
  </div>;
}

export function conceptLabel(concept: ConceptId) {
  return CONCEPT_NOTES[concept].name;
}
