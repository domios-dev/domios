/**
 * The Animo script: a one-line strip an agent can write without being taught, because it is made of emoji and
 * words the model already knows. It keeps the Video Studio Timeline Format's shape (a strip between bars,
 * pauses as -0.4-) and adds a few marks. Two layers are written together: the feeling (how) and the gesture
 * (what); many emoji already carry both, like 🥳 (happy, celebrating) or 🙇 (sorry, bowing).
 *
 *   @animo 1
 *   |😊+👋 "Hey" > 🤔. -0.4- 💡! > 🥳 "Shipped" 👍×2|
 *
 *   token    an emoji or word: a feeling (stays), a gesture (plays once), or both at once
 *   a+b      together, at the same moment: the feeling underneath shapes how the gesture is performed
 *   .  !     after a token: soft or strong; nothing means medium
 *   ×2  x2   repeat the gesture
 *   2s       hold this long
 *   "text"   what it says meanwhile
 *   >        flow into the next cue before this one finishes, with no seam
 *   -0.4-    a pause in seconds
 *
 * Unknown tokens are skipped with a warning rather than stopping the strip, so a strip always plays.
 */

export type Level = "soft" | "medium" | "strong";
export interface ScriptStep {
  kind: "cue";
  feeling?: string;
  gestures: string[];
  level: Level;
  repeat: number;
  seconds?: number;
  say?: string;
  flow: boolean;
  source: string;
}
export interface ScriptGap { kind: "gap"; seconds: number }
export type ScriptItem = ScriptStep | ScriptGap;
export interface ParsedScript { items: ScriptItem[]; warnings: string[] }

interface Entry { id: string; feeling?: string; gesture?: string; emoji: string[]; words: string[] }

/** Emoji and words the model already associates with a feeling, a gesture, or a feeling with its gesture. */
export const VOCABULARY: Entry[] = [
  // Feelings: they stay, and every gesture on top is performed in their manner.
  { id: "calm", feeling: "calm", emoji: ["😌"], words: ["calm", "content", "relaxed"] },
  { id: "happy", feeling: "happy", emoji: ["😊", "🙂", "😀"], words: ["happy", "glad", "smile"] },
  { id: "excited", feeling: "excited", emoji: ["🤩", "😆"], words: ["excited", "thrilled"] },
  { id: "proud", feeling: "proud", emoji: ["😎"], words: ["proud", "confident"] },
  { id: "playful", feeling: "playful", emoji: ["😜", "😏"], words: ["playful", "tease"] },
  { id: "determined", feeling: "determined", emoji: ["😤"], words: ["determined", "focusup"] },
  { id: "curious", feeling: "curious", emoji: ["🧐"], words: ["curious", "intrigued"] },
  { id: "question", feeling: "question", emoji: ["🙋", "❓"], words: ["ask", "question"] },
  { id: "focused", feeling: "focused", emoji: ["🤔", "🧠"], words: ["focused", "thinking", "think"] },
  { id: "surprised", feeling: "surprised", emoji: ["😮", "😲"], words: ["surprised", "wow"] },
  { id: "nervous", feeling: "nervous", emoji: ["😬"], words: ["nervous", "awkward"] },
  { id: "unsure", feeling: "unsure", emoji: ["😕", "🫤"], words: ["unsure", "hmm"] },
  { id: "concerned", feeling: "concerned", emoji: ["😟", "⚠️"], words: ["concerned", "worried", "warning"] },
  { id: "sorry", feeling: "sorry", emoji: ["😔"], words: ["sorry", "sad"] },
  { id: "sleepy", feeling: "sleepy", emoji: ["😴", "💤"], words: ["sleepy", "idle"] },
  { id: "grateful", feeling: "grateful", emoji: ["☺️"], words: ["grateful", "warm"] },
  { id: "amused", feeling: "amused", emoji: ["😂", "😄"], words: ["amused", "lol", "haha"] },
  { id: "hopeful", feeling: "hopeful", emoji: ["🤞"], words: ["hopeful", "fingerscrossed"] },
  { id: "relieved", feeling: "relieved", emoji: ["😮‍💨"], words: ["relieved"] },
  { id: "shy", feeling: "shy", emoji: ["😳"], words: ["shy", "embarrassed"] },
  { id: "confused", feeling: "confused", emoji: ["🤨", "😵‍💫"], words: ["confused", "huh"] },
  { id: "frustrated", feeling: "frustrated", emoji: ["😠", "😣"], words: ["frustrated", "annoyed"] },
  { id: "bored", feeling: "bored", emoji: ["😑", "🙄"], words: ["bored", "meh"] },
  // Gestures: they play once, over the feeling.
  { id: "hi", gesture: "hi", emoji: ["👋"], words: ["hi", "hello", "hey"] },
  { id: "bye", gesture: "bye", emoji: ["✌️"], words: ["bye", "later"] },
  { id: "night", gesture: "night", emoji: ["🌙"], words: ["night", "goodnight"] },
  { id: "listen", gesture: "listen", emoji: ["☝️"], words: ["listen", "psst"] },
  { id: "yes", gesture: "yes", emoji: ["🙆"], words: ["yes", "nod", "ok"] },
  { id: "no", gesture: "no", emoji: ["🙅", "👎"], words: ["no", "nope"] },
  { id: "shrug", gesture: "shrug", emoji: ["🤷"], words: ["shrug", "dunno"] },
  { id: "celebrate", gesture: "celebrate", emoji: ["🎉"], words: ["celebrate", "yay"] },
  { id: "look", gesture: "look", emoji: ["👀"], words: ["look", "see"] },
  { id: "idea", gesture: "idea", emoji: ["💡"], words: ["idea", "aha"] },
  { id: "thanks", gesture: "thanks", emoji: ["🙏"], words: ["thanks", "please"] },
  { id: "yawn", gesture: "yawn", emoji: ["🥱"], words: ["yawn"] },
  { id: "onit", gesture: "onit", emoji: ["🫡"], words: ["onit", "roger"] },
  { id: "clap", gesture: "clap", emoji: ["👏"], words: ["clap", "bravo"] },
  { id: "hide", gesture: "hide", emoji: ["🫥"], words: ["hide", "shy"] },
  { id: "wait", gesture: "wait", emoji: ["⏳"], words: ["wait", "moment"] },
  { id: "alert", gesture: "alert", emoji: ["🚨"], words: ["alert", "alarm"] },
  { id: "search", gesture: "search", emoji: ["🔍"], words: ["search", "scan"] },
  { id: "phew", gesture: "phew", emoji: ["🌬️"], words: ["phew", "exhale"] },
  { id: "hug", gesture: "hug", emoji: ["🫂"], words: ["hug"] },
  { id: "strong", gesture: "strong", emoji: ["💪"], words: ["strong", "gotthis"] },
  // The droplet swarm and pointing are gestures too.
  { id: "like", gesture: "like", emoji: ["👍"], words: ["like", "thumbsup"] },
  { id: "heart", gesture: "heart", emoji: ["❤️", "💙", "💜"], words: ["heart", "love"] },
  { id: "check", gesture: "check", emoji: ["✅", "✔️"], words: ["check", "tick", "done"] },
  { id: "star", gesture: "star", emoji: ["⭐", "🌟"], words: ["star"] },
  { id: "splash", gesture: "splash", emoji: ["💦"], words: ["splash", "spill"] },
  { id: "swarm", gesture: "swarm", emoji: ["🐝", "✨"], words: ["swarm", "buzz"] },
  // Offer pulls the choices out of the liquid: 🫴 "Deploy now / Wait for CI" (up to three; more is a normal request).
  { id: "offer", gesture: "offer", emoji: ["🫴"], words: ["offer", "choose"] },
  { id: "left", gesture: "left", emoji: ["👈"], words: ["this", "left"] },
  { id: "right", gesture: "right", emoji: ["👉"], words: ["that", "right"] },
  // Emoji that already hold a feeling and its gesture together.
  { id: "party", feeling: "happy", gesture: "celebrate", emoji: ["🥳"], words: ["party"] },
  { id: "warmhug", feeling: "happy", gesture: "hug", emoji: ["🤗"], words: ["warm"] },
  { id: "bow", feeling: "sorry", gesture: "thanks", emoji: ["🙇"], words: ["bow", "apologise"] },
  { id: "peek", feeling: "nervous", gesture: "hide", emoji: ["🫣", "🙈"], words: ["peek"] },
  { id: "mindblown", feeling: "surprised", gesture: "splash", emoji: ["🤯"], words: ["mindblown"] },
  { id: "facepalm", feeling: "sorry", gesture: "no", emoji: ["🤦"], words: ["facepalm", "doh"] },
  { id: "love", feeling: "grateful", gesture: "heart", emoji: ["🥰", "🫶"], words: ["adore"] },
  { id: "salute", feeling: "determined", gesture: "onit", emoji: ["🫡"], words: ["salute"] },
  { id: "rage", feeling: "frustrated", gesture: "alert", emoji: ["🤬"], words: ["furious"] },
  { id: "sweat", feeling: "nervous", gesture: "phew", emoji: ["😅"], words: ["oops", "sweat"] },
  { id: "relief", feeling: "relieved", gesture: "phew", emoji: ["😮‍💨"], words: ["relief"] },
  { id: "eyeroll", feeling: "bored", gesture: "look", emoji: ["🙄"], words: ["eyeroll"] },
  { id: "laugh", feeling: "amused", gesture: "yes", emoji: ["🤣"], words: ["rofl"] },
  { id: "wink", feeling: "playful", gesture: "yes", emoji: ["😉"], words: ["wink"] },
  { id: "starstruck", feeling: "excited", gesture: "star", emoji: ["🌠"], words: ["starstruck"] },
];

const norm = (value: string) => value.replace(/️/g, "").toLowerCase();
const LOOKUP = new Map<string, Entry>();
// Compound emoji are listed last so that, where an emoji appears twice, the combined meaning wins.
for (const entry of VOCABULARY) for (const key of [...entry.emoji, ...entry.words]) LOOKUP.set(norm(key), entry);

export function lookup(token: string) {
  return LOOKUP.get(norm(token));
}

const CUE = /^(.+?)([.!]?)(?:[×x](\d+))?(?:(\d+(?:\.\d+)?)s)?$/u;

export function parseScript(source: string): ParsedScript {
  const warnings: string[] = [];
  const lines = source.trim().split(/\r?\n/);
  const header = /^@animo\s+1\b/.test(lines[0] ?? "");
  if (!header) warnings.push("Missing @animo 1 header; reading the strip anyway");
  const body = (header ? lines.slice(1) : lines).join(" ").trim().replace(/^\|/, "").replace(/\|$/, "");
  const items: ScriptItem[] = [];
  const tokens = body.match(/"[^"]*"|-\d+(?:\.\d+)?-|>|\S+/gu) ?? [];
  let flowNext = false;
  for (const token of tokens) {
    if (token === ">") { flowNext = true; continue; }
    if (token.startsWith("\"")) {
      const last = items[items.length - 1];
      if (last?.kind === "cue") last.say = token.slice(1, -1);
      else warnings.push(`Text ${token} has nothing before it to say it`);
      continue;
    }
    const gap = token.match(/^-(\d+(?:\.\d+)?)-$/);
    if (gap) { items.push({ kind: "gap", seconds: Math.min(10, Number(gap[1])) }); flowNext = false; continue; }
    const match = token.match(CUE);
    if (!match) { warnings.push(`Skipped "${token}"`); continue; }
    const [, head, mark, repeat, seconds] = match;
    const step: ScriptStep = {
      kind: "cue", gestures: [], level: mark === "." ? "soft" : mark === "!" ? "strong" : "medium",
      repeat: Math.min(5, Math.max(1, Number(repeat ?? 1))), seconds: seconds ? Math.min(10, Number(seconds)) : undefined,
      flow: flowNext, source: token,
    };
    flowNext = false;
    for (const part of head.split("+")) {
      const hit = lookup(part);
      if (!hit) { warnings.push(`Skipped unknown "${part}"`); continue; }
      if (hit.feeling) step.feeling = hit.feeling;
      if (hit.gesture) step.gestures.push(hit.gesture);
    }
    if (step.feeling || step.gestures.length) items.push(step);
  }
  return { items, warnings };
}

/**
 * A phrasebook: everyday moments, mastered as strips. Each shows the two layers working together.
 */
export const PHRASES: Array<{ name: string; script: string }> = [
  { name: "Morning", script: "@animo 1\n|😊+👋 \"Morning!\" > 🤗. -0.4- 😌. \"Two jobs finished overnight\"|" },
  { name: "Ask", script: "@animo 1\n|🧐. \"Hmm\" -0.5- 🙋+☝️ \"Can I ask something?\" -0.6- 🫴 \"Deploy now / Wait for CI\" -0.4- 👈 > 👉|" },
  { name: "Warning", script: "@animo 1\n|😟 -0.2- 🚨! \"Disk is at 95%\" -0.5- 😟+🫴 \"Clean old builds / Later\" -0.3- 👈!|" },
  { name: "Oops", script: "@animo 1\n|😮 > 🤦 \"I broke the build\" -0.6- 🙇. -0.4- 😤+💪 \"Fixing it now\"|" },
  { name: "Shipped", script: "@animo 1\n|🤔2s \"Running the last checks\" > 💡! > 🥳! \"All green, shipped\" -0.5- 😎+👍|" },
  { name: "Waiting", script: "@animo 1\n|🙂+⏳. \"Waiting for your review\" -1- 😌.|" },
  { name: "Thanks", script: "@animo 1\n|😊+🙏 \"Thanks!\" > 🥰|" },
  { name: "Unsure", script: "@animo 1\n|😕+🤷 \"Not sure what you meant\" -0.4- 🙋. \"Can you say more?\"|" },
  { name: "Searching", script: "@animo 1\n|🤔+🔍 \"Looking through the logs\" > 👀 > 💡! \"Found it\" 🙆×2|" },
  { name: "Friday deploy", script: "@animo 1\n|😬 \"Deploying on a Friday…\" -0.6- 😬+⏳ -1- 😮‍💨 \"Phew, it's live\" > 😊+👏|" },
  { name: "Proud", script: "@animo 1\n|😎+💪 \"Refactor done, 40% faster\" > ⭐|" },
  { name: "Good night", script: "@animo 1\n|🥱 > 😌. \"All quiet\" -0.4- 😴+🌙 \"Good night\"|" },
];
