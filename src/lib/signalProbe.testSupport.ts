/** A long-lived parent signal (component or app lifetime) that reports which abort listeners are still attached. */
export function longLivedSignal() {
  const controller = new AbortController();
  const signal = controller.signal;
  const attached = new Map<EventListenerOrEventListenerObject, boolean>();
  const add = signal.addEventListener.bind(signal), remove = signal.removeEventListener.bind(signal);
  // Registered first, so it runs before any probed listener and drops the ones `once` removes on dispatch.
  add("abort", () => { for (const [listener, once] of attached) if (once) attached.delete(listener); });
  signal.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (type === "abort" && !signal.aborted) attached.set(listener, typeof options === "object" && options.once === true);
    add(type, listener, options);
  }) as AbortSignal["addEventListener"];
  signal.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | EventListenerOptions) => {
    if (type === "abort") attached.delete(listener);
    remove(type, listener, options);
  }) as AbortSignal["removeEventListener"];
  return { controller, signal, attached: () => attached.size };
}
