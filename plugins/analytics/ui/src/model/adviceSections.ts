/** Marker lines the advisor prompt (review-prompt.md) puts around the two parts of a report. */
export const OWNER_MARKER = "=== OWNER SUMMARY ===";
export const DETAILS_MARKER = "=== MAIN DETAILS ===";

export interface AdviceSections {
  /** What the owner reads; empty for runs written before the markers existed. */
  summary: string;
  /** The machine findings for Main; the whole text for old runs. */
  details: string;
}

const markerLine = (marker: string) => new RegExp(`^[ \\t]*${marker}[ \\t]*$`, "m");

export function splitAdviceText(text: string): AdviceSections {
  const owner = markerLine(OWNER_MARKER).exec(text);
  const main = markerLine(DETAILS_MARKER).exec(text);
  if (!owner || !main || main.index < owner.index) return { summary: "", details: text };
  const preface = text.slice(0, owner.index).trim();
  const summary = text.slice(owner.index + owner[0].length, main.index).trim();
  const details = text.slice(main.index + main[0].length).trim();
  return { summary, details: [preface, details].filter(Boolean).join("\n\n") };
}
