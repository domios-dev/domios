import type { Body } from "./emotions";

/**
 * Gestures are short, one-off movements played on top of the current feeling: a wave hello, a raised finger
 * ("listen"), a nod. Each frame returns a weight and the body values the gesture wants; the renderer blends
 * them over the felt posture, so a gesture never resets the mood underneath.
 */
export interface GestureFrame { w: number; set: Partial<Body>; burst?: number }

export interface Gesture {
  id: string;
  name: string;
  duration: number;
  frame(k: number, a: number, body: Body): GestureFrame;
}

const bell = (x: number) => Math.sin(Math.PI * Math.min(1, Math.max(0, x)));
const ease = (x: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, x)), 3);

const wave = (k: number, a: number) => ({
  reach: 0.85 * a, reachY: 1, reachX: 0.55 + Math.sin(k * Math.PI * 6) * 0.55, rise: 0.06 * a, glow: 0.6,
});

export const GESTURES: Gesture[] = [
  { id: "hi", name: "Hi", duration: 1.7, frame: (k, a) => ({ w: bell(k * 1.05), set: wave(k, a) }) },
  {
    id: "bye", name: "Bye", duration: 2.6,
    frame: (k, a) => k < 0.55
      ? { w: bell(k / 0.55 * 0.9 + 0.05), set: wave(k / 0.55, a) }
      : { w: bell((k - 0.55) / 0.45), set: { shift: 0.55 * a, radius: 0.42, squash: 0.85, glow: 0.1 } },
  },
  {
    id: "night", name: "Good night", duration: 3.4,
    frame: (k, a) => k < 0.35
      ? { w: bell(k / 0.35), set: { squash: 1 + 0.35 * a, rise: 0.06, glow: 0.3 } }
      : { w: ease((k - 0.35) / 0.3) * (k > 0.9 ? 1 - (k - 0.9) / 0.1 : 1), set: { squash: 0.74, rise: -0.16, glow: 0.04, speed: 0.15 } },
  },
  {
    id: "listen", name: "Listen", duration: 1.8,
    frame: (k, a) => ({ w: bell(k), set: { reach: 0.75 * a, reachX: 0.05, reachY: 1, lean: 0.12, rise: 0.04 + Math.abs(Math.sin(k * Math.PI * 4)) * 0.05 * a, glow: 0.7 } }),
  },
  { id: "yes", name: "Yes", duration: 1.1, frame: (k, a, b) => ({ w: bell(k), set: { rise: b.rise + Math.sin(k * Math.PI * 4) * 0.07 * a, squash: 1 - Math.sin(k * Math.PI * 4) * 0.06 * a } }) },
  { id: "no", name: "No", duration: 1.1, frame: (k, a) => ({ w: bell(k), set: { shift: Math.sin(k * Math.PI * 4) * 0.14 * a, lean: -Math.sin(k * Math.PI * 4) * 0.12 * a } }) },
  { id: "shrug", name: "Shrug", duration: 1.6, frame: (k, a) => ({ w: bell(k), set: { sides: 0.55 * a, squash: 0.9, rise: 0.04 * a } }) },
  { id: "celebrate", name: "Celebrate", duration: 2, frame: (k, a) => ({ w: bell(k), set: { bounce: 0.2 * a, spike: 0.28 * a, sharp: 40, split: 0.7 * a, glow: 1.1, speed: 2.4 }, burst: k < 0.15 ? a : 0 }) },
  { id: "look", name: "Look", duration: 1.8, frame: (k, a) => ({ w: bell(k), set: { lean: 0.3 * a, shift: 0.16 * a, squash: 0.92, reach: 0.2 * a, reachX: 1, reachY: 0.05 } }) },
  { id: "idea", name: "Idea", duration: 1.5, frame: (k, a) => ({ w: bell(k * 0.9 + 0.05), set: { rise: 0.1 * a, reach: 0.55 * a, reachX: 0, reachY: 1, glow: 1.3, squash: 1.1 }, burst: k < 0.1 ? 0.5 * a : 0 }) },
  { id: "thanks", name: "Thanks", duration: 1.6, frame: (k, a) => ({ w: bell(k), set: { lean: 0.38 * a, rise: -0.07 * a, squash: 0.9, glow: 0.6 } }) },
  { id: "yawn", name: "Yawn", duration: 2.4, frame: (k, a) => ({ w: bell(k), set: { squash: k < 0.5 ? 1 + 0.38 * a : 0.86, rise: k < 0.5 ? 0.06 : -0.06, sides: k < 0.5 ? 0.25 * a : 0, speed: 0.3 } }) },
];

export function gestureById(id: string) {
  return GESTURES.find((g) => g.id === id);
}
