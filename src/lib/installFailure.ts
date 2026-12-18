export const UPDATE_NOT_INSTALLED_TITLE = "The update did not install";

const HOLDER = /([^\\/:;,\r\n]+?) \(PID (\d+)\)/g;

/** The updater hands some failures over as a JSON document; its message is the sentence. */
function wireMessage(raw: string): string {
  try {
    const body: unknown = JSON.parse(raw);
    const message = (body as { message?: unknown } | null)?.message;
    return typeof message === "string" ? message : raw;
  } catch {
    return raw;
  }
}

/** One plain sentence for why an install left the old build running. */
export function installFailureReason(raw: string): string {
  const message = wireMessage(raw).split("\n[update-blocking-tabs]")[0]!.trim();
  if (/install-file holder/i.test(message)) {
    const holders = [...message.matchAll(HOLDER)].map(([, name, pid]) => `${name!.trim()} (PID ${pid})`);
    if (holders.length) {
      const subject = holders.length === 1 ? "A program is" : "Programs are";
      return `${subject} still using Domios files: ${holders.join(", ")}.`;
    }
  }
  if (/Last installer stage:|No matching installer launch evidence/.test(message)) {
    const detail = /Last installer stage: [^.]+\.\s*(.*?)\s*Evidence:/s.exec(message)?.[1];
    return detail
      ? `The installer stopped before Domios was replaced: ${detail}`
      : "The installer stopped before Domios was replaced.";
  }
  if (message.includes("native update owner stopped during")) return "Domios closed before the update finished.";
  return message.replace(/^Domios installer preflight failed: /, "") || "No reason was reported.";
}
