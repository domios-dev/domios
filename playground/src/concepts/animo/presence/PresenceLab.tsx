import { useEffect, useRef, useState } from "react";
import { Button } from "../../../../../src/components/shared/Button";
import { PRESENCE_GESTURES, PRESENCE_STATES, PresenceDriver, ShaderStage, readTheme, reducedMotion, type PresenceGesture, type PresenceState } from "./kit";
import { Murmuration } from "./murmuration";
import { ATMOSPHERE, AURORA, LIQUID } from "./shaders";
import "./presence.css";

export const PRESENCE_CONCEPTS = ["murmuration", "atmosphere", "aurora", "liquid"] as const;
export type PresenceConcept = typeof PRESENCE_CONCEPTS[number];

export const CONCEPT_COPY: Record<PresenceConcept, { name: string; idea: string }> = {
  murmuration: { name: "Murmuration", idea: "A flock of light. Drifts like a slow galaxy, then lays itself into the sign." },
  atmosphere: { name: "Atmosphere", idea: "Smoke in the theme's colours. Condenses into the sign, like skywriting." },
  aurora: { name: "Aurora", idea: "Luminous ribbons. Their light gathers into the sign while they dim." },
  liquid: { name: "Liquid light", idea: "Iridescent drops. They flow together into the sign and part again." },
};

const SIZES = {
  sidebar: { label: "Sidebar width", width: 272, height: 168 },
  chat: { label: "Chat width", width: 720, height: 200 },
} as const;
export type SizeId = keyof typeof SIZES;

const HINT: Record<PresenceState, string> = {
  idle: "Two jobs finished while you were away",
  thinking: "Thinking about the deploy order",
  working: "Writing the release notes",
  done: "Release notes are out",
  needs: "Approve the deploy to staging",
  quiet: "Nothing new",
};

/** Each state's button says the state and the sign it forms, so the vocabulary is learnt by using it. */
const STATE_LABEL: Record<PresenceState, string> = {
  idle: "Idle", thinking: "Thinking · •••", working: "Working · ───", done: "Done · ✓", needs: "Needs you · →", quiet: "Quiet",
};

const GESTURE_LABEL: Record<PresenceGesture, string> = { point: "Point", nod: "Nod", exhale: "Exhale" };

/** A short story through every state, so the concepts can be judged as they would live through a task. */
const STORY: Array<[number, PresenceState | PresenceGesture]> = [
  [0, "idle"], [2.4, "thinking"], [5.6, "working"], [12, "point"], [13, "needs"], [16.4, "done"], [20, "idle"],
];

function PresenceSurface({ concept, size, driver }: { concept: PresenceConcept; size: SizeId; driver: PresenceDriver }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failure, setFailure] = useState("");
  const { width, height } = SIZES[size];

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    element.width = Math.round(width * dpr);
    element.height = Math.round(height * dpr);
    let theme = readTheme(element);
    let render: (dt: number) => void;
    try {
      if (concept === "murmuration") {
        const flock = new Murmuration(element, size === "chat" ? 1100 : 650);
        render = (dt) => flock.draw(driver, theme, dt);
      } else {
        const stage = new ShaderStage(element, concept === "atmosphere" ? ATMOSPHERE : concept === "aurora" ? AURORA : LIQUID);
        render = () => stage.draw(driver, theme);
      }
    } catch (error) {
      setFailure((error as Error).message);
      return;
    }
    let raf = 0;
    let last = performance.now();
    let themeAge = 0;
    let visible = true;
    const still = reducedMotion();
    // Off-screen surfaces stop drawing, so the page stays light enough to scroll smoothly.
    const observer = new IntersectionObserver(([entry]) => { visible = entry?.isIntersecting ?? true; });
    observer.observe(element);
    const frame = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      if (visible && !document.hidden) {
        themeAge += dt;
        if (themeAge > 1) { theme = readTheme(element); themeAge = 0; }
        driver.advance(now, still);
        render(dt);
      }
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => { cancelAnimationFrame(raf); observer.disconnect(); };
  }, [concept, size, width, height, driver]);

  return failure
    ? <div className="ax-presence__failure" style={{ width, height }}>{failure}</div>
    : <canvas ref={canvas} className="ax-presence__canvas" style={{ width, height }} aria-hidden="true" />;
}

/** All four concepts on one board, driven by one set of states and gestures, so they compare side by side. */
export function PresenceBoard({ size: initialSize = "sidebar" }: { size?: SizeId }) {
  const [driver] = useState(() => new PresenceDriver());
  const [state, setState] = useState<PresenceState>("idle");
  const [size, setSize] = useState<SizeId>(initialSize);
  const [story, setStory] = useState(false);

  const apply = (next: PresenceState) => { driver.setState(next); setState(next); };

  useEffect(() => {
    if (!story) return;
    const timers = STORY.map(([at, step]) => window.setTimeout(() => {
      if ((PRESENCE_GESTURES as readonly string[]).includes(step)) driver.play(step as PresenceGesture);
      else apply(step as PresenceState);
    }, at * 1000));
    const end = window.setTimeout(() => setStory(false), 22000);
    return () => { timers.forEach(window.clearTimeout); window.clearTimeout(end); };
    // The story drives the shared driver; apply is stable for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [story, driver]);

  const { width } = SIZES[size];
  return <div className="ax-presence">
    <div className="ax-presence__controls">
      <div className="ax-presence__group" role="radiogroup" aria-label="State">
        {PRESENCE_STATES.map((id) => (
          <Button key={id} role="radio" aria-checked={state === id} size="sm" variant={state === id ? "accent" : "ghost"} onClick={() => apply(id)}>{STATE_LABEL[id]}</Button>
        ))}
      </div>
      <div className="ax-presence__group" aria-label="Gestures and size">
        {PRESENCE_GESTURES.map((id) => <Button key={id} size="sm" variant="ghost" onClick={() => driver.play(id)}>{GESTURE_LABEL[id]}</Button>)}
        <Button size="sm" variant="primary" loading={story} onClick={() => setStory(true)}>Play a task</Button>
        <span className="ax-presence__spacer" />
        {(Object.keys(SIZES) as SizeId[]).map((id) => (
          <Button key={id} role="radio" aria-checked={size === id} size="sm" variant={size === id ? "accent" : "ghost"} onClick={() => setSize(id)}>{SIZES[id].label}</Button>
        ))}
      </div>
    </div>

    <div className="ax-presence__board" data-size={size}>
      {PRESENCE_CONCEPTS.map((concept) => (
        <figure key={concept} className="ax-presence__item" style={{ width: width + 8 }}>
          <figcaption><b>{CONCEPT_COPY[concept].name}</b> {CONCEPT_COPY[concept].idea}</figcaption>
          <div className="ax-presence__frame">
            <div className="sidebar-team-unit ax-presence__card">
              <PresenceSurface key={`${concept}-${size}`} concept={concept} size={size} driver={driver} />
              <div className="ax-presence__caption">
                <span className="sidebar-team-name">Rollo</span>
                <span key={state} className="ax-presence__hint">{HINT[state]}</span>
              </div>
            </div>
          </div>
        </figure>
      ))}
    </div>
  </div>;
}
