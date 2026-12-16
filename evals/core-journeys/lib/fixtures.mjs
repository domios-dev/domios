import { createHash } from "node:crypto";

const WORDS = ["amber", "basalt", "cobalt", "delta", "ember", "fjord", "garnet", "harbor", "indigo", "juniper"];

export const DEFAULT_HISTORY_BYTES = 320 * 1024;

// Documented upstream single-message size limits per launch profile.
// Undeclared providers and profiles always keep DEFAULT_HISTORY_BYTES (327,680).
export const PROFILE_HISTORY_LIMITS = Object.freeze({
  antigravity: Object.freeze({
    bytes: 160 * 1024,
    reason: "Google's agy.exe truncates a single prompt around 184 KB (<truncated ... bytes>); 160 KiB stays safely below that upstream limit while still proving Domios delivery.",
  }),
});

export function resolveHistoryBudget(requestedBytes, launchProfile = null) {
  const limit = typeof launchProfile === "string" && Object.hasOwn(PROFILE_HISTORY_LIMITS, launchProfile)
    ? PROFILE_HISTORY_LIMITS[launchProfile]
    : null;
  if (limit && requestedBytes > limit.bytes) {
    return {
      bytes: limit.bytes,
      requested_bytes: requestedBytes,
      provider_limited: true,
      limit_profile: launchProfile,
      limit_reason: limit.reason,
    };
  }
  return {
    bytes: requestedBytes,
    requested_bytes: requestedBytes,
    provider_limited: false,
  };
}

export function runId(now = Date.now(), entropy = Math.random()) {
  return `${now.toString(36)}${Math.floor(entropy * 36 ** 3).toString(36).padStart(3, "0")}`.toUpperCase();
}

export function marker(run, provider, suffix) {
  return `CJ${createHash("sha256").update(JSON.stringify([run, provider, suffix])).digest("hex").slice(0, 12).toUpperCase()}`;
}

export function historyFiller(bytes) {
  const lines = [];
  let size = 0;
  for (let index = 0; size < bytes; index += 1) {
    const words = Array.from({ length: 12 }, (_, offset) => WORDS[(index + offset * 7) % WORDS.length]);
    const line = `${String(index).padStart(6, "0")} ${words.join(" ")}\n`;
    lines.push(line);
    size += line.length;
  }
  return lines.join("").slice(0, bytes);
}

export function longHistoryPrompt(checkCode, bytes) {
  return [
    "This is an automated test checking that a long message arrives whole in Domios. No tools are needed.",
    "--- START SAMPLE LINES ---",
    historyFiller(bytes),
    "--- END SAMPLE LINES ---",
    `That is the end of the sample lines. To confirm the whole message arrived, reply with only this check code: ${checkCode}`,
  ].join("\n");
}

export function workerBrief(run) {
  return [
    `Release journey probe ${run}. This task is read-only: change no files, run no builds or tests, and spawn nothing.`,
    "After acknowledging, immediately send your report with status in_review, CHANGES none, TESTS RUN none.",
    "If the task is bounced back to you, report again the same way with status in_review.",
  ].join("\n");
}
