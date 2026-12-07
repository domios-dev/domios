import { Skeleton, SkeletonBlock } from "./Skeleton";
import { UI_PANEL } from "./design";
import "../MemoryPanel/memoryPanelChrome.css";
import "../MemoryPanel/dreams.css";

// Stand-ins for the big panels while their code or first data loads. Each keeps the real shell (title, toolbar,
// background) so the swap to the loaded panel moves nothing; only the placeholders turn into content.

const SHELL = "absolute inset-0 flex flex-col bg-[var(--ct-bg)] pt-[var(--ct-safe-top,0px)]";

/** Dream diary cards: a night's title, its summary lines and a meta line. */
export function DreamCardsSkeleton({ count = 3 }: { count?: number }) {
  return <Skeleton data-testid="memory-dreams-skeleton" className="grid min-w-0 gap-3">
    {Array.from({ length: count }, (_, index) => <div key={index} className="dream-card grid gap-2 p-4">
      <SkeletonBlock width={index === 0 ? "42%" : "34%"} height={14} />
      <SkeletonBlock width="92%" height={11} faint />
      <SkeletonBlock width="76%" height={11} faint />
      <SkeletonBlock width={120} height={10} faint />
    </div>)}
  </Skeleton>;
}

export function MemoryPanelSkeleton() {
  return <div className={SHELL} role="status" aria-label="Loading Memory" aria-busy="true" data-testid="memory-panel-skeleton">
    <div className="memory-panel-header">
      <h1>Memory</h1>
      <span className="memory-panel-stats"><Skeleton inline><SkeletonBlock width={168} height={12} /></Skeleton></span>
      <div className="memory-panel-tabs"><Skeleton inline><SkeletonBlock shape="tile" width={300} height={32} /></Skeleton></div>
    </div>
    <div className="relative min-h-0 flex-1">
      <div className="dreams-root"><div className="dreams-page">
        <div className="dream-row dream-title"><Skeleton inline><SkeletonBlock width={140} height={18} /></Skeleton></div>
        <DreamCardsSkeleton />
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
  return <div className={`${UI_PANEL.toolbar} ct-section-toolbar justify-start gap-3 px-4 py-0 text-[var(--ct-fg)] whitespace-nowrap`}>
    <span className="flex items-center gap-3"><strong>{title}</strong><Skeleton inline><SkeletonBlock width={128} height={11} /></Skeleton></span>
    {tabs ? <Skeleton inline className="ml-auto"><SkeletonBlock shape="tile" width={tabs} height={28} /></Skeleton> : null}
  </div>;
}

export function MeshPanelSkeleton() {
  return <div className={SHELL} role="status" aria-label="Loading Mesh" aria-busy="true" data-testid="mesh-panel-skeleton">
    <ToolbarSkeleton title="Mesh" tabs={170} />
    <div className="ct-canvas-background relative min-h-0 flex-1"><MeshCanvasSkeleton /></div>
  </div>;
}

export function NeighborsSkeleton() {
  return <div className={SHELL} role="status" aria-label="Loading Neighborhood" aria-busy="true" data-testid="neighbors-skeleton">
    <ToolbarSkeleton title="Neighborhood" />
    <div className="ct-canvas-background relative flex min-h-0 flex-1 items-center justify-center">
      <Skeleton className="relative h-64 w-64">
        <SkeletonBlock shape="circle" width={72} height={72} className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2" />
        {[[50, 6], [94, 50], [50, 94], [6, 50]].map(([x, y]) => <span key={`${x}-${y}`} className="absolute -translate-x-1/2 -translate-y-1/2"
          style={{ left: `${x}%`, top: `${y}%` }}><SkeletonBlock shape="circle" width={40} height={40} faint /></span>)}
      </Skeleton>
    </div>
  </div>;
}
