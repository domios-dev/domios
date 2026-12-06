const YOUTUBE_VIDEO_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE_MAX_START_SECONDS = 86_400;
const YOUTUBE_TITLE_MAX_CHARS = 200;

const ALLOWED_YOUTUBE_HOSTS = new Set([
  "youtu.be",
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

const ALLOWED_YOUTUBE_ATTRS = new Set(["type", "id", "url", "start", "title"]);

// Code fences and inline code spans stay literal syntax even when they show tag examples.
const TOKENS = /(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n\1[^\n]*(?:\n|$)|$)|(`+)[\s\S]*?\2|<domios\s+[^<>]*?\s*\/>/g;
const MARKER = /^<domios\s+([^<>]*?)\s*\/>$/;
const ATTRIBUTE = /([a-z]+)=(?:"([^"<>]*)"|'([^'<>]*)')/g;

export interface YoutubeMarker {
  start: number;
  end: number;
  text: string;
  videoId: string;
  startSeconds?: number;
  title?: string;
}

export type YoutubeSegment =
  | { kind: "text"; value: string }
  | { kind: "youtube"; marker: YoutubeMarker };

export interface ParsedYoutubeUrl {
  videoId: string;
  startSeconds?: number;
}

function decodeXmlEntities(value: string): string {
  return value.replace(/&(amp|quot|apos|lt|gt);/g, (_, name: string) => {
    switch (name) {
      case "amp": return "&";
      case "quot": return '"';
      case "apos": return "'";
      case "lt": return "<";
      case "gt": return ">";
      default: return `&${name};`;
    }
  });
}

export function isValidYoutubeVideoId(value: string): boolean {
  return YOUTUBE_VIDEO_ID_PATTERN.test(value);
}

/** Parses seconds (`83`, `83s`) or HMS (`1m23s`, `1h2m3s`) within `0..86400`; returns `null` when malformed. */
export function parseYoutubeStartSeconds(raw: string | null | undefined): number | undefined | null {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^\d+s?$/i.test(trimmed)) {
    const seconds = Number.parseInt(trimmed.replace(/s$/i, ""), 10);
    return Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= YOUTUBE_MAX_START_SECONDS ? seconds : null;
  }
  const hms = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/i.exec(trimmed);
  if (!hms || (!hms[1] && !hms[2] && !hms[3])) return null;
  const hours = hms[1] ? Number.parseInt(hms[1], 10) : 0;
  const minutes = hms[2] ? Number.parseInt(hms[2], 10) : 0;
  const seconds = hms[3] ? Number.parseInt(hms[3], 10) : 0;
  const total = hours * 3600 + minutes * 60 + seconds;
  return Number.isSafeInteger(total) && total >= 0 && total <= YOUTUBE_MAX_START_SECONDS ? total : null;
}

function extractUrlStartSeconds(url: URL): number | undefined | null {
  const rawT = url.searchParams.get("t");
  const rawStart = url.searchParams.get("start");
  let parsedT: number | undefined;
  if (rawT !== null) {
    const value = parseYoutubeStartSeconds(rawT);
    if (value === null) return null;
    parsedT = value;
  }
  let parsedStart: number | undefined;
  if (rawStart !== null) {
    const value = parseYoutubeStartSeconds(rawStart);
    if (value === null) return null;
    parsedStart = value;
  }
  if (parsedT !== undefined) return parsedT;
  if (parsedStart !== undefined) return parsedStart;
  if (url.hash) {
    const hashMatch = /^#t=([0-9hms]+)$/i.exec(url.hash);
    if (hashMatch) return parseYoutubeStartSeconds(hashMatch[1]);
  }
  return undefined;
}

export function parseYoutubeUrl(rawUrl: string): ParsedYoutubeUrl | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  if (url.username || url.password || url.port) return null;
  const host = url.hostname.toLowerCase();
  if (!ALLOWED_YOUTUBE_HOSTS.has(host)) return null;

  const segments = url.pathname.split("/").filter(Boolean);
  let videoId: string | null = null;
  if (host === "youtu.be") {
    if (segments.length === 1) videoId = segments[0];
  } else if (segments.length === 1 && segments[0] === "watch") {
    videoId = url.searchParams.get("v");
  } else if (segments.length === 2 && (segments[0] === "shorts" || segments[0] === "embed" || segments[0] === "live")) {
    videoId = segments[1];
  }
  if (!videoId || !isValidYoutubeVideoId(videoId)) return null;

  const startSeconds = extractUrlStartSeconds(url);
  if (startSeconds === null) return null;
  return startSeconds !== undefined && startSeconds > 0 ? { videoId, startSeconds } : { videoId };
}

function parseAttributes(raw: string): Map<string, string> | null {
  const attrs = new Map<string, string>();
  let cursor = 0;
  for (const attr of raw.matchAll(ATTRIBUTE)) {
    const gap = raw.slice(cursor, attr.index);
    if ((cursor > 0 && !/^\s+$/.test(gap)) || (cursor === 0 && gap.trim())) return null;
    const name = attr[1];
    if (attrs.has(name) || !ALLOWED_YOUTUBE_ATTRS.has(name)) return null;
    const value = attr[2] ?? attr[3] ?? "";
    attrs.set(name, decodeXmlEntities(value));
    cursor = attr.index! + attr[0].length;
  }
  if (raw.slice(cursor).trim()) return null;
  return attrs;
}

function parseOptionalTitle(raw: string | undefined): string | undefined | null {
  if (raw === undefined) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= YOUTUBE_TITLE_MAX_CHARS ? trimmed : trimmed.slice(0, YOUTUBE_TITLE_MAX_CHARS);
}

export function youtubeMarkers(text: string): YoutubeMarker[] {
  if (!text.includes("<domios")) return [];
  const rows: YoutubeMarker[] = [];
  for (const token of text.matchAll(TOKENS)) {
    if (!token[0].startsWith("<domios")) continue;
    const match = MARKER.exec(token[0]);
    if (!match) continue;
    const attrs = parseAttributes(match[1]);
    if (!attrs || attrs.get("type") !== "youtube") continue;

    const rawId = attrs.get("id");
    const rawUrl = attrs.get("url");
    if (rawId === undefined && rawUrl === undefined) continue;

    let videoId: string | null = null;
    let urlStartSeconds: number | undefined;
    if (rawId !== undefined) {
      if (!isValidYoutubeVideoId(rawId)) continue;
      videoId = rawId;
    }
    if (rawUrl !== undefined) {
      const parsed = parseYoutubeUrl(rawUrl);
      if (!parsed) continue;
      if (videoId !== null && videoId !== parsed.videoId) continue;
      videoId = parsed.videoId;
      urlStartSeconds = parsed.startSeconds;
    }
    if (!videoId) continue;

    const attrStart = parseYoutubeStartSeconds(attrs.get("start"));
    if (attrStart === null) continue;
    const resolvedStart = attrStart !== undefined ? attrStart : urlStartSeconds;

    const title = parseOptionalTitle(attrs.get("title"));
    if (title === null) continue;

    rows.push({
      start: token.index!,
      end: token.index! + token[0].length,
      text: token[0],
      videoId,
      ...(resolvedStart !== undefined && resolvedStart > 0 ? { startSeconds: resolvedStart } : {}),
      ...(title !== undefined ? { title } : {}),
    });
  }
  return rows;
}

export function hasYoutubeMarkers(text: string): boolean {
  return youtubeMarkers(text).length > 0;
}

export function splitYoutubeMarkers(text: string): YoutubeSegment[] {
  const markers = youtubeMarkers(text);
  if (!markers.length) return [{ kind: "text", value: text }];
  const segments: YoutubeSegment[] = [];
  let cursor = 0;
  for (const marker of markers) {
    if (marker.start > cursor) segments.push({ kind: "text", value: text.slice(cursor, marker.start) });
    segments.push({ kind: "youtube", marker });
    cursor = marker.end;
  }
  if (cursor < text.length) segments.push({ kind: "text", value: text.slice(cursor) });
  return segments;
}

function assertValidVideoId(videoId: string): string {
  if (!isValidYoutubeVideoId(videoId)) throw new Error("Invalid YouTube video id");
  return videoId;
}

function validPositiveStart(startSeconds?: number): number | undefined {
  if (startSeconds === undefined) return undefined;
  return Number.isSafeInteger(startSeconds) && startSeconds > 0 && startSeconds <= YOUTUBE_MAX_START_SECONDS
    ? startSeconds
    : undefined;
}

export function youtubeThumbnailUrl(videoId: string): string {
  return `https://i.ytimg.com/vi/${assertValidVideoId(videoId)}/hqdefault.jpg`;
}

export function youtubeEmbedUrl(videoId: string, startSeconds?: number): string {
  const id = assertValidVideoId(videoId);
  const start = validPositiveStart(startSeconds);
  return `https://www.youtube-nocookie.com/embed/${id}?autoplay=1&rel=0${start ? `&start=${start}` : ""}`;
}

export function youtubeWatchUrl(videoId: string, startSeconds?: number): string {
  const id = assertValidVideoId(videoId);
  const start = validPositiveStart(startSeconds);
  return `https://www.youtube.com/watch?v=${id}${start ? `&t=${start}s` : ""}`;
}

export function formatYoutubeTimestamp(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const secs = clamped % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(secs).padStart(2, "0")}`
    : `${minutes}:${String(secs).padStart(2, "0")}`;
}
