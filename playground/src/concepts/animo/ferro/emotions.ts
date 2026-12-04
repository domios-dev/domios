/**
 * Emotions for a faceless presence, in the spirit of the animators' flour-sack exercise: no face, only posture,
 * weight and timing. Each emotion sits on Russell's circumplex (valence × arousal) and is expressed as a body
 * posture of the ferrofluid. Intensity (soft, medium, strong) scales how far the body departs from rest.
 */

export interface Body {
  radius: number;  // overall size
  squash: number;  // < 1 sinks and widens, > 1 stands tall
  rise: number;    // vertical offset of the body
  lean: number;    // shear; positive leans towards the user (right)
  spike: number;   // height of the field spikes
  sharp: number;   // spike sharpness (higher is finer)
  tremor: number;  // fine surface trembling
  bounce: number;  // rhythmic hop
  sway: number;    // side to side travel
  reach: number;   // one tendril reaching out
  reachX: number;  // tendril direction
  reachY: number;
  hesitate: number; // the tendril extends and retracts
  split: number;   // a droplet buds off and circles
  glow: number;    // aura strength
  speed: number;   // tempo of everything
  breath: number;  // slow breathing
  shift: number;   // horizontal travel of the whole body
  sides: number;   // two side tendrils, like arms (shrug, open arms)
  // Symbols the liquid makes of itself, the strongest cue of all.
  question: number; // a "?" hook floats above; the drop is its dot
  exclaim: number;  // a "!" bar floats above; the drop is its dot
  tear: number;     // a drop falls from the lower side
  sweat: number;    // a bead slides down the upper side
  bubbles: number;  // small bubbles rise and vanish
  sparkle: number;  // little droplets pop up like confetti
  ripple: number;   // rings spread on the floor
  // Motion signatures.
  tilt: number;     // head tilt from side to side
  pace: number;     // nervous pacing left and right
}

export const REST: Body = {
  radius: 0.56, squash: 1, rise: 0, lean: 0, spike: 0, sharp: 30, tremor: 0, bounce: 0, sway: 0,
  reach: 0, reachX: 0.7, reachY: 0.6, hesitate: 0, split: 0, glow: 0.25, speed: 0.7, breath: 1, shift: 0, sides: 0,
  question: 0, exclaim: 0, tear: 0, sweat: 0, bubbles: 0, sparkle: 0, ripple: 0, tilt: 0, pace: 0,
};

/** Mood colours follow common emotion-colour associations, taken from the theme's own palette. */
export type MoodColor = "joy" | "excite" | "good" | "play" | "calm" | "accent" | "focus" | "surprise" | "unsure" | "worry" | "sad" | "sleep";

export interface Emotion {
  id: string;
  name: string;
  /** Russell circumplex position: valence (-1 unpleasant .. 1 pleasant), arousal (-1 calm .. 1 activated). */
  valence: number;
  arousal: number;
  mood: MoodColor;
  /** The posture at full (strong) intensity; anything omitted stays at rest. */
  body: Partial<Body>;
  /** What the assistant might be saying while it feels this, to judge the match. */
  line: string;
  /** A one-off burst when the emotion starts (surprise). */
  burst?: boolean;
}

/*
 * Each feeling is told three ways at once, so it reads even at a glance:
 *   a symbol the liquid makes of itself (?, !, a tear, a bead of sweat, bubbles, confetti, ripples),
 *   a motion signature (head tilt, pacing, hops, sinking), and a mood colour reflected in the metal.
 */
export const EMOTIONS: Emotion[] = [
  { id: "excited", name: "Excited", valence: 0.65, arousal: 0.9, mood: "excite", line: "It works! All 57 tests pass", body: { spike: 0.26, sharp: 60, tremor: 0.3, bounce: 0.2, sparkle: 1, glow: 1, speed: 2.6 } },
  { id: "happy", name: "Happy", valence: 0.85, arousal: 0.45, mood: "joy", line: "Release notes are out", body: { bounce: 0.14, tilt: 0.12, sparkle: 0.55, glow: 0.85, speed: 1.7, rise: 0.04 } },
  { id: "proud", name: "Proud", valence: 0.6, arousal: 0.15, mood: "good", line: "Shipped the whole plan, clean", body: { rise: 0.12, squash: 1.3, radius: 0.58, sparkle: 0.3, glow: 0.9, speed: 0.6 } },
  { id: "playful", name: "Playful", valence: 0.5, arousal: 0.65, mood: "play", line: "Want to see a trick with the logs?", body: { sway: 0.55, split: 0.8, bounce: 0.06, tilt: 0.15, glow: 0.7, speed: 1.4 } },
  { id: "calm", name: "Calm", valence: 0.55, arousal: -0.6, mood: "calm", line: "Everything is in order", body: { breath: 1.6, ripple: 1, glow: 0.5, speed: 0.35 } },
  { id: "curious", name: "Curious", valence: 0.2, arousal: 0.35, mood: "accent", line: "Interesting, the build got faster", body: { lean: 0.16, tilt: 0.3, reach: 0.32, reachX: 0.95, reachY: 0.2, glow: 0.65, speed: 1 } },
  { id: "question", name: "Wants to ask", valence: 0.05, arousal: 0.55, mood: "accent", line: "Can I ask about the deploy order?", body: { question: 1, radius: 0.3, rise: -0.55, bounce: 0.03, glow: 0.85, speed: 1.2 } },
  { id: "focused", name: "Focused", valence: 0, arousal: 0.15, mood: "focus", line: "Working through the migration", body: { radius: 0.46, tremor: 0.2, spike: 0.035, sharp: 140, glow: 0.55, speed: 2 } },
  { id: "surprised", name: "Surprised", valence: 0.05, arousal: 0.95, mood: "surprise", line: "Oh, the server answered in 3 ms", burst: true, body: { exclaim: 1, radius: 0.32, rise: -0.5, glow: 1, speed: 0.5 } },
  { id: "unsure", name: "Unsure", valence: -0.3, arousal: 0.1, mood: "unsure", line: "Not sure this is what you meant", body: { question: 0.62, radius: 0.32, rise: -0.5, pace: 0.05, tilt: 0.14, glow: 0.45, speed: 0.8 } },
  { id: "concerned", name: "Concerned", valence: -0.6, arousal: 0.35, mood: "worry", line: "The disk is nearly full", body: { squash: 0.86, tremor: 0.35, sweat: 1, pace: 0.12, glow: 0.65, speed: 1.2 } },
  { id: "sorry", name: "Sorry", valence: -0.7, arousal: -0.45, mood: "sad", line: "I broke the build, fixing it now", body: { radius: 0.46, squash: 0.76, rise: -0.16, lean: -0.18, tear: 1, glow: 0.5, speed: 0.45 } },
  { id: "sleepy", name: "Sleepy", valence: 0.1, arousal: -0.9, mood: "sleep", line: "Nothing new for a while", body: { squash: 0.8, rise: -0.1, breath: 2, bubbles: 1, glow: 0.3, speed: 0.25 } },
];

export const INTENSITIES = { soft: 0.35, medium: 0.68, strong: 1 } as const;
export type Intensity = keyof typeof INTENSITIES;

export function bodyFor(emotion: Emotion, intensity: number): Body {
  const out = { ...REST };
  for (const key of Object.keys(emotion.body) as (keyof Body)[]) {
    const target = emotion.body[key]!;
    // Direction of a reach is not scaled, only how far it reaches.
    out[key] = key === "reachX" || key === "reachY" ? target : REST[key] + (target - REST[key]) * intensity;
  }
  return out;
}
