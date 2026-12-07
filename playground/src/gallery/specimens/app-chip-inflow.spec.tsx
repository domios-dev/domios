import { useEffect, useState } from "react";
import { TabItem } from "../../../../src/components/Sidebar/TabItem";
import { SurfaceOwnerBlock } from "../../../../src/components/Sidebar/SurfaceAttachments";
import { WorkspaceAppAttachmentRow } from "../../../../src/components/Apps/WorkspaceAppAttachmentRow";
import { Button } from "../../../../src/components/shared/Button";
import { recordAppActivity } from "../../../../src/lib/surfaceActivity";
import type { ActiveAppInstance } from "../../../../src/lib/workspaceApps";
import { agentTab, ProductProviders, WORKSPACE_ID } from "../fixtures";
import { defineSpecimen } from "../types";
import "./app-chip-inflow.css";

const noop = () => undefined;
const owner = agentTab("inflow-owner", { title: "Lumiere", agent_state: { state: "working", status_line: "Mixing the chorus stems… (1m 40s)" } });

function app(id: string, title: string, icon: string): ActiveAppInstance {
  return { app_id: id, slug: id, workspace_id: WORKSPACE_ID, title, icon, saved: true, source: { kind: "core", slug: id }, serve_url: "", controller_tab_id: owner.id, revision: 1, created_at: 0 };
}
const AUDIO = app("audio-studio", "Audio Studio", "audio-lines");
const VIDEO = app("video-studio", "Video Studio", "video");

// The daemon's app-activity event, as the multiplexer receives it.
const call = () => recordAppActivity({ app_id: AUDIO.app_id, verb: "render" });
const burst = () => { for (let i = 0; i < 12; i += 1) window.setTimeout(call, i * 250); };

function InflowSpecimen({ activeAppId, loop = false }: { activeAppId?: string; loop?: boolean }) {
  const [playing, setPlaying] = useState(loop);
  useEffect(() => {
    if (!playing) return;
    const first = window.setTimeout(call, 400);
    const timer = window.setInterval(call, 1800);
    return () => { window.clearTimeout(first); window.clearInterval(timer); };
  }, [playing]);
  return <ProductProviders tabs={[owner]}>
    <div className="app-inflow-stage">
      <div className="app-inflow-stage__controls">
        <Button size="sm" variant="primary" onClick={call}>One call</Button>
        <Button size="sm" onClick={burst}>Burst · 3 s of calls</Button>
        <Button size="sm" onClick={() => setPlaying((value) => !value)}>{playing ? "Stop loop" : "Loop"}</Button>
        <span className="app-inflow-stage__hint">Lumiere calls Audio Studio; Video Studio stays idle. A burst chains drops instead of restarting one.</span>
      </div>
      <div className="gallery-sidebar">
        <SurfaceOwnerBlock ownerId={owner.id} attachments={[]} compact={false}
          renderOwner={() => <TabItem tab={owner} index={0} isActive={false} onClick={noop} onClose={noop} canClose workspaceId={WORKSPACE_ID} hasAgent status="Working" />}
          renderAttachment={() => null}
          extraAttachments={[AUDIO, VIDEO].map((item) => ({
            id: `app:${item.app_id}`,
            node: <WorkspaceAppAttachmentRow app={item} workspaceId={WORKSPACE_ID} isActive={activeAppId === item.app_id} insetPx={30} sortable={false} onOpen={noop} onClose={noop} />,
          }))} />
      </div>
    </div>
  </ProductProviders>;
}

export default defineSpecimen({
  id: "app-chip-inflow",
  title: "App chip · agent calling the app",
  category: "Sidebar",
  where: "src/components/Apps/WorkspaceAppAttachmentRow.tsx · src/lib/useInflowPass.ts · surfaceTether.css",
  stage: "wide",
  notes: "Each agent call into an app drops into the chip's icon and spreads into a ring (560 ms, the tether droplet's length). Calls during a pass queue one more pass. Driven through the real app-activity store; reduced motion shows nothing.",
  Component: InflowSpecimen,
  states: [
    { id: "loop", label: "Calls every 1.8 s", props: { loop: true } },
    { id: "selected", label: "App open · calls every 1.8 s", props: { loop: true, activeAppId: AUDIO.app_id } },
    { id: "manual", label: "One call · burst", props: {} },
  ],
});
