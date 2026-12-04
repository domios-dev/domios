import { useEffect, useRef, useState } from "react";
import { Button } from "../../../../../src/components/shared/Button";
import { PRESENCE_GESTURES, PRESENCE_STATES, PresenceDriver, ShaderStage, readTheme, reducedMotion, type PresenceGesture, type PresenceState } from "./kit";
import { Murmuration } from "./murmuration";
import { ATMOSPHERE, AURORA, LIQUID } from "./shaders";
import "./presence.css";

export const PRESENCE_CONCEPTS = ["atmosphere", "aurora", "murmuration", "liquid"] as const;
export type PresenceConcept = typeof PRESENCE_CONCEPTS[number];

export const CONCEPT_COPY: Record<PresenceConcept, { name: string; idea: string }> = {
  atmosphere: {
    name: "Atmosphere",
    idea: "Smoke in the theme's colours. It condenses where its attention is, drifts towards what needs you and exhales a ring when something is done. AI as weather, not a character.",
  },
  aurora: {
    name: "Aurora",
    idea: "Luminous ribbons with ray streaks. They braid and speed up while working, draw into one line to think, lean towards the edge that needs you, and a bright sweep passes when done.",
  },
  murmuration: {
    name: "Murmuration",
    idea: "A flock of light that drifts like starlings and briefly gathers into a meaning before letting go: a ring to think, a wave to work, a check for done, an arrow to what needs you, dust when quiet.",
  },
  liquid: {
    name: "Liquid light",
    idea: "Drops of iridescent liquid, thin-film colours from the theme. They merge into one drop to think, spread out to work, and ripple outwards on done.",
  },
};

const SIZES = {
  sidebar: { label: "Sidebar width", width: 272, height: 168 },
  chat: { label: "Chat width", width: 720, height: 200 },
} as const;
type SizeId = keyof typeof SIZES;

const HINT: Record<PresenceState, string> = {
  idle: "Two jobs finished while you were away",
  thinking: "Thinking about the deploy order",
  working: "Writing the release notes",
  done: "Release notes are out",
  needs: "Approve the deploy to staging",
  quiet: "Nothing new",
};

const STATE_LABEL: Record<PresenceState, string> = {
  idle: "Idle", thinking: "Thinking", working: "Working", done: "Done", needs: "Needs you", quiet: "Quiet",
};

const GESTURE_LABEL: Record<PresenceGesture, string> = { point: "Point", nod: "Nod", exhale: "Exhale" };

/** A short story through every state, so the concept can be judged as it would live through a task. */
const STORY: Array<[number, PresenceState | PresenceGesture]> = [
  [0, "idle"], [2.4, "thinking"], [5.4, "working"], [9.6, "point"], [10.6, "needs"], [13.8, "done"], [17.2, "idle"],
];

function PresenceSurface({ concept, size, driver }: { concept: PresenceConcept; size: SizeId; driver: PresenceDriver }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [failure, setFailure] = useState("");
  const { width, height } = SIZES[size];

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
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
    const still = reducedMotion();
    const frame = (now: number) => {
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      themeAge += dt;
      if (themeAge > 1) { theme = readTheme(element); themeAge = 0; }
      driver.step(still ? dt * 0.15 : dt);
      render(dt);
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => cancelAnimationFrame(raf);
  }, [concept, size, width, height, driver]);

  return failure
    ? <div className="ax-presence__failure" style={{ width, height }}>{failure}</div>
    : <canvas ref={canvas} className="ax-presence__canvas" style={{ width, height }} aria-hidden="true" />;
}

export function PresenceLab({ concept }: { concept: PresenceConcept }) {
  const [driver] = useState(() => new PresenceDriver());
  const [state, setState] = useState<PresenceState>("idle");
  const [size, setSize] = useState<SizeId>("sidebar");
  const [story, setStory] = useState(false);

  const apply = (next: PresenceState) => { driver.setState(next); setState(next); };

  useEffect(() => {
    if (!story) return;
    const timers = STORY.map(([at, step]) => window.setTimeout(() => {
      if ((PRESENCE_GESTURES as readonly string[]).includes(step)) driver.play(step as PresenceGesture);
      else apply(step as PresenceState);
    }, at * 1000));
    const end = window.setTimeout(() => setStory(false), 19000);
    return () => { timers.forEach(window.clearTimeout); window.clearTimeout(end); };
    // The story drives the shared driver; apply is stable for its lifetime.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [story, driver]);

  const { width } = SIZES[size];
  return <div className="ax-presence">
    <p className="ax-presence__idea">{CONCEPT_COPY[concept].idea}</p>
    <div className="ax-presence__controls">
      <div className="ax-presence__group" role="radiogroup" aria-label="Size">
        {(Object.keys(SIZES) as SizeId[]).map((id) => (
          <Button key={id} role="radio" aria-checked={size === id} size="sm" variant={size === id ? "accent" : "ghost"} onClick={() => setSize(id)}>{SIZES[id].label}</Button>
        ))}
      </div>
      <div className="ax-presence__group" role="radiogroup" aria-label="State">
        {PRESENCE_STATES.map((id) => (
          <Button key={id} role="radio" aria-checked={state === id} size="sm" variant={state === id ? "accent" : "ghost"} onClick={() => apply(id)}>{STATE_LABEL[id]}</Button>
        ))}
      </div>
      <div className="ax-presence__group" aria-label="Gestures">
        {PRESENCE_GESTURES.map((id) => <Button key={id} size="sm" variant="ghost" onClick={() => driver.play(id)}>{GESTURE_LABEL[id]}</Button>)}
        <Button size="sm" variant="primary" loading={story} onClick={() => setStory(true)}>Play a task</Button>
      </div>
    </div>

    <div className={`ax-presence__frame ax-presence__frame--${size}`} style={{ width: width + 8 }}>
      <div className="sidebar-team-unit ax-presence__card">
        <PresenceSurface key={`${concept}-${size}`} concept={concept} size={size} driver={driver} />
        <div className="ax-presence__caption">
          <span className="sidebar-team-name">Rollo</span>
          <span key={state} className="ax-presence__hint">{HINT[state]}</span>
        </div>
      </div>
    </div>
  </div>;
}
