import { msg } from "@codeterm/chat-core";
import type { ToolEventKind } from "@codeterm/chat-core";
import { toolGlyphs, type ToolGlyph } from "./toolGlyphs";

export interface ToolKindVisual {
  glyph: ToolGlyph;
  color: `var(--ct-${string})`;
  label: string;
}

export const toolTones = {
  success: "var(--ct-green)",
  info: "var(--ct-blue)",
  warning: "var(--ct-yellow)",
  danger: "var(--ct-red)",
  muted: "var(--ct-muted-fg)",
} as const;

export const toolKindVisual: Record<ToolEventKind, ToolKindVisual> = {
  command: { glyph: toolGlyphs.command, color: toolTones.info, label: msg("command") },
  edit: { glyph: toolGlyphs.edit, color: toolTones.success, label: msg("edit") },
  read: { glyph: toolGlyphs.read, color: toolTones.info, label: msg("read") },
  search: { glyph: toolGlyphs.search, color: toolTones.warning, label: msg("search") },
  task: { glyph: toolGlyphs.task, color: toolTones.info, label: msg("task") },
  fetch: { glyph: toolGlyphs.fetch, color: toolTones.info, label: msg("fetch") },
  codeterm: { glyph: toolGlyphs.codeterm, color: toolTones.info, label: msg("codeterm") },
  web: { glyph: toolGlyphs.web, color: toolTones.info, label: msg("web") },
  image: { glyph: toolGlyphs.image, color: toolTones.info, label: msg("image") },
  agent: { glyph: toolGlyphs.task, color: toolTones.info, label: msg("agent") },
  generic: { glyph: toolGlyphs.generic, color: toolTones.muted, label: msg("tool") },
};
