export function chatFloatingBottomInset(bottomBarTop: number, floatingTops: readonly number[]): number {
  return Math.ceil(Math.max(0, ...floatingTops.map((top) => bottomBarTop - top)));
}

const ELEMENT_NODE = 1;

interface BarMutation {
  type: string;
  addedNodes: ArrayLike<Node>;
  removedNodes: ArrayLike<Node>;
}

/** Whether bar mutations can reveal, hide, add or remove a floating control; text typed into the composer cannot. */
export function barMutationsAffectFloating(records: Iterable<BarMutation>, floatingSelector: string): boolean {
  const touchesFloating = (node: Node) => node.nodeType === ELEMENT_NODE
    && ((node as Element).matches(floatingSelector) || (node as Element).querySelector(floatingSelector) !== null);
  for (const record of records) {
    if (record.type !== "childList") return true;
    if (Array.from(record.addedNodes).some(touchesFloating) || Array.from(record.removedNodes).some(touchesFloating)) return true;
  }
  return false;
}
