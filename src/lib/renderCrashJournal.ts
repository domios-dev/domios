import { buildHash } from "./buildStamp";
import { recordClientHealth, type RenderCrash } from "./clientJournal";
import { readChatCrashState } from "./chatStateJournal";

let lastTab: string | undefined;

function tabIdentity(value: string | null | undefined): string | undefined {
  return value && /^(?:mesh:[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_.-]+$/.test(value) && value.length <= 128 ? value : undefined;
}

export function rememberCrashTab(tabId: string | null | undefined): void {
  lastTab = tabIdentity(tabId) ?? lastTab;
}

export function recordRenderCrash(scope: "chat" | "root", tabId: string | undefined, error: Error, componentStack = ""): void {
  try {
    const ownTab = scope === "chat" ? tabIdentity(tabId) : lastTab;
    const message = typeof error.message === "string" ? error.message.slice(0, 512) : "";
    const reactCode = message.match(/^Minified React error #(\d{1,4})\b/)?.[1]
      ?? (message.startsWith("Maximum update depth exceeded.") ? "185" : undefined);
    const build = buildHash();
    const crash: RenderCrash = {
      build: /^[A-Za-z0-9_.-]{1,64}$/.test(build) ? build : "unknown",
      scope, tabIdentity: ownTab ? scope === "chat" ? "owning" : "last-known" : "unknown",
      code: reactCode ? `react-${reactCode}` : "render-error", frames: [], truncated: componentStack.length > 65536,
      chatState: readChatCrashState(ownTab),
    };
    for (const raw of componentStack.slice(0, 65536).split("\n")) {
      const match = raw.match(/^\s*at ([A-Za-z_$][A-Za-z0-9_.$-]{0,99})(?: \((.*)\))?\s*$/)
        ?? raw.match(/^([A-Za-z_$][A-Za-z0-9_.$-]{0,99})@(.*)$/);
      const anonymous = raw.match(/^\s*at ((?:https?:\/\/|file:\/\/|\/|[A-Za-z]:[\\/]).*:\d{1,9}:\d{1,9})\s*$/);
      if (!match && !anonymous) continue;
      const frame: RenderCrash["frames"][number] = { symbol: match?.[1] ?? "anonymous" };
      const location = (match?.[2] ?? anonymous?.[1])?.match(/^(.*):(\d{1,9}):(\d{1,9})$/);
      if (location) {
        const asset = location[1].split(/[?#]/)[0].split(/[\\/]/).pop() ?? "";
        if (/^[A-Za-z0-9_.-]{1,100}\.(?:[cm]?js|tsx?)$/.test(asset)) {
          frame.asset = asset; frame.line = Number(location[2]); frame.column = Number(location[3]);
        }
      }
      crash.frames.push(frame);
      if (crash.frames.length > 128 || new TextEncoder().encode(JSON.stringify(crash)).length > 14 * 1024) {
        crash.frames.pop(); crash.truncated = true; break;
      }
    }
    recordClientHealth({ event: "render-crash", elapsedMs: 0, tabId: ownTab, crash });
  } catch { /* Reporting cannot replace the original render failure. */ }
}
