import { createContext, useContext, useLayoutEffect, useSyncExternalStore, type ReactNode } from "react";
import type { ChatCardMenuItem, MessageMenuKind } from "./blocks/ChatBlockHost";
import { t } from "@codeterm/chat-core";

/**
 * One menu per chat row. A tool card's own items (Copy output, Details, Open full screen…) and its message's
 * items (Reply, Copy, Select…) merge into one list. On desktop the message's side-dot menu shows it
 * and the card draws no ⋮. On a compact touch surface the card's ⋮ shows it and the row draws no dot.
 */

type Group = "reply" | "view" | "copy" | "ask" | "act";
const GROUP: Record<MessageMenuKind, Group> = {
  reply: "reply", open: "view", copy: "copy", "copy-markdown": "copy", ask: "ask", details: "ask", select: "act", fork: "act", revert: "act", delete: "act",
};
const GROUPS: Group[] = ["reply", "view", "copy", "ask", "act"];
const ORDER: MessageMenuKind[] = ["reply", "open", "copy", "copy-markdown", "ask", "details", "select", "fork", "revert", "delete"];

export function messageMenuGroup(item: ChatCardMenuItem): Group {
  return item.kind ? GROUP[item.kind] : "copy";
}

/**
 * Merges a card's items into its message's items. Reply stays first; the card's version wins where both offer
 * the same kind (its output is the card's Copy). Items without a kind are the card's own (Copy command,
 * View changes…) and sit with the copy actions.
 */
export function mergeMessageMenu(message: readonly ChatCardMenuItem[], card: readonly ChatCardMenuItem[]): ChatCardMenuItem[] {
  const cardKinds = new Set(card.map((item) => item.kind).filter(Boolean));
  const rank = (item: ChatCardMenuItem) => GROUPS.indexOf(messageMenuGroup(item)) * 100 + (item.kind ? ORDER.indexOf(item.kind) : ORDER.indexOf("copy") + 0.5);
  const merged = [
    ...card.map((item) => item.kind === "copy" ? { ...item, label: t("Copy") } : item),
    ...message.filter((item) => !item.kind || !cardKinds.has(item.kind)),
  ];
  return merged.map((item, index) => ({ item, index })).sort((a, b) => rank(a.item) - rank(b.item) || a.index - b.index).map(({ item }) => item);
}

/** The card that speaks for a row; the first card to claim it wins. Only subscribers hear a claim, so the row and its context stay still. */
export interface RowMenuOwner {
  current(): string | null;
  subscribe(listener: () => void): () => void;
  claim(key: string): void;
  release(key: string): void;
}

export function createRowMenuOwner(): RowMenuOwner {
  let owner: string | null = null;
  const listeners = new Set<() => void>();
  const set = (next: string | null) => {
    if (next === owner) return;
    owner = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    current: () => owner,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    claim: (key) => set(owner ?? key),
    release: (key) => { if (owner === key) set(null); },
  };
}

/** A card speaks for its row while the row is free or its own; a lost race renders it again with its own ⋮. */
export function speaksForRow(owner: string | null, key: string): boolean {
  return owner === null || owner === key;
}

export interface MessageMenuBridge {
  /** The message row's own items, built when a menu draws them. */
  messageItems(): ChatCardMenuItem[];
  owner: RowMenuOwner;
  /** The owner's current items, read by the row's menu when it opens. */
  publish(key: string, items: readonly ChatCardMenuItem[]): void;
}

const MessageMenuBridgeContext = createContext<MessageMenuBridge | null>(null);
const NO_OWNER_SUBSCRIPTION = () => () => {};

export const MessageMenuBridgeProvider = MessageMenuBridgeContext.Provider;

/** Cards inside this (a tool stream's members, one of several diffs) keep their own ⋮ instead of speaking for the row. */
export function RowMenuIsolate({ children }: { children: ReactNode }) {
  return <MessageMenuBridgeContext.Provider value={null}>{children}</MessageMenuBridgeContext.Provider>;
}

/** Joins a card's menu to its row: returns the bridge while this card owns the row's menu, otherwise null. */
export function useRowMenu(key: string, items: readonly ChatCardMenuItem[], enabled: boolean): MessageMenuBridge | null {
  const bridge = useContext(MessageMenuBridgeContext);
  const active = enabled ? bridge : null;
  const owner = active?.owner;
  const readSpeaks = () => owner ? speaksForRow(owner.current(), key) : false;
  const speaks = useSyncExternalStore(owner?.subscribe ?? NO_OWNER_SUBSCRIPTION, readSpeaks, readSpeaks);
  useLayoutEffect(() => {
    if (owner && speaks) owner.claim(key);
  }, [owner, speaks, key]);
  useLayoutEffect(() => () => owner?.release(key), [owner, key]);
  useLayoutEffect(() => {
    if (active && active.owner.current() === key) active.publish(key, items);
  });
  return speaks ? active : null;
}
