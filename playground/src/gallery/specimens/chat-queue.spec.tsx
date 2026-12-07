import { reduceToolEvents, type NormalizedChatMessage } from "@codeterm/chat-core";
import { MessageBubble } from "@codeterm/chat-ui";
import { useEffect, useState, type ReactNode } from "react";
import { ChatQueueDivider, ChatQueueMore } from "../../../../src/components/Terminal/ChatQueue";
import { enrichTimelineItems } from "../../../../src/components/Terminal/chatEnrichment";
import { defineSpecimen } from "../types";

type Queued = { id: string; kind: "you" | "agent"; text: string; fresh?: boolean };
type View = "one" | "folded" | "open" | "agent" | "live";

const now = Date.now();
const user = (id: string, content: string): NormalizedChatMessage => ({ id, type: "user", content, timestamp: new Date(now - 60_000).toISOString() });
const TIP = '[to reply, run: domios send "YOUR REPLY" --tab ea6d7585]';
const routed = (id: string, body: string): NormalizedChatMessage => {
  const attrs = { from: "tab", label: "Iris", tab: "ea6d7585", model: "opus" };
  return {
    id, type: "user",
    content: `<domios from="tab" label="Iris" tab="ea6d7585" model="opus">${body}<tip>${TIP}</tip></domios>`,
    // The segments the host parses a routed frame into, as the transcript receives them.
    segments: [{ type: "frame", kind: "tab", from: "tab", attrs, body, tip: TIP }],
  };
};

const RUNNING: NormalizedChatMessage[] = [
  user("u1", "Rebuild DEV with the hot-reload lane and tell me when it is ready."),
  { id: "a1", type: "assistant", content: "Merging the hot-reload lane, then compiling DEV." },
  { id: "c1", type: "tool_call", content: "cargo build -p domios", toolId: "c1", toolName: "Bash", toolKind: "command", toolStatus: "running",
    toolInput: { command: "cargo build -p domios" }, toolStartedAtMs: now - 183_000,
    toolResult: "   Compiling codeterm-plugin v1.24.0\n   Compiling codeterm-service-core v1.24.0\n   Compiling domios v1.24.0" },
];

const REPORT = "Bug report: reinstalling a chat-backend plugin under live tabs breaks them on the current DEV build. I caused it, and the owner noticed.\n\nWhat happened:\n- 08:30Z and 08:31Z: I installed Rotterdom into DEV with `plugin install --from-dir`.\n- Since 08:47Z, Rives has been in a tight loop.";

const SAMPLES: Queued[] = [
  { id: "q1", kind: "you", text: "Also run the plugin tests once DEV is up." },
  { id: "q2", kind: "agent", text: REPORT },
  { id: "q3", kind: "you", text: "And ping Iris when it is ready, she will check the live cards." },
  { id: "q4", kind: "you", text: "Skip the Llama reinstall for now." },
];

function Row({ message, queued, fresh, children }: { message: NormalizedChatMessage; queued?: boolean; fresh?: boolean; children?: ReactNode }) {
  // Routed frames get their sender header the way the transcript enriches them.
  const [entry] = enrichTimelineItems([{ kind: "message", message }], new WeakMap());
  // The same wrapper the transcript row puts around a message that has not reached the agent yet.
  return <>
    <div className={queued ? "ct-chat-queued" : undefined} data-fresh={queued && fresh ? "" : undefined}>
      <MessageBubble message={entry.msg} origin={entry.origin} />
    </div>
    {children}
  </>;
}

function Queue({ items, open, onToggle }: { items: Queued[]; open: boolean; onToggle: () => void }) {
  if (!items.length) return null;
  const message = (item: Queued) => item.kind === "agent" ? routed(item.id, item.text) : user(item.id, item.text);
  const [head, ...rest] = items;
  return <>
    <ChatQueueDivider count={items.length} />
    <Row message={message(head)} queued fresh={head.fresh}>
      <ChatQueueMore hidden={rest.length} open={open} onToggle={onToggle} />
    </Row>
    {open && rest.map((item) => <Row key={item.id} message={message(item)} queued fresh={item.fresh} />)}
  </>;
}

function Transcript({ items, startOpen = false }: { items: Queued[]; startOpen?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  return <div className="gallery-fill gallery-transcript" style={{ maxWidth: "48rem", margin: "0 auto", width: "100%" }}>
    {reduceToolEvents(RUNNING).map((item) => {
      const message = item.kind === "message" ? item.message : item.event.message;
      return <MessageBubble key={message.id} message={message} item={item.kind === "tool" ? item : undefined} />;
    })}
    <Queue items={items} open={open} onToggle={() => setOpen((value) => !value)} />
  </div>;
}

/** Messages join every few seconds while the agent keeps working, then the queue drains when the turn ends. */
function Live() {
  const [count, setCount] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setCount((value) => (value + 1) % (SAMPLES.length + 2)), 2600);
    return () => window.clearInterval(timer);
  }, []);
  const items = SAMPLES.slice(0, Math.min(count, SAMPLES.length)).map((item, index) => ({ ...item, fresh: index === count - 1 }));
  return <Transcript key={count === 0 ? "reset" : "live"} items={items} />;
}

function QueueStage({ view }: { view: View }) {
  if (view === "live") return <Live />;
  if (view === "one") return <Transcript items={SAMPLES.slice(0, 1)} />;
  if (view === "agent") return <Transcript items={[SAMPLES[1]]} />;
  return <Transcript items={SAMPLES.slice(0, 3)} startOpen={view === "open"} />;
}

export default defineSpecimen({
  id: "chat-queue",
  title: "Chat queue",
  category: "Chat",
  where: "src/components/Terminal/ChatQueue.tsx · ChatTranscriptRow.tsx · chatDeliveryState.css",
  stage: "full",
  notes: "Messages that have not reached the agent yet, while its turn runs. One quiet \"Queued\" line over them (the transcript's day separator), the next one to go shown a little dimmer and without a done tick, later ones folded under \"N more queued\". A message that joins while the chat is open drops in from just above; the count fades in when it changes. Reduced motion turns both off.",
  Component: QueueStage,
  states: [
    { id: "one", label: "One of yours queued", props: { view: "one" } },
    { id: "agent", label: "Agent message queued", props: { view: "agent" } },
    { id: "folded", label: "Three queued · folded", props: { view: "folded" } },
    { id: "open", label: "Three queued · open", props: { view: "open" } },
    { id: "live", label: "Joining while the agent works (loops)", props: { view: "live" } },
  ],
});
