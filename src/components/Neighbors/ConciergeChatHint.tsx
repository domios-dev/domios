import { openNeighbor } from "./neighborFocus";
import { useNeighborPeer, useNeighborProjection } from "./neighborProjection";
import { t } from "../../i18n";

export function ConciergeChatHint({ friendship }: { friendship: string }) {
  const peer = useNeighborPeer();
  const projection = useNeighborProjection(peer ?? "local", friendship);
  const friend = projection[friendship]?.friend_display_name ?? t("your friend");
  const [beforeLink, afterLink] = t("Concierge for {friend} — {link}", { friend, link: "{link}" }).split("{link}");
  return <div className="ct-composer-lane mx-auto w-full px-3.5 py-2 text-sm text-[var(--ct-muted-fg)]">
    {beforeLink}<a className="underline" href={`domios://neighbor/${friendship}`} onClick={event => { event.preventDefault(); openNeighbor(friendship); }}>{t("message {friend} in Neighbors", { friend })}</a>{afterLink}
  </div>;
}
