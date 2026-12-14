import type { RuntimeCommand, RuntimeContext } from "@codeterm/plugin-sdk";
import { list, object, text } from "./runtimeProtocol";
import { oneLine } from "./plainText";

const MAX_SKILLS = 120;
const TOKEN = /(^|[\s(])([$/])([A-Za-z0-9_][\w:.-]*)/g;

/** The person's enabled skills as `$name`, the way the Codex terminal writes them. */
export function skillCommands(value: unknown): RuntimeCommand[] {
  const seen = new Set<string>();
  const commands: RuntimeCommand[] = [];
  for (const raw of list(object(value).data).flatMap(entry => list(object(entry).skills))) {
    const skill = object(raw);
    const name = text(skill.name)?.trim(), path = text(skill.path);
    if (!name || !path || skill.enabled === false || seen.has(name) || name.length > 200 || commands.length >= MAX_SKILLS) continue;
    seen.add(name);
    const description = text(object(skill.interface).shortDescription) ?? text(skill.shortDescription) ?? text(skill.description);
    commands.push({name:`$${name}`,description:oneLine(description,300),path});
  }
  return commands;
}

/** Skills a message names: `$name` anywhere, `/name` only where a command is typed. */
export function skillInputs(ctx: RuntimeContext, message: string): {type:"skill";name:string;path:string}[] {
  const known = new Map((ctx.settings.commands ?? []).flatMap(command => command.path ? [[command.name,command.path] as const] : []));
  const found = new Map<string,string>();
  if (known.size) for (const match of message.matchAll(TOKEN)) {
    if (match[2] === "/" && match.index !== 0) continue;
    const name = [match[3],match[3].replace(/[.:-]+$/,"")].find(candidate => known.has(`$${candidate}`));
    if (name) found.set(name,known.get(`$${name}`)!);
  }
  return [...found].map(([name,path]) => ({type:"skill",name,path}));
}

/** Names a message carried beside its text, unless the text already says them. */
export function namedInputs(parts: readonly Record<string,unknown>[], message: string): string[] {
  return parts.flatMap(part => {
    const name = text(part.name)?.trim();
    if (!name || part.type !== "skill" && part.type !== "mention" || ["$","/","@"].some(sign => message.includes(sign + name))) return [];
    return [(part.type === "skill" ? "$" : "@") + name];
  });
}
