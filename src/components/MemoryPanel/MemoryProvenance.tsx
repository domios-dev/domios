import { createContext, useContext, type ReactNode } from "react";
import type { Neighbor } from "../Neighbors/neighborModel";
import { useNeighbors } from "../Neighbors/useNeighbors";
import { useAccount } from "../Settings/useAccount";
import type { MemAuthor } from "./types";
import { Chip } from "../shared/Chip";
import { colorForKind, memoryKindLabel } from "./nodeKind";
import { getLocale, t } from "../../i18n";

export type MemoryFriend = Pick<Neighbor, "uid" | "friendship_id" | "displayName">;
export const MemoryFriendsContext = createContext<readonly MemoryFriend[]>([]);

function formatDay(date: Date): string {
  const locale = getLocale() === "en" ? "en-GB" : getLocale();
  return new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }).format(date);
}

function formatTime(date: Date): string {
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit" }).format(date);
}

function memoryDate(value?: string | null) {
  const date = value ? new Date(value) : null;
  return date && Number.isFinite(date.getTime()) ? date : null;
}

function friendName(author: MemAuthor, friends: readonly MemoryFriend[]): string | null {
  const friend = friends.find(friend => author.friendship_id
    ? friend.friendship_id === author.friendship_id && (!author.account_uid || friend.uid === author.account_uid)
    : friend.uid === author.account_uid);
  return friend?.displayName?.trim() || null;
}

export function memoryProvenance(author: MemAuthor | null | undefined, friends: readonly MemoryFriend[]): string | null {
  if (author?.kind !== "neighbor") return null;
  const name = friendName(author, friends);
  return name ? t("From {name} · neighbor", { name }) : t("From a neighbor");
}

export function MemoryFriendsProvider({ children }: { children: ReactNode }) {
  const { model } = useAccount();
  const identity = model.kind === "signed_in" ? model.identity.uid : null;
  const { list } = useNeighbors(identity);
  return <MemoryFriendsContext.Provider value={list?.friends ?? []}>{children}</MemoryFriendsContext.Provider>;
}

export function MemoryProvenance({ author, createdAt, compact = false, inline = false }: { author?: MemAuthor | null; createdAt?: string | null; compact?: boolean; inline?: boolean }) {
  const friends = useContext(MemoryFriendsContext);
  const label = memoryProvenance(author, friends);
  if (!label || !author) return null;
  const name = friendName(author, friends);
  const initials = name ? name.split(/\s+/).map(part => Array.from(part)[0]).slice(0, 2).join("").toUpperCase() : "?";
  const date = memoryDate(createdAt);
  const savedAt = date ? `${formatDay(date)} ${formatTime(date)}` : null;
  const agent = author?.label?.trim();
  const saved = agent
    ? (savedAt ? t("Saved by their agent {agent} · {time}", { agent, time: savedAt }) : t("Saved by their agent {agent}", { agent }))
    : (savedAt ? t("Saved {time}", { time: savedAt }) : null);
  return <div className={inline ? "contents" : "min-w-0 text-xs text-[var(--ct-muted-fg)]"}>
    <div data-testid="memory-provenance" aria-label={label} className="flex min-w-0 items-center gap-1.5">
      <span aria-hidden="true" className="flex size-4 shrink-0 items-center justify-center rounded-full bg-[var(--ct-bg-hover)] text-[10px] font-semibold text-[var(--ct-fg)]">{initials}</span>
      <span className="min-w-0 truncate">{label}</span>
    </div>
    {!compact && saved && <span className={inline ? undefined : "mt-1 block pl-[22px]"} title={date?.toLocaleString()}>{saved}</span>}
  </div>;
}

export function MemoryDetailMetadata({ author, updatedAt, createdAt, importance }: {
  author?: MemAuthor | null;
  updatedAt?: string | null;
  createdAt?: string | null;
  importance?: number | null;
}) {
  const updated = memoryDate(updatedAt);
  const created = memoryDate(createdAt);
  return (
    <div className="flex flex-wrap items-baseline gap-x-3.5 gap-y-1 text-xs text-[var(--ct-muted-fg)] tabular-nums">
      <MemoryProvenance author={author} createdAt={createdAt} inline />
      {updated && <time dateTime={updatedAt ?? undefined} title={updated.toLocaleString()}>{t("Updated {date}", { date: formatDay(updated) })}</time>}
      {created && <time dateTime={createdAt ?? undefined} title={created.toLocaleString()}>{t("Created {date}", { date: formatDay(created) })}</time>}
      {importance != null && <MemoryImportance value={importance} />}
    </div>
  );
}

export function MemoryKindChip({ kind }: { kind: string }) {
  const color = colorForKind(kind);
  return <Chip className="!h-[22px] !rounded-md !border-0 !px-2 !text-xs !font-semibold" style={{ background: `color-mix(in srgb, ${color} 14%, transparent)`, color }}>{memoryKindLabel(kind)}</Chip>;
}

export function MemoryImportance({ value }: { value: number }) {
  return (
    <span className="inline-flex items-center gap-1.5" title={t("Importance: {value} of 5", { value })}>
      {t("Importance")} <span className="sr-only">{t("{value} of 5", { value })}</span>
      <span aria-hidden="true" className="inline-flex gap-[3px]">
        {[1, 2, 3, 4, 5].map(level => (
          <span key={level} className="size-[7px] rounded-full bg-[var(--ct-fg)]/18" style={{ backgroundImage: `linear-gradient(to right, var(--ct-accent) ${Math.max(0, Math.min(1, value - level + 1)) * 100}%, transparent 0)` }} />
        ))}
      </span>
    </span>
  );
}
