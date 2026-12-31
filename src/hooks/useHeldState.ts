import { useCallback, useRef, useState } from "react";

/** useState whose setter drops a value equal to the last one it set. React's own bailout still renders
 *  the component once its fiber has pending work, so repeated resets from effects and observers cost commits. */
export function useHeldState<T>(initial: T, onWrite?: (changed: boolean, next: T) => void): [T, (next: T) => void] {
  const [state, setState] = useState(initial);
  const held = useRef(initial);
  const observer = useRef(onWrite);
  observer.current = onWrite;
  const set = useCallback((next: T) => {
    const changed = !Object.is(held.current, next);
    observer.current?.(changed, next);
    if (!changed) return;
    held.current = next;
    setState(() => next);
  }, []);
  return [state, set];
}
