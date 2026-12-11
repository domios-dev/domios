export interface CameraPolicyState { initialized: boolean; moved: boolean; revision: string }

export interface CameraPolicyInput {
  ready: boolean;
  /** Whether an untouched camera is re-fitted when its revision changes. */
  followFit: boolean;
  /** `false` on handheld boards, where browser bars and the keyboard resize the viewport. */
  fitOnResize: boolean;
  width: number;
  height: number;
  content: string;
}

export function cameraRevision(input: Pick<CameraPolicyInput, "fitOnResize" | "width" | "height" | "content">): string {
  return input.fitOnResize ? `${input.width}:${input.height}:${input.content}` : input.content;
}

/** The only automatic fits: the first show, and a changed revision under a camera the user has not moved. */
export function cameraStep(state: CameraPolicyState, input: CameraPolicyInput): { fit: "initial" | "follow" | null; revision: string } {
  const revision = cameraRevision(input);
  if (!input.ready) return { fit: null, revision };
  if (!state.initialized) return { fit: "initial", revision };
  return { fit: input.followFit && !state.moved && state.revision !== revision ? "follow" : null, revision };
}

/** A phone or tablet: the primary pointer is a finger. */
export function isHandheldViewport(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;
}
