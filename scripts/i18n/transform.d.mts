export const I18N_VIRTUAL_SPECIFIER: string;
export const TRANSLATABLE_HOST_ATTRS: Set<string>;
export const CHECKED_ATTRIBUTE_COMPONENTS: Readonly<Record<string, Set<string>>>;
export const NON_UI_TAGS: Set<string>;

export interface TransformEdit {
  start: number;
  end: number;
  replacement: string;
}

export interface WrappedLiteral {
  kind: "text" | "attr" | "attr-allowlisted";
  tag: string;
  attr?: string;
  key: string;
  start: number;
}

export interface MixedSentence {
  tag: string;
  preview: string;
  start: number;
}

export interface UncheckedComponentAttr {
  tag: string;
  attr: string;
  text: string;
  start: number;
}

export interface ExplicitCall {
  kind: "t" | "tp" | "msg";
  key: string;
  one?: string;
  ctx?: string;
  start: number;
}

export interface SourceAnalysis {
  edits: TransformEdit[];
  wrapped: WrappedLiteral[];
  mixedSentences: MixedSentence[];
  uncheckedComponentAttrs: UncheckedComponentAttr[];
  explicitCalls: ExplicitCall[];
}

export interface TransformResult extends SourceAnalysis {
  code: string;
  changed: boolean;
}

export function cleanJsxText(raw: string): string;
export function isMeaningfulUiText(text: string): boolean;
export function isHostElementTag(tagName: string): boolean;
export function isTranslatableFile(filePath: string): boolean;
export function analyzeSource(code: string, filename?: string): SourceAnalysis;
export function transformSource(
  code: string,
  filename?: string,
  options?: { importSpecifier?: string },
): TransformResult;
export function resolveI18nModulePath(rootDir: string): string;
