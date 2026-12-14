import type { RuntimeCommand, RuntimeContext } from "@codeterm/plugin-sdk";
import { list, object, text } from "./runtimeProtocol";
import { oneLine } from "./plainText";

const MAX_SKILLS = 120;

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

/** The skill a message opens with, as the menu writes it; Codex itself looks for names further on, as in its terminal. */
export function skillInputs(ctx: RuntimeContext, message: string): {type:"skill";name:string;path:string}[] {
  const name = /^\s*[$/](\S+)/.exec(message)?.[1];
  const path = name && ctx.settings.commands?.find(command => command.name === `$${name}`)?.path;
  return path ? [{type:"skill",name,path}] : [];
}

function says(message: string, word: string): boolean {
  return message.split(/[\s,;()[\]"'`]+/).some(part => part === word || part.replace(/[.:!?]+$/,"") === word);
}

/** Names a message carried beside its text, unless the text already says them. */
export function namedInputs(parts: readonly Record<string,unknown>[], message: string): string[] {
  return parts.flatMap(part => {
    const name = text(part.name)?.trim();
    if (!name || part.type !== "skill" && part.type !== "mention" || ["$","/","@"].some(sign => says(message,sign + name))) return [];
    return [(part.type === "skill" ? "$" : "@") + name];
  });
}
