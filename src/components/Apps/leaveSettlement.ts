export interface LeaveTransition {
  property: string | null;
  playState: AnimationPlayState;
}

/** Whether a fade of `property` is still live; a finished or cancelled one no longer holds the leave. */
export function isLiveFade(transition: LeaveTransition, property: string): boolean {
  return transition.property === property && (transition.playState === "running" || transition.playState === "paused");
}

/**
 * A leaving element waits only for a live fade of `property`; without one (an unrendered element, a
 * skipped fade) its leave is already complete. `null` means no Web Animations: transitionend settles it.
 */
export function leaveSettlement(transitions: readonly LeaveTransition[] | null, property: string): "wait" | "settled" {
  if (transitions === null) return "wait";
  return transitions.some((transition) => isLiveFade(transition, property)) ? "wait" : "settled";
}

/** Calls `done` once `element`'s live fade of `property` finishes or is cancelled, or at once when none runs. */
export function settleLeave(element: Element | null, property: string, done: () => void): () => void {
  const animations = element === null ? [] : typeof element.getAnimations === "function" ? element.getAnimations() : null;
  const transitions = animations?.map((animation) => ({ animation, property: transitionProperty(animation), playState: animation.playState })) ?? null;
  if (leaveSettlement(transitions, property) === "settled") {
    done();
    return () => {};
  }
  if (!transitions) return () => {};
  let live = true;
  const finish = () => { if (live) done(); };
  const fades = transitions.filter((transition) => isLiveFade(transition, property)).map(({ animation }) => animation.finished);
  void Promise.all(fades).then(finish, finish);
  return () => { live = false; };
}

function transitionProperty(animation: Animation): string | null {
  return "transitionProperty" in animation ? String((animation as CSSTransition).transitionProperty) : null;
}
