export const DISPLAY_FIELD_NAMES: Set<string>;

export interface UntranslatedDisplayField {
  file: string;
  line: number;
  field: string;
  kind: "literal" | "template";
  text: string;
  start: number;
  end: number;
}

export interface UntranslatedViewModelReturn {
  file: string;
  line: number;
  fn: string;
  kind: "literal" | "template";
  text: string;
  start: number;
  end: number;
}

export interface UntranslatedMsgUsage {
  file: string;
  line: number;
  expr: string;
}

export interface DocumentedException {
  file: string;
  line: number;
  reason: string;
  scope: "file" | "line";
  target: string;
}

export interface ReasonlessIgnore {
  file: string;
  line: number;
  comment: string;
}

export interface DisplayAuditResult {
  untranslatedDisplayFields: UntranslatedDisplayField[];
  untranslatedViewModelReturns: UntranslatedViewModelReturn[];
  untranslatedMsgUsages: UntranslatedMsgUsage[];
  exceptions: DocumentedException[];
  reasonlessIgnores: ReasonlessIgnore[];
}

export function lineNumberFromOffsets(offsets: number[], pos: number): number;
export function auditDisplayStrings(
  files: ReadonlyArray<{ path: string; code: string }>,
  repoRoot: string,
): DisplayAuditResult;
