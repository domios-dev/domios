import type { StreamViewport } from "./streamModel";
import type { SurfaceState } from "./surfaceChromeModel";
import type { StreamFrame, StreamHandlers, SurfaceNotice, SurfaceStreamTransport } from "./surfaceStreamTransport";

export interface FakeCall {
  method: string;
  args: Record<string, unknown>;
}

type Responder = (args: Record<string, unknown>) => unknown;

export interface FakeStreamTransport {
  transport: SurfaceStreamTransport;
  connections: StreamViewport[];
  interactiveConnections: boolean[];
  calls: FakeCall[];
  disconnects(): number;
  connected(): boolean;
  viewer(): string | undefined;
  callsTo(method: string): FakeCall[];
  clearCalls(): void;
  respond(method: string, responder: Responder): void;
  emitOpen(): void;
  emitClosed(): void;
  emitFrame(frame: StreamFrame): void;
  emitState(state: SurfaceState): void;
  emitNotice(notice: SurfaceNotice): void;
}

export function createFakeStreamTransport(): FakeStreamTransport {
  const connections: StreamViewport[] = [];
  const interactiveConnections: boolean[] = [];
  const calls: FakeCall[] = [];
  const responders = new Map<string, Responder>();
  let handlers: StreamHandlers | null = null;
  let disconnects = 0;
  let viewer: string | undefined;

  const live = (): StreamHandlers => {
    if (!handlers) throw new Error("fake transport is not connected");
    return handlers;
  };

  const transport: SurfaceStreamTransport = {
    connect(params, next, identity, _viewerTarget, interactive) {
      viewer = identity;
      connections.push(params);
      interactiveConnections.push(Boolean(interactive));
      handlers = next;
      return () => {
        if (handlers === next) handlers = null;
        disconnects += 1;
      };
    },
    async invoke<T>(method: string, args: Record<string, unknown> = {}) {
      calls.push({ method, args });
      const responder = responders.get(method);
      return (responder ? await responder(args) : method === "viewer.info" ? { generation: 1 } : undefined) as T;
    },
  };

  return {
    transport,
    connections,
    interactiveConnections,
    viewer: () => viewer,
    calls,
    disconnects: () => disconnects,
    connected: () => handlers !== null,
    callsTo: (method) => calls.filter((call) => call.method === method),
    clearCalls: () => { calls.length = 0; },
    respond: (method, responder) => { responders.set(method, responder); },
    emitOpen: () => live().open(),
    emitClosed: () => live().closed?.(),
    emitFrame: (frame) => live().frame(frame),
    emitState: (state) => live().state(state),
    emitNotice: (notice) => live().notice(notice),
  };
}
