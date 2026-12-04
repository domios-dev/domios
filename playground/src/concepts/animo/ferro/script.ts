
/**
 * The Animo script: a one-line strip an agent can write without being taught, because it is made of emoji and
 * words the model already knows. It borrows the Video Studio Timeline Format's shape (a strip between bars,
 * gaps as -0.4-) and adds only three marks.
 *
 *   @animo 1
 *   |👋 "Hey" -0.4- 🧐. -1- 💡! "Got it" -0.3- 😊|
 *
 *   token      an emoji or word: a feeling (it stays) or a gesture (it plays once)
 *   . or !     after a token: soft or strong; nothing means medium
 *   2s         after a token: how long to hold it
 *   "text"     what it says meanwhile
 *   -0.4-      a pause in seconds
 *   a+b        together: a feeling with a gesture on top, e.g. 😊+👋
 */

export type Level = "soft" | "medium" | "strong";
export interface ScriptStep { kind: "cue"; feeling?: string; gesture?: string; level: Level; seconds?: number; say?: string; source: string }
export interface ScriptGap { kind: "gap"; seconds: number }
export type ScriptItem = ScriptStep | ScriptGap;

/** Emoji and words the model already associates with each feeling or gesture. */
export const VOCABULARY: Array<{ id: string; kind: "feeling" | "gesture"; emoji: string[]; words: string[] }> = [
  { id: "calm", kind: "feeling", emoji: ["😌"], words: ["calm", "content", "relaxed"] },
  { id: "happy", kind: "feeling", emoji: ["😊", "🙂", "😀"], words: ["happy", "glad", "smile"] },
  { id: "excited", kind: "feeling", emoji: ["🤩", "😆"], words: ["excited", "thrilled"] },
  { id: "proud", kind: "feeling", emoji: ["😎"], words: ["proud", "confident"] },
  { id: "playful", kind: "feeling", emoji: ["😜", "😏"], words: ["playful", "tease"] },
  { id: "curious", kind: "feeling", emoji: ["🧐"], words: ["curious", "intrigued"] },
  { id: "question", kind: "feeling", emoji: ["🙋", "❓"], words: ["ask", "question"] },
  { id: "focused", kind: "feeling", emoji: ["🤔", "🧠"], words: ["focused", "thinking", "think"] },
  { id: "surprised", kind: "feeling", emoji: ["😮", "😲"], words: ["surprised", "wow"] },
  { id: "unsure", kind: "feeling", emoji: ["😕", "🫤"], words: ["unsure", "hmm"] },
  { id: "concerned", kind: "feeling", emoji: ["😟", "⚠️"], words: ["concerned", "worried"] },
  { id: "sorry", kind: "feeling", emoji: ["😔", "🙇"], words: ["sorry", "oops"] },
  { id: "sleepy", kind: "feeling", emoji: ["😴", "💤"], words: ["sleepy", "idle"] },
  { id: "hi", kind: "gesture", emoji: ["👋"], words: ["hi", "hello", "hey"] },
  { id: "bye", kind: "gesture", emoji: ["✌️"], words: ["bye", "later"] },
  { id: "night", kind: "gesture", emoji: ["🌙"], words: ["night", "goodnight"] },
  { id: "listen", kind: "gesture", emoji: ["☝️"], words: ["listen", "psst"] },
  { id: "yes", kind: "gesture", emoji: ["🙆"], words: ["yes", "nod", "ok"] },
  { id: "no", kind: "gesture", emoji: ["🙅", "👎"], words: ["no", "nope"] },
  { id: "shrug", kind: "gesture", emoji: ["🤷"], words: ["shrug", "dunno"] },
  { id: "celebrate", kind: "gesture", emoji: ["🎉", "🥳"], words: ["celebrate", "yay", "done"] },
  { id: "look", kind: "gesture", emoji: ["👀"], words: ["look", "see"] },
  { id: "idea", kind: "gesture", emoji: ["💡"], words: ["idea", "aha"] },
  { id: "thanks", kind: "gesture", emoji: ["🙏"], words: ["thanks", "please"] },
  { id: "yawn", kind: "gesture", emoji: ["🥱"], words: ["yawn"] },
  // It comes apart into droplets and forms a figure, or spills, or swarms.
  { id: "like", kind: "gesture", emoji: ["👍"], words: ["like", "thumbsup"] },
  { id: "heart", kind: "gesture", emoji: ["❤️", "💙", "💜"], words: ["heart", "love"] },
  { id: "check", kind: "gesture", emoji: ["✅", "✔️"], words: ["check", "tick"] },
  { id: "star", kind: "gesture", emoji: ["⭐", "🌟"], words: ["star"] },
  { id: "splash", kind: "gesture", emoji: ["💦", "🫠"], words: ["splash", "spill"] },
  { id: "swarm", kind: "gesture", emoji: ["🐝", "✨"], words: ["swarm", "buzz"] },
  // It points at one of the two choices under it.
  { id: "left", kind: "gesture", emoji: ["👈"], words: ["this", "left"] },
  { id: "right", kind: "gesture", emoji: ["👉"], words: ["that", "right"] },
];

const strip = (value: string) => value.replace(/️/g, "");
const LOOKUP = new Map<string, { id: string; kind: "feeling" | "gesture" }>();
for (const entry of VOCABULARY) {
  for (const key of [...entry.emoji.map(strip), ...entry.words]) LOOKUP.set(key.toLowerCase(), { id: entry.id, kind: entry.kind });
}

export function lookup(token: string) {
  return LOOKUP.get(strip(token).toLowerCase());
}

const CUE = /^(.+?)([.!]?)(?:(\d+(?:\.\d+)?)s)?$/u;

export function parseScript(source: string): ScriptItem[] {
  const lines = source.trim().split(/\r?\n/);
  if (!/^@animo\s+1\b/.test(lines[0] ?? "")) throw new Error("Start with @animo 1");
  const body = lines.slice(1).join(" ").trim();
  if (!body.startsWith("|") || !body.endsWith("|")) throw new Error("Wrap the strip in | … |");
  const items: ScriptItem[] = [];
  const tokens = body.slice(1, -1).match(/"[^"]*"|-\d+(?:\.\d+)?-|\S+/gu) ?? [];
  for (const token of tokens) {
    if (token.startsWith("\"")) {
      const last = items[items.length - 1];
      if (!last || last.kind !== "cue") throw new Error("Put the text after a feeling or gesture");
      last.say = token.slice(1, -1);
      continue;
    }
    const gap = token.match(/^-(\d+(?:\.\d+)?)-$/);
    if (gap) { items.push({ kind: "gap", seconds: Number(gap[1]) }); continue; }
    const match = token.match(CUE);
    if (!match) throw new Error(`Can't read "${token}"`);
    const [, head, mark, seconds] = match;
    const step: ScriptStep = { kind: "cue", level: mark === "." ? "soft" : mark === "!" ? "strong" : "medium", seconds: seconds ? Number(seconds) : undefined, source: token };
    for (const part of head.split("+")) {
      const hit = lookup(part);
      if (!hit) throw new Error(`Unknown "${part}"`);
      if (hit.kind === "feeling") step.feeling = hit.id; else step.gesture = hit.id;
    }
    items.push(step);
  }
  if (!items.length) throw new Error("The strip is empty");
  return items;
}

export const EXAMPLES: Array<{ name: string; script: string }> = [
  { name: "This or that", script: "@animo 1\n|🤔. \"Two ways to ship\" -0.4- 👈 \"Deploy now\" -0.5- 👉 \"Or wait for CI\" -0.3- 🙋.|" },
  { name: "Like", script: "@animo 1\n|😊 -0.2- 👍! \"Nice one\" -0.4- 😌.|" },
  { name: "Splash", script: "@animo 1\n|🤩 \"Merged!\" -0.2- 💦! -0.4- 😊.|" },
  { name: "Greeting", script: "@animo 1\n|👋 \"Hey Andrey\" -0.3- 😊.|" },
  { name: "Listen", script: "@animo 1\n|☝️! \"One thing before you merge\" -0.4- 😟.|" },
  { name: "Ask", script: "@animo 1\n|🧐. -0.5- 🙋 \"Can I ask about the deploy order?\"|" },
  { name: "Shipped", script: "@animo 1\n|🤔2s \"Running the last checks\" -0.2- 💡! -0.3- 🤩+🎉! \"Shipped\" -0.6- 😎.|" },
  { name: "Oops", script: "@animo 1\n|😮 -0.2- 😔 \"I broke the build\" -1- 🙏. \"Fixing it now\"|" },
  { name: "Good night", script: "@animo 1\n|🥱 -0.5- 😌. \"All quiet\" -0.4- 🌙 \"Good night\"|" },
];
