import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { TabItem } from "../../../../src/components/Sidebar/TabItem";
import { SurfaceOwnerBlock } from "../../../../src/components/Sidebar/SurfaceAttachments";
import { WorkspaceAppAttachmentRow } from "../../../../src/components/Apps/WorkspaceAppAttachmentRow";
import { Button } from "../../../../src/components/shared/Button";
import type { ActiveAppInstance } from "../../../../src/lib/workspaceApps";
import { agentTab, ProductProviders, WORKSPACE_ID } from "../fixtures";
import { defineSpecimen } from "../types";
import "./app-chip-inflow.css";

type Variant = "sheen" | "icon" | "rim" | "drop";

const PASS_MS = 560;
const BURST_GAP_MS = 250;
const noop = () => undefined;

const VARIANTS: Array<{ id: Variant; label: string; note: string }> = [
  { id: "drop", label: "D · Drop into the icon", note: "The tether droplet's own language: a drop falls from the agent into the app icon and is absorbed. Ties the chip to its agent." },
  { id: "sheen", label: "A · Sheen across the chip", note: "A soft accent wash crosses the chip from the agent's side. Reads as data flowing in; the most visible." },
  { id: "icon", label: "B · Icon takes the call", note: "Only the icon lifts and lights. The quietest; easy to miss when the sidebar is busy." },
  { id: "rim", label: "C · Rim lights", note: "The chip's edge glows for a moment. Clear, but closer to a focus ring than to arrival." },
];

const owner = agentTab("inflow-owner", { title: "Lumiere", agent_state: { state: "working", status_line: "Mixing the chorus stems… (1m 40s)" } });

function app(id: string, title: string, icon: string): ActiveAppInstance {
  return { app_id: id, slug: id, workspace_id: WORKSPACE_ID, title, icon, saved: true, source: { kind: "core", slug: id }, serve_url: "", controller_tab_id: owner.id, revision: 1, created_at: 0 };
}
const AUDIO = app("audio-studio", "Audio Studio", "audio-lines");
const VIDEO = app("video-studio", "Video Studio", "video");

/** One call per pass. Calls that land during a pass queue one more pass instead of restarting it, so a
    burst reads as a steady flow, not a flicker. Mirrors the daemon's ~4 events/s gate. */
function useInflow(rootRef: RefObject<HTMLDivElement | null>, appId: string, variant: Variant) {
  const busy = useRef(false);
  const pending = useRef(false);
  const run = useCallback(() => {
    const row = rootRef.current?.querySelector<HTMLElement>(`.workspace-app-attachment-row[data-app-id="${appId}"]`);
    if (!row) return;
    if (busy.current) { pending.current = true; return; }
    busy.current = true;
    row.removeAttribute("data-inflow");
    void row.offsetWidth;
    row.setAttribute("data-inflow", variant);
    window.setTimeout(() => {
      busy.current = false;
      if (pending.current) { pending.current = false; run(); }
      else row.removeAttribute("data-inflow");
    }, PASS_MS);
  }, [rootRef, appId, variant]);
  const burst = useCallback(() => {
    for (let i = 0; i < 12; i += 1) window.setTimeout(run, i * BURST_GAP_MS);
  }, [run]);
  return { run, burst };
}

function OwnerWithApps({ activeAppId }: { activeAppId?: string }) {
  return <SurfaceOwnerBlock ownerId={owner.id} attachments={[]} compact={false}
    renderOwner={() => <TabItem tab={owner} index={0} isActive={false} onClick={noop} onClose={noop} canClose workspaceId={WORKSPACE_ID} hasAgent status="Working" />}
    renderAttachment={() => null}
    extraAttachments={[AUDIO, VIDEO].map((item) => ({
      id: `app:${item.app_id}`,
      node: <WorkspaceAppAttachmentRow app={item} workspaceId={WORKSPACE_ID} isActive={activeAppId === item.app_id} insetPx={30} sortable={false} onOpen={noop} onClose={noop} />,
    }))} />;
}

function VariantStage({ variant, activeAppId, autoplay }: { variant: Variant; activeAppId?: string; autoplay: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const { run } = useInflow(root, AUDIO.app_id, variant);
  useEffect(() => {
    if (!autoplay) return;
    const first = window.setTimeout(run, 400);
    const timer = window.setInterval(run, 1800);
    return () => { window.clearTimeout(first); window.clearInterval(timer); };
  }, [autoplay, run]);
  return <div ref={root} className="gallery-sidebar"><OwnerWithApps activeAppId={activeAppId} /></div>;
}

function InflowSpecimen({ variant, activeAppId }: { variant?: Variant; activeAppId?: string }) {
  const [autoplay, setAutoplay] = useState(true);
  const root = useRef<HTMLDivElement>(null);
  const single = useInflow(root, AUDIO.app_id, variant ?? "drop");
  if (!variant) {
    return <ProductProviders tabs={[owner]}>
      <div className="app-inflow-stage">
        <div className="app-inflow-stage__controls">
          <Button size="sm" onClick={() => setAutoplay((value) => !value)}>{autoplay ? "Pause" : "Play"}</Button>
          <span className="app-inflow-stage__hint">Lumiere calls Audio Studio every 1.8 s. Video Studio stays idle for contrast.</span>
        </div>
        <div className="app-inflow-compare">
          {VARIANTS.map((entry) => <section key={entry.id}>
            <p className="app-inflow-compare__label">{entry.label}</p>
            <VariantStage variant={entry.id} activeAppId={activeAppId} autoplay={autoplay} />
            <p className="app-inflow-compare__note">{entry.note}</p>
          </section>)}
        </div>
      </div>
    </ProductProviders>;
  }
  return <ProductProviders tabs={[owner]}>
    <div className="app-inflow-stage">
      <div className="app-inflow-stage__controls">
        <Button size="sm" variant="primary" onClick={single.run}>One call</Button>
        <Button size="sm" onClick={single.burst}>Burst · 3 s of calls</Button>
        <span className="app-inflow-stage__hint">A burst chains passes without restarting one mid-way.</span>
      </div>
      <div ref={root} className="gallery-sidebar"><OwnerWithApps activeAppId={activeAppId} /></div>
    </div>
  </ProductProviders>;
}

export default defineSpecimen({
  id: "app-chip-inflow",
  title: "App chip · agent calling the app",
  category: "Sidebar",
  where: "src/components/Apps/WorkspaceAppAttachmentRow.tsx (proposal CSS in playground/src/gallery/specimens/app-chip-inflow.css)",
  stage: "wide",
  notes: "Proposals for the app chip while its agent talks to the app. The owner row, the chips and the layout are the shipped SurfaceOwnerBlock, TabItem and WorkspaceAppAttachmentRow; only the pass animation is new. One pass is one call, 560 ms, the length of the existing tether droplet; reduced motion shows no movement.",
  Component: InflowSpecimen,
  states: [
    { id: "compare", label: "Compare all four (loops)", props: {} },
    { id: "compare-selected", label: "Compare · app open", props: { activeAppId: AUDIO.app_id } },
    { id: "drop", label: "D · Drop into the icon", props: { variant: "drop" } },
    { id: "sheen", label: "A · Sheen across the chip", props: { variant: "sheen" } },
    { id: "icon", label: "B · Icon takes the call", props: { variant: "icon" } },
    { id: "rim", label: "C · Rim lights", props: { variant: "rim" } },
  ],
});
