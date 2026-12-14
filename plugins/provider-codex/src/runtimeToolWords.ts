import { canonicalJson } from "./canonicalJson";
import { oneLine, plainValue, readable } from "./plainText";
import { list, object, text } from "./runtimeProtocol";

const ARGUMENT_LIMIT = 4000;

/** An internal name such as "send_message" or "openPage" as words. */
export function nameWords(name: unknown): string {
  const words = oneLine(name).replace(/[_-]+/g," ").replace(/([a-z0-9])([A-Z])/g,"$1 $2").trim().toLowerCase();
  return words ? words[0].toUpperCase() + words.slice(1) : "";
}

/** One "name: value" line per field; text stays as the tool wrote it. */
export function valueLines(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(entry => plainValue(entry,ARGUMENT_LIMIT)).join("\n");
  if (typeof value !== "object") return plainValue(value);
  const fields = object(value);
  return Object.keys(fields).sort().map(key => {
    const entry = fields[key];
    return `${key}: ${typeof entry === "string" ? readable(entry,ARGUMENT_LIMIT) : plainValue(entry,ARGUMENT_LIMIT)}`;
  }).join("\n");
}

type Part = {type:"text";text:string} | {type:"image_url";image_url:{url:string}};

function imagePart(url: string | undefined): Part {
  if (url?.startsWith("data:")) return {type:"image_url",image_url:{url}};
  return {type:"text",text:url?.startsWith("[") ? url : url ? `Image: ${url}` : "Image"};
}

function part(raw: unknown): Part | undefined {
  const item = object(raw);
  switch (item.type) {
    case "text": case "inputText": case "input_text": return {type:"text",text:text(item.text) ?? ""};
    case "image": {
      const data = text(item.data);
      return imagePart(data?.startsWith("[") ? data : data ? `data:${item.mimeType};base64,${data}` : undefined);
    }
    case "inputImage": return imagePart(text(item.imageUrl));
    case "input_image": return imagePart(text(item.image_url));
    case "audio": case "inputAudio": case "input_audio": return {type:"text",text:"Audio"};
    case "encrypted_content": return undefined;
    case "resource": {
      const resource = object(item.resource);
      return {type:"text",text:text(resource.text) ?? `File: ${oneLine(resource.uri,1024)}`};
    }
    case "resource_link": return {type:"text",text:[oneLine(item.title) || oneLine(item.name),oneLine(item.uri,1024)].filter(Boolean).join(": ")};
    default: return {type:"text",text:valueLines(raw)};
  }
}

/** What a tool returned, without the wrapper it came in. Images keep the form the chat draws. */
export function toolOutput(value: unknown): string {
  if (typeof value === "string") return value;
  const result = object(value);
  const raw = Array.isArray(value) ? value : list(result.content);
  const parts = raw.map(part).filter((entry): entry is Part => !!entry && (entry.type !== "text" || !!entry.text.trim()));
  if (parts.some(entry => entry.type === "image_url")) return canonicalJson(parts);
  if (parts.length) return parts.map(entry => entry.type === "text" ? entry.text : "").join("\n");
  return Array.isArray(value) ? "" : valueLines(result.structuredContent);
}

export function toolError(value: unknown): string {
  return text(object(value).message) ?? (valueLines(value) || "The tool failed and gave no reason.");
}

export function waitWords(milliseconds: unknown): string {
  const total = Number(milliseconds);
  if (!Number.isFinite(total) || total < 0) return "";
  if (total < 1000) return "less than a second";
  const unit = (count: number,name: string) => count ? `${count} ${name}${count === 1 ? "" : "s"}` : "";
  const seconds = Math.round(total/1000);
  return [unit(Math.floor(seconds/3600),"hour"),unit(Math.floor(seconds/60)%60,"minute"),unit(seconds%60,"second")].filter(Boolean).join(" ");
}

export function webActionWords(type: unknown): string | undefined {
  switch (type) {
    case "search": return "Search";
    case "openPage": case "open_page": return "Open a page";
    case "findInPage": case "find_in_page": return "Find on a page";
    default: return undefined;
  }
}

/** Search results as a title, address and excerpt each; fields Codex does not describe are left out. */
export function webResults(results: unknown): string {
  return list(results).map(entry => {
    if (typeof entry === "string") return readable(entry,ARGUMENT_LIMIT);
    const result = object(entry);
    const lines = [oneLine(result.title),oneLine(result.url ?? result.link,1024),readable(result.snippet ?? result.text ?? result.description,500)].filter(Boolean);
    return lines.length ? lines.join("\n") : plainValue(entry,500);
  }).filter(Boolean).join("\n\n");
}

const AGENT_TOOLS: Record<string,string> = {
  spawnAgent:"Start an agent",sendInput:"Message an agent",sendMessage:"Message an agent",followupTask:"Give an agent more work",
  resumeAgent:"Resume an agent",wait:"Wait for agents",closeAgent:"Close an agent",interruptAgent:"Stop an agent",listAgents:"List agents",
};

export function rerouteWords(params: Record<string,unknown>): string {
  const from = oneLine(params.fromModel);
  const why = params.reason === "highRiskCyberActivity" ? " because it looked like high-risk cybersecurity work" : "";
  return `Codex moved this request${from ? ` from ${from}` : ""} to ${oneLine(params.toModel)}${why}. You can choose the model again in the model menu.`;
}

export function agentToolWords(tool: unknown): string {
  return AGENT_TOOLS[String(tool)] ?? (nameWords(tool) || "Agent activity");
}
