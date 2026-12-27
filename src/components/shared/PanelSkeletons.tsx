import type { CSSProperties } from "react";
import { Skeleton, SkeletonBlock } from "./Skeleton";
import { UI_PANEL } from "./design";
import "../MemoryPanel/memoryPanelChrome.css";
import "../MemoryPanel/dreams.css";
import { t } from "../../i18n";

// Stand-ins for the big panels while their code or first data loads. Each keeps the real shell (title, toolbar,
// background) so the swap to the loaded panel moves nothing; only the placeholders turn into content.

const SHELL = "absolute inset-0 flex flex-col bg-[var(--ct-bg)] pt-[var(--ct-safe-top,0px)]";

/** Placeholders stay invisible for the first 300ms: a panel that loads faster never flashes a skeleton. The shell's
 *  background shows at once, so the swap still moves nothing. */
const LATE: CSSProperties = { animation: "ct-deferred-loader-reveal var(--ct-duration-fast) var(--ct-ease-liquid-settle) 300ms both" };

/** Dream diary cards: a night's date, two lines of what it learned and its chips. */
export function DreamCardsSkeleton({ count = 3 }: { count?: number }) {
  return <Skeleton data-testid="memory-dreams-skeleton" className="grid min-w-0 gap-3">
    {Array.from({ length: count }, (_, index) => <div key={index} className="dream-card grid gap-2.5 px-4 py-3.5">
      <SkeletonBlock width={index % 3 === 1 ? 120 : 148} height={11} faint />
      <SkeletonBlock width={index % 2 ? "88%" : "96%"} height={13} />
      <SkeletonBlock width={index % 2 ? "62%" : "71%"} height={13} />
      {index % 3 !== 2 && <SkeletonBlock shape="tile" width={index % 2 ? 190 : 112} height={22} faint />}
    </div>)}
  </Skeleton>;
}

/** The whole Dreams tab body: the 18-week overview, the nights and the selected night beside them. */
export function DreamDiarySkeleton() {
  return <div className="dream-columns" role="status" aria-label="Loading dream diary" aria-busy="true" style={LATE}>
    <div className="dream-nights grid min-w-0 gap-3">
      <Skeleton className="dream-card dream-overview">
        <div className="grid gap-2.5">
          <SkeletonBlock width={220} height={11} faint />
          <div className="dream-heat">{Array.from({ length: 126 }, (_, index) => <SkeletonBlock key={index} width={12} height={12} faint={index % 5 !== 0} />)}</div>
        </div>
        <div className="dream-totals">{Array.from({ length: 4 }, (_, index) => <div key={index} className="grid gap-1.5">
          <SkeletonBlock width={40} height={22} /><SkeletonBlock width={88} height={10} faint />
        </div>)}</div>
      </Skeleton>
      <DreamCardsSkeleton count={6} />
    </div>
    <aside><Skeleton className="dream-card grid gap-3 p-4">
      <SkeletonBlock width={128} height={11} faint />
      <SkeletonBlock width={136} height={10} faint />
      <SkeletonBlock width="94%" height={15} /><SkeletonBlock width="80%" height={15} /><SkeletonBlock width="58%" height={15} />
      <SkeletonBlock width="96%" height={11} faint /><SkeletonBlock width="88%" height={11} faint /><SkeletonBlock width="70%" height={11} faint />
    </Skeleton></aside>
  </div>;
}

export function MemoryPanelSkeleton() {
  return <div className={SHELL} role="status" aria-label="Loading Memory" aria-busy="true" data-testid="memory-panel-skeleton">
    <div className="memory-panel-header" style={LATE}>
      <h1>Memory</h1>
      <span className="memory-panel-stats"><Skeleton inline><SkeletonBlock width={300} height={12} /></Skeleton></span>
      <div className="memory-panel-tabs"><Skeleton inline><SkeletonBlock shape="tile" width={252} height={32} /></Skeleton></div>
    </div>
    <div className="relative min-h-0 flex-1">
      <div className="dreams-root"><div className="dreams-page">
        <div className="dream-row dream-title" style={LATE}>
          <Skeleton inline><SkeletonBlock width={168} height={18} /></Skeleton>
          <span className="dream-spacer" />
          <Skeleton inline><SkeletonBlock shape="tile" width={108} height={30} /></Skeleton>
        </div>
        <DreamDiarySkeleton />
      </div></div>
    </div>
  </div>;
}

/** Machine tiles on the mesh canvas. */
export function MeshCanvasSkeleton() {
  return <Skeleton data-testid="mesh-canvas-skeleton" className="flex h-full w-full flex-wrap content-center items-center justify-center gap-6 p-8">
    {Array.from({ length: 4 }, (_, index) => <div key={index} className="grid justify-items-center gap-2">
      <SkeletonBlock shape="tile" width={92} height={72} faint={index > 1} />
      <SkeletonBlock width={index % 2 ? 64 : 80} height={11} faint />
    </div>)}
  </Skeleton>;
}

function ToolbarSkeleton({ title, tabs }: { title: string; tabs?: number }) {
  return <div className={`${UI_PANEL.toolbar} ct-section-toolbar justify-start gap-3 px-4 py-0 text-[var(--ct-fg)] whitespace-nowrap`} style={LATE}>
    <span className="flex items-center gap-3"><strong>{title}</strong><Skeleton inline><SkeletonBlock width={128} height={11} /></Skeleton></span>
    {tabs ? <Skeleton inline className="ml-auto"><SkeletonBlock shape="tile" width={tabs} height={28} /></Skeleton> : null}
  </div>;
}

export function MeshPanelSkeleton() {
  return <div className={SHELL} role="status" aria-label="Loading Mesh" aria-busy="true" data-testid="mesh-panel-skeleton">
    <ToolbarSkeleton title={t("Mesh")} tabs={170} />
    <div className="ct-canvas-background relative min-h-0 flex-1"><div className="h-full" style={LATE}><MeshCanvasSkeleton /></div></div>
  </div>;
}

export function NeighborsSkeleton() {
  return <div className={SHELL} role="status" aria-label="Loading Neighborhood" aria-busy="true" data-testid="neighbors-skeleton">
    <ToolbarSkeleton title={t("Neighborhood")} />
    <div className="ct-canvas-background relative flex min-h-0 flex-1 items-center justify-center">
      <div style={LATE}><Skeleton className="relative h-64 w-64">
        <SkeletonBlock shape="circle" width={72} height={72} className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2" />
        {[[50, 6], [94, 50], [50, 94], [6, 50]].map(([x, y]) => <span key={`${x}-${y}`} className="absolute -translate-x-1/2 -translate-y-1/2"
          style={{ left: `${x}%`, top: `${y}%` }}><SkeletonBlock shape="circle" width={40} height={40} faint /></span>)}
      </Skeleton></div>
    </div>
  </div>;
}
