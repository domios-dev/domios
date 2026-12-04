import type { Body } from "./emotions";

/**
 * Gestures are the "what"; the feeling underneath is the "how". A gesture is written relative to the felt
 * posture, so it is performed in that feeling's manner: a sorry wave stays low, small and slow; an excited one
 * is big, quick and bouncy. Each frame returns a weight and the changes it wants, by kind of property:
 *   positions (rise, shift, lean, tilt) are added to the felt posture;
 *   proportions (squash, radius) multiply it;
 *   everything else blends towards the gesture's value.
 * The driver applies the feeling's manner: tempo (how fast it plays), amplitude (how big) and shake.
 */
export interface GestureFrame { w: number; set: Partial<Body>; burst?: number }

export interface Gesture {
  id: string;
  name: string;
  duration: number;
  frame(k: number, a: number): GestureFrame;
}

const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const bell = (x: number) => Math.sin(Math.PI * clamp01(x));
const smooth = (a: number, b: number, x: number) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };
/** A burst that fades out smoothly over the first `span` of the gesture instead of switching off. */
const fade = (k: number, span: number) => Math.pow(Math.max(0, 1 - k / span), 2);
const TAU = Math.PI * 2;

const wave = (k: number, a: number) => ({
  reach: 0.85 * a, reachY: 1, reachX: 0.55 + Math.sin(k * Math.PI * 6) * 0.55, rise: 0.06 * a, glow: 0.6,
});

export const GESTURES: Gesture[] = [
  { id: "hi", name: "Hi", duration: 1.7, frame: (k, a) => ({ w: bell(k * 1.05), set: wave(k, a) }) },
  {
    id: "bye", name: "Bye", duration: 2.6,
    // Wave, then slide away; the two parts cross-fade instead of switching.
    frame: (k, a) => {
      const away = smooth(0.45, 0.7, k);
      const hello = wave(Math.min(1, k / 0.55), a);
      return { w: bell(k), set: { ...hello, reach: hello.reach * (1 - away), shift: 0.55 * a * away, radius: 1 - 0.25 * away, squash: 1 - 0.15 * away, glow: 0.6 - 0.5 * away } };
    },
  },
  {
    id: "night", name: "Good night", duration: 3.4,
    frame: (k, a) => {
      const sink = smooth(0.3, 0.6, k);
      return { w: smooth(0, 0.15, k) * (1 - smooth(0.88, 1, k)), set: { squash: 1 + 0.35 * a - (0.26 + 0.35 * a) * sink, rise: 0.06 - 0.22 * sink, glow: 0.3 - 0.26 * sink, speed: 0.15 } };
    },
  },
  { id: "listen", name: "Listen", duration: 1.8, frame: (k, a) => ({ w: bell(k), set: { reach: 0.75 * a, reachX: 0.05, reachY: 1, lean: 0.12, rise: 0.04 + Math.abs(Math.sin(k * Math.PI * 4)) * 0.05 * a, glow: 0.7 } }) },
  { id: "yes", name: "Yes", duration: 1.1, frame: (k, a) => ({ w: bell(k), set: { rise: Math.sin(k * Math.PI * 4) * 0.07 * a, squash: 1 - Math.sin(k * Math.PI * 4) * 0.06 * a } }) },
  { id: "no", name: "No", duration: 1.1, frame: (k, a) => ({ w: bell(k), set: { shift: Math.sin(k * Math.PI * 4) * 0.14 * a, lean: -Math.sin(k * Math.PI * 4) * 0.12 * a } }) },
  { id: "shrug", name: "Shrug", duration: 1.6, frame: (k, a) => ({ w: bell(k), set: { sides: 0.55 * a, squash: 0.9, rise: 0.04 * a } }) },
  { id: "celebrate", name: "Celebrate", duration: 2, frame: (k, a) => ({ w: bell(k), set: { bounce: 0.2 * a, spike: 0.28 * a, sharp: 40, split: 0.7 * a, sparkle: 0.8 * a, glow: 1.1, speed: 2.4 }, burst: fade(k, 0.35) * a }) },
  { id: "look", name: "Look", duration: 1.8, frame: (k, a) => ({ w: bell(k), set: { lean: 0.3 * a, shift: 0.16 * a, squash: 0.92, reach: 0.2 * a, reachX: 1, reachY: 0.05 } }) },
  { id: "idea", name: "Idea", duration: 1.5, frame: (k, a) => ({ w: bell(k), set: { rise: 0.1 * a, reach: 0.55 * a, reachX: 0, reachY: 1, glow: 1.3, squash: 1.1 }, burst: fade(k, 0.3) * 0.5 * a }) },
  { id: "thanks", name: "Thanks", duration: 1.6, frame: (k, a) => ({ w: bell(k), set: { lean: 0.38 * a, rise: -0.07 * a, squash: 0.9, glow: 0.6 } }) },
  {
    id: "yawn", name: "Yawn", duration: 2.4,
    // Stretch up, then sink: one smooth handover between the two, never a switch.
    frame: (k, a) => {
      const sink = smooth(0.35, 0.7, k);
      return { w: bell(k), set: { squash: 1 + 0.38 * a - (0.14 + 0.38 * a) * sink, rise: 0.06 - 0.12 * sink, sides: 0.25 * a * (1 - sink), speed: 0.3 } };
    },
  },
  // On it: a crisp little salute, then a small nod.
  { id: "onit", name: "On it", duration: 1.3, frame: (k, a) => ({ w: Math.pow(bell(k), 0.6), set: { reach: 0.55 * a * (1 - smooth(0.55, 0.8, k)), reachX: 0.6, reachY: 0.85, rise: 0.05 * a + Math.sin(smooth(0.6, 1, k) * Math.PI) * -0.05 * a, glow: 0.75 } }) },
  // Applause: both arms meet again and again, with a little confetti.
  { id: "clap", name: "Clap", duration: 1.8, frame: (k, a) => ({ w: bell(k), set: { sides: 0.45 * a * (0.5 + 0.5 * Math.cos(k * TAU * 4)), rise: 0.03 * a, sparkle: 0.4 * a, glow: 0.85 } }) },
  // Shy: slips away to the side, shrinks, then peeks back.
  { id: "hide", name: "Hide", duration: 2.8, frame: (k, a) => ({ w: bell(k), set: { shift: -0.9 * a, radius: 0.62, squash: 0.8, rise: -0.14, glow: 0.1, tilt: 0.1 * Math.sin(k * TAU * 2) } }) },
  // Patience: slow tapping, a calm tilt — one moment.
  { id: "wait", name: "Wait", duration: 2.6, frame: (k, a) => ({ w: bell(k), set: { rise: Math.abs(Math.sin(k * Math.PI * 4)) * 0.035 * a, tilt: 0.08 * Math.sin(k * TAU), glow: 0.45, speed: 0.5 } }) },
  // Alert: three sharp pulses of spikes and light — something needs attention now.
  {
    id: "alert", name: "Alert", duration: 1.9,
    frame: (k, a) => {
      const pulse = Math.pow(Math.max(0, Math.sin(k * Math.PI * 6)), 2);
      return { w: bell(k), set: { spike: 0.24 * a * pulse, sharp: 55, glow: 0.6 + 0.9 * pulse, rise: 0.05 * pulse * a, tremor: 0.4 * a } };
    },
  },
  // Search: scans from side to side, a feeler leading the way.
  {
    id: "search", name: "Search", duration: 2.6,
    frame: (k, a) => {
      const s = Math.sin(k * TAU);
      return { w: bell(k), set: { shift: s * 0.35 * a, lean: s * 0.18, reach: 0.38 * a, reachX: Math.sign(s || 1), reachY: 0.1, tilt: s * 0.08, glow: 0.6 } };
    },
  },
  // Phew: a deep breath in, then a long breath out.
  {
    id: "phew", name: "Phew", duration: 2,
    frame: (k, a) => {
      const out = smooth(0.35, 0.8, k);
      return { w: bell(k), set: { radius: 1 + 0.12 * a - 0.2 * a * out, squash: 1.08 - 0.2 * out, rise: 0.05 - 0.1 * out, glow: 0.7 - 0.4 * out, speed: 0.5 } };
    },
  },
  // Hug: opens both arms wide, then wraps them in.
  { id: "hug", name: "Hug", duration: 2.2, frame: (k, a) => ({ w: bell(k), set: { sides: 0.6 * a * (1 - smooth(0.55, 0.95, k)), radius: 1.06, rise: 0.03, glow: 0.95 } }) },
  // Offer: both arms reach out and hand over the choices, which pop out of the liquid.
  { id: "offer", name: "Offer", duration: 0.85, frame: (k, a) => ({ w: bell(Math.min(1, k * 1.15)), set: { sides: 0.6 * a * (1 - smooth(0.45, 0.9, k)), rise: 0.05 * a, lean: 0.06, glow: 1 }, burst: fade(k, 0.3) * 0.35 * a }) },
  // I've got this: stands up tall, arms up, a little bristle.
  { id: "strong", name: "Got this", duration: 1.7, frame: (k, a) => ({ w: bell(k), set: { rise: 0.08 * a, squash: 1.12, sides: 0.4 * a, spike: 0.07 * a, sharp: 20, glow: 0.9 } }) },
];

export function gestureById(id: string) {
  return GESTURES.find((g) => g.id === id);
}

/** How each kind of property combines with the felt posture. */
export const ADDITIVE: ReadonlyArray<keyof Body> = ["rise", "shift", "lean", "tilt", "pace"];
export const MULTIPLY: ReadonlyArray<keyof Body> = ["squash", "radius"];
