import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Activity } from "lucide-react";
import { TextPromptDialog } from "../shared/TextPromptDialog";
import { writeAsyncViewerClipboardText } from "../../lib/clipboardWrite";
import { surfaceControlStore } from "../../lib/surfaceControlStore";
import { registerTabClipboard } from "../../lib/tabClipboardRegistry";
import type { FrameDecoder } from "./frameFeed";
import { createLatestWins, type LatestWins } from "./latestWins";
import { createInputQueue } from "./inputQueue";
import { PointAndAsk } from "./PointAndAsk";
import { SnipFrame } from "./SnipOverlay";
import { StreamCanvas } from "./StreamCanvas";
import { decideKey, type PagePoint, type PageRect, type Rect, type StreamInput } from "./streamModel";
import {
  addressSubmission,
  askPopoverPosition,
  canOpenExternally,
  CHROME_ITEM,
  elementCard,
  failureNotice,
  navigationFailureNotice,
  grabSendArgs,
  needsHumanNotice,
  profileSwitchedNotice,
  resolveToolbar,
  selectChoice,
  sentNotice,
  snipCaptureArgs,
  snipContext,
  snipSendArgs,
  surfaceLabel,
  toolbarInvocation,
  validateProfileName,
  withOwner,
  type GrabSelection,
  type PopoverAnchor,
  type SnipCapture,
  type SurfaceChromeSpec,
  type SurfaceState,
  type ToolbarItemSpec,
} from "./surfaceChromeModel";
import { SurfaceFlowLine } from "./SurfaceFlowLine";
import { useSurfaceNotices } from "./useSurfaceNotices";
import { SurfacePreviewPaused } from "./SurfacePreviewPaused";
import { SURFACE_METHOD, type SurfaceStreamTransport } from "./surfaceStreamTransport";
import { SurfaceToolbar } from "./SurfaceToolbar";
import { Button } from "../shared/Button";
import { useSurfaceStream } from "./useSurfaceStream";
import { BrowserNeededCard, useBrowserInstall } from "./BrowserNeededCard";

export interface StreamSurfaceViewProps {
  visible?: boolean;
  transport: SurfaceStreamTransport;
  chrome: SurfaceChromeSpec;
  surfaceTitle: string;
  initialState: SurfaceState;
  ownerName?: string | null;
  /** Shares Take control with the sidebar tether and drives the flow line. */
  surfaceTabId?: string;
  /** The machine that owns this browser, for its install and choice routes; absent = this machine. */
  peerId?: string | null;
  decode?: FrameDecoder;
  /** Opens the page in the user's own browser; the desktop host routes it through `open_url`. */
  openExternal?(url: string): void;
  clipboard?: Pick<Clipboard, "readText" | "writeText">;
  /** Optional observer notified whenever live surface state (url, title, profile, etc.) updates. */
  onStateChange?(state: SurfaceState): void;
}

interface Picked {
  selection: GrabSelection;
  position: { left: number; top: number };
}

interface Snipped {
  capture: SnipCapture;
  rect: PageRect;
  position: { left: number; top: number };
  image: boolean;
}

function openInNewTab(url: string) {
  window.open(url, "_blank", "noopener");
}

const EDITABLE_SELECTOR = "input, textarea, select, [contenteditable='true']";

type ProfilesResult = import("../../../gen/ProfilesResult").ProfilesResult;

export function StreamSurfaceView({ visible = true, transport, chrome, surfaceTitle, initialState, ownerName, surfaceTabId, peerId, decode, openExternal = openInNewTab, clipboard, onStateChange }: StreamSurfaceViewProps) {
  const [interactive, setInteractive] = useState(false);
  useEffect(() => {
    if (!surfaceTabId) return;
    surfaceControlStore.set(surfaceTabId, interactive);
    return () => surfaceControlStore.set(surfaceTabId, false);
  }, [surfaceTabId, interactive]);
  const stream = useSurfaceStream(transport, initialState, visible, interactive, () => setInteractive(false));
  const browserGate = useBrowserInstall(stream.state.needsBrowser ?? null, peerId);
  useEffect(() => {
    if (!browserGate.needs) return;
    stream.releaseControl();
    setInteractive(false);
  }, [browserGate.needs, stream.releaseControl]);
  const { notice, setNotice } = stream;
  const state = withOwner(stream.state, ownerName);
  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  useEffect(() => {
    onStateChangeRef.current?.(state);
  }, [state]);
  const previousState = useRef(stream.state);
  useEffect(() => {
    const changed = previousState.current !== stream.state;
    previousState.current = stream.state;
    if (changed && interactive && stream.state.viewportOwner !== stream.viewer) {
      setInteractive(false);
    }
  }, [stream.state, stream.viewer, interactive, setInteractive]);
  useEffect(() => { if (!visible) setInteractive(false); }, [visible, setInteractive]);
  const [inputFailure, setInputFailure] = useState<string | null>(null);
  const wasInteractive = useRef(interactive);
  useEffect(() => {
    if (interactive && !wasInteractive.current) {
      setInputFailure(null);
    } else if (!interactive && wasInteractive.current) {
      stream.releaseControl();
    }
    wasInteractive.current = interactive;
  }, [interactive, stream.releaseControl]);
  const [takingControl, setTakingControl] = useState(false);
  const takingControlRef = useRef(false);
  const [picking, setPicking] = useState(false);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [snipping, setSnipping] = useState(false);
  const [snipped, setSnipped] = useState<Snipped | null>(null);
  const [snipFrame, setSnipFrame] = useState<Rect | null>(null);
  const snipRun = useRef(0);
  const cancelledSnipRun = useRef<number | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());
  const [sending, setSending] = useState(false);
  const [naming, setNaming] = useState<ToolbarItemSpec | null>(null);
  const [deletingProfile, setDeletingProfile] = useState(false);
  const hover = useRef<LatestWins<PagePoint> | null>(null);
  const transportRef = useRef(transport);
  const inputQueue = useRef<ReturnType<typeof createInputQueue> | null>(null);
  transportRef.current = transport;
  useEffect(() => {
    // Hover highlight is cosmetic; a failed hover must not raise a notice per mouse move.
    const queue = createLatestWins<PagePoint>((point) => transportRef.current.invoke(SURFACE_METHOD.grabHover, { ...point }).then(() => undefined));
    hover.current = queue;
    return () => {
      queue.dispose();
      hover.current = null;
    };
  }, [transportRef]);

  const label = surfaceLabel(state.owner, surfaceTitle);
  useSurfaceNotices(notice, needsHumanNotice(state), surfaceTabId ?? label);
  const items = resolveToolbar(chrome, { interactive, picking, snipping: snipping || snipped !== null || snipFrame !== null, state, busy });
  const control = items.find(item => item.id === CHROME_ITEM.takeControl);
  const watching = Boolean(chrome.takeControl && !interactive);
  const otherViewer = state.viewportOwner && state.viewportOwner !== stream.viewer
    ? state.viewportOwner.split(" · ")[0] : null;
  const report = (action: string, error: unknown) => setNotice({ text: failureNotice(action, error), tone: "error" });

  const takeControl = () => {
    if (takingControlRef.current) return;
    takingControlRef.current = true;
    setTakingControl(true);
    void stream.takeControl().then((acquired) => {
      if (acquired) setInteractive(true);
    }).catch((error: unknown) => report("Take control", error)).finally(() => {
      takingControlRef.current = false;
      setTakingControl(false);
    });
  };

  // Bind each queue to its original target, including its final pointer release.
  const invokeInput = stream.invokeInput;
  useEffect(() => {
    const queue = createInputQueue(
      (input) => invokeInput(input),
      (error, input) => {
        if (!stream.isCurrentInput(input)) return;
        const text = failureNotice("Browser input", error);
        setInputFailure(text);
        setInteractive(false);
        setNotice({ text, tone: "error" });
      },
    );
    inputQueue.current = queue;
    return () => { queue.dispose(); inputQueue.current = null; };
  }, [invokeInput, setNotice, setInteractive, stream.isCurrentInput]);

  const markBusy = (id: string, on: boolean) => setBusy((current) => {
    const next = new Set(current);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  });

  const runBusy = async <T,>(id: string, method: string, args: Record<string, unknown>): Promise<T> => {
    markBusy(id, true);
    try {
      return await transport.invoke<T>(method, args);
    } finally {
      markBusy(id, false);
    }
  };

  const declared = (id: string) => chrome.toolbar.find((item) => item.id === id);

  const runDeclared = <T,>(spec: ToolbarItemSpec, value?: string): Promise<T | undefined> => {
    const { method, args } = toolbarInvocation(spec, value);
    const operation = method === "nav"
      ? stream.invokeInput(stream.prepareInput({ kind: "text", text: "" }), method, args) as Promise<T>
      : runBusy<T>(spec.id, method, args);
    return operation.catch((error: unknown) => {
      if (method === "nav") {
        const text = navigationFailureNotice(typeof args.target === "string" ? args.target : undefined, error);
        if (text) setNotice({ text, tone: "error" });
      } else {
        report(spec.label, error);
      }
      return undefined;
    });
  };

  const invokeDeclared = (id: string, value?: string) => {
    const spec = declared(id);
    if (spec) void runDeclared(spec, value);
  };

  const applySelection = (spec: ToolbarItemSpec, value: string) => {
    if (spec.source !== "profiles") {
      void runDeclared(spec, value);
      return;
    }
    void runDeclared<ProfilesResult>(spec, value).then((result) => {
      if (result) setNotice({ text: profileSwitchedNotice(result.current) });
    });
  };

  const onSelect = (id: string, value: string) => {
    const spec = declared(id);
    if (!spec) return;
    const choice = selectChoice(spec, value);
    if (choice.kind === "new-profile") setNaming(spec);
    else if (choice.kind === "delete-profile") setDeletingProfile(true);
    else applySelection(spec, choice.value);
  };

  const cancelPick = () => {
    setPicking(false);
    setPicked(null);
    transport.invoke(SURFACE_METHOD.grabCancel).catch((error: unknown) => report("Pick", error));
  };

  const cancelSnip = () => {
    if (cancelledSnipRun.current === snipRun.current || (!snipping && !snipped && !snipFrame)) return;
    setSnipping(false);
    setSnipFrame(null);
    snipRun.current += 1;
    cancelledSnipRun.current = snipRun.current;
    if (!snipped) return;
    setSnipped(null);
    // The core evicts stale captures anyway, so a failed discard is not worth a notice.
    transport.invoke(SURFACE_METHOD.snipCancel, { id: snipped.capture.id }).catch(() => undefined);
  };

  const onToggle = (id: string) => {
    if (id === CHROME_ITEM.pick) {
      if (picking) cancelPick();
      else {
        cancelSnip();
        setPicking(true);
      }
    } else if (id === CHROME_ITEM.snip) {
      if (snipping || snipped || snipFrame) cancelSnip();
      else {
        if (picking) cancelPick();
        cancelledSnipRun.current = null;
        setSnipping(true);
      }
    } else if (id === CHROME_ITEM.takeControl) {
      setInteractive((value) => !value);
    }
  };

  const onButton = (id: string) => {
    if (id !== CHROME_ITEM.openExternal) invokeDeclared(id);
    else if (state.url && canOpenExternally(state.url)) openExternal(state.url);
  };

  const onSnip = (rect: PageRect, anchor: PopoverAnchor, frame: Rect) => {
    setSnipping(false);
    setSnipFrame(frame);
    const run = ++snipRun.current;
    runBusy<SnipCapture>(CHROME_ITEM.snip, SURFACE_METHOD.snipCapture, snipCaptureArgs(rect))
      .then((capture) => {
        if (run === snipRun.current) setSnipped({ capture, rect, position: askPopoverPosition(anchor), image: true });
        else transport.invoke(SURFACE_METHOD.snipCancel, { id: capture.id }).catch(() => undefined);
      })
      .catch((error: unknown) => {
        if (run === snipRun.current) setSnipFrame(null);
        report("Snip", error);
      });
  };

  const onSendSnip = (comment: string) => {
    if (!snipped) return;
    setSending(true);
    transport.invoke(SURFACE_METHOD.snipSend, snipSendArgs(snipped.capture, comment, snipped.image))
      .then(() => setNotice({ text: sentNotice(state.owner) }))
      .catch((error: unknown) => report("Send", error))
      .finally(() => {
        setSending(false);
        setSnipped(null);
        setSnipFrame(null);
      });
  };

  const onPick = (point: PagePoint, anchor: PopoverAnchor) => {
    transport.invoke<GrabSelection>(SURFACE_METHOD.grabSelect, { ...point })
      .then((selection) => setPicked({ selection, position: askPopoverPosition(anchor) }))
      .catch((error: unknown) => report("Pick", error));
  };

  const onSend = (comment: string) => {
    if (!picked) return;
    setSending(true);
    transport.invoke(SURFACE_METHOD.grabSend, grabSendArgs(picked.selection, comment))
      .then(() => setNotice({ text: sentNotice(state.owner) }))
      .catch((error: unknown) => report("Send", error))
      .finally(() => {
        setSending(false);
        cancelPick();
      });
  };

  const onInput = (input: StreamInput) => {
    if (stream.unavailable || takingControlRef.current) return;
    if (!interactive && input.kind === "pointer" && input.phase !== "down") return;
    setInputFailure(null);
    if (!interactive) setInteractive(true);
    inputQueue.current?.push(stream.prepareInput(input));
  };

  const copySelection = () => {
    void writeAsyncViewerClipboardText(async () => {
      await inputQueue.current?.flush();
      const result = await transport.invoke<{ text: string }>("selection.copy");
      return result.text;
    }, { clipboard }).catch((error: unknown) => report("Copy", error));
  };

  const pasteText = () => {
    const source = clipboard ?? navigator.clipboard;
    if (!source) { report("Paste", new Error("Clipboard is unavailable")); return; }
    void source.readText().then((text) => {
      if (text.length > 1_048_576) throw new Error("Clipboard text exceeds the browser's 1 MiB character limit");
      if (text) onInput({ kind: "text", text });
    }).catch((error: unknown) => report("Paste", error));
  };

  const clipboardActions = useRef({ copy: copySelection, paste: pasteText });
  clipboardActions.current = { copy: copySelection, paste: pasteText };
  useEffect(() => {
    if (!surfaceTabId || !visible || !interactive || !chrome.clipboard) return;
    return registerTabClipboard(surfaceTabId, {
      copy: () => clipboardActions.current.copy(),
      paste: () => clipboardActions.current.paste(),
    });
  }, [surfaceTabId, visible, interactive, chrome.clipboard]);

  const onRootKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    const target = event.target as Element;
    const origin = target.closest?.(EDITABLE_SELECTOR) ? "editable" : "surface";
    const decision = decideKey(event.nativeEvent, { interactive, picking, origin });
    if (decision.action === "exit-interaction") {
      event.preventDefault();
      setInteractive(false);
    } else if (decision.action === "cancel-pick") {
      event.preventDefault();
      cancelPick();
    } else if (decision.action === "copy" && chrome.clipboard) {
      event.preventDefault();
      copySelection();
    } else if (decision.action === "paste" && chrome.clipboard) {
      event.preventDefault();
      pasteText();
    }
  };

  return (
    <section className="ct-surface" aria-label={label} data-testid="stream-surface" onKeyDown={onRootKeyDown}>
      <SurfaceToolbar
        label={label}
        items={items.filter(item => item !== control)}
        visible={visible}
        onButton={onButton}
        onToggle={onToggle}
        onSubmit={(id, raw) => {
          const value = addressSubmission(raw);
          if (value) invokeDeclared(id, value);
        }}
        onSelect={onSelect}
      />
      {!watching && otherViewer && <p role="status">{otherViewer} has control</p>}
      {surfaceTabId && <SurfaceFlowLine surfaceTabId={surfaceTabId} />}
      {(stream.unavailable || inputFailure) && (
        <p role="alert">{stream.unavailable?.text ?? `${inputFailure}. Interact again to retry; the failed action will not be replayed.`}</p>
      )}
      {browserGate.view && browserGate.needs ? (
        <div className="ct-surface-runtime-gate" data-testid="browser-runtime-gate">
          <BrowserNeededCard needs={browserGate.needs} view={browserGate.view} onInstall={browserGate.install}
            onRecheck={browserGate.recheck} onUseAutomatic={browserGate.useAutomatic} onCancel={browserGate.cancel} />
        </div>
      ) : <div className="ct-surface-page" data-watching={watching || undefined}>
        <div className="ct-surface-page__preview">
        <StreamCanvas
        visible={visible}
        label={label}
        pageTitle={state.title}
        interactive={interactive && !stream.unavailable}
        picking={picking}
        snipping={snipping}
        frames={stream.frames}
        subscribeCursor={stream.subscribeCursor}
        decode={decode}
        onViewport={stream.onViewport}
        onHidden={() => { stream.onHidden(); setInteractive(false); }}
        onInput={onInput}
        onCopy={chrome.clipboard ? copySelection : undefined}
        onPaste={chrome.clipboard ? pasteText : undefined}
        onPick={onPick}
        onHover={(point) => { if (!picked) hover.current?.push(point); }}
        onBlocked={() => {
          const failure = stream.unavailable ?? (inputFailure ? { text: inputFailure } : null);
          if (failure) setNotice(failure);
        }}
        onExitInteraction={() => setInteractive(false)}
        onCancelPick={cancelPick}
        onSnip={onSnip}
        onCancelSnip={cancelSnip}
        onError={(error) => report("Frame", error)}
      >
        {control && !stream.unavailable && <Button type="button" size="compact" variant="outline"
          className="ct-surface-control-badge" aria-label={control.label} title={control.label} onClick={() => onToggle(control.id)}>
          <span>In control</span><span className="text-[var(--ct-accent)]">Give back</span>
        </Button>}
        {snipFrame && <SnipFrame frame={snipFrame} />}
        {stream.paused && <SurfacePreviewPaused notice={stream.paused} />}
        {picked && (
          <PointAndAsk
            owner={state.owner}
            subject={{ kind: "element", card: elementCard(picked.selection) }}
            position={picked.position}
            sending={sending}
            onSend={onSend}
            onCancel={cancelPick}
            onError={(message) => report("Voice note", new Error(message))}
          />
        )}
        {snipped && (
          <PointAndAsk
            owner={state.owner}
            subject={{
              kind: "area",
              context: snipContext(snipped.rect, state),
              image: snipped.image ? { thumbnail: snipped.capture.thumbnail } : null,
              onRemoveImage: () => setSnipped((current) => (current ? { ...current, image: false } : current)),
            }}
            position={snipped.position}
            sending={sending}
            onSend={onSendSnip}
            onCancel={cancelSnip}
            onError={(message) => report("Voice note", new Error(message))}
          />
        )}
        </StreamCanvas>
        </div>
        {watching && <div className="ct-surface-watch">
          <div className="ct-surface-watch__bar">
            <button type="button" className="ct-surface-watch__hint" onClick={takeControl}
              disabled={Boolean(stream.unavailable) || takingControl} aria-busy={takingControl}>
              Tap to take control
            </button>
          </div>
          <section className="ct-surface-watch__activity" aria-label="Recent browser activity">
            <header>
              <Activity size={13} aria-hidden="true" /> Activity
              <span className="ct-surface-watch__owner" role={otherViewer ? "status" : undefined}>
                {otherViewer ? `${otherViewer} has control` : `Controlled by ${state.actor || state.owner || "the agent"}`}
              </span>
            </header>
            {stream.recentActivity.length > 0 ? <ol aria-label="Recent browser activity">
              {stream.recentActivity.map(({ actor, text }, index) => <li key={index} title={`${actor}: ${text}`}>
                {actor && <span>{actor} · </span>}{text}
              </li>)}
            </ol> : <p className="ct-surface-watch__empty">Waiting for agent activity</p>}
          </section>
        </div>}
      </div>}
      {naming && (
        <TextPromptDialog
          title="New profile"
          label="Profile name"
          description="A named profile keeps logins and cookies across restarts."
          confirmLabel="Create"
          validate={validateProfileName}
          onCancel={() => setNaming(null)}
          onSubmit={(name) => {
            setNaming(null);
            const spec = naming;
            void runBusy("profile", "profiles.create", { name }).then(() => {
              applySelection(spec, name);
            }).catch((error: unknown) => report("Create profile", error));
          }}
        />
      )}
      {deletingProfile && (
        <TextPromptDialog
          title="Delete profile"
          label="Profile name"
          description={`Delete saved logins and cookies permanently. Available profiles: ${(state.profiles ?? []).join(", ")}. Switch away from the profile and close other browsers using it first.`}
          confirmLabel="Delete"
          validate={(name) => !(state.profiles ?? []).includes(name) ? "Choose an existing profile name" : name === state.profile ? "Switch to another profile before deleting this one" : null}
          onCancel={() => setDeletingProfile(false)}
          onSubmit={(name) => {
            setDeletingProfile(false);
            void runBusy("profile", "profiles.delete", { name }).then(() => {
              setNotice({ text: `Deleted profile ${name}` });
            }).catch((error: unknown) => report("Delete profile", error));
          }}
        />
      )}
    </section>
  );
}
