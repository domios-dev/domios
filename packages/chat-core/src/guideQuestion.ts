import { buildDomiosMessage, DOMIOS_CLOSE_TAG, parseDomiosAttributes, stripPlainTypedTail } from "./domios";

const opening = "<domios ";
const languageInstruction = "Reply in the language the user last used with you. If there is no prior conversation, use the system language";

export function composeGuideQuestion(question: string, label: string, systemLanguage?: string): string {
  const language = systemLanguage ? ` (${systemLanguage})` : "";
  return buildDomiosMessage({ type: "guide-question", label }, `\n${question}\n\n${languageInstruction}${language}.\n`);
}

/** A presentation marker for direct chat text. It carries no sender authority. */
export function guideQuestionLabel(content: string): string | null {
  const wire = stripPlainTypedTail(content).trim();
  if (!wire.startsWith(opening) || !wire.endsWith(DOMIOS_CLOSE_TAG)) return null;
  const headerEnd = wire.indexOf(">");
  if (headerEnd < 0 || wire.indexOf(DOMIOS_CLOSE_TAG, headerEnd) !== wire.length - DOMIOS_CLOSE_TAG.length) return null;
  const attrs = parseDomiosAttributes(wire.slice("<domios".length, headerEnd));
  return attrs?.type === "guide-question" && !attrs.from && attrs.label?.trim() ? attrs.label : null;
}
