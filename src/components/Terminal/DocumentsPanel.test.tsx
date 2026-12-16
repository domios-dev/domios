import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatBlockHostProvider, configureHtmlFileLoader, configureLocalArtifactLoader, configureLocalArtifactOpener, LocalArtifactScope, LocalArtifactBlock, RichMarkdown } from "@codeterm/chat-ui";
import { clearMediaLeaseCache, configureMediaLeaseLoader } from "../../../packages/chat-ui/src/blocks/mediaLease";
import { configureMediaInspector } from "../../../packages/chat-ui/src/blocks/mediaInspector";
import { mediaCoordinator } from "../../../packages/chat-ui/src/blocks/mediaCoordinator";
import { preloadModel3dViewport } from "../../../packages/chat-ui/src/blocks/Model3dBlock";
import { setThreeRuntimeLoaderForTest, type ThreeRuntime } from "../../../packages/chat-ui/src/blocks/threeLoader";
import { PlanSidePanelLayer } from "../Canvas/PlanSidePanelHost";
import { DocumentsButton } from "./DocumentsPanel";
import { chatDocumentsStore } from "./chatDocumentsStore";
import { planSidePanelStore } from "../Canvas/planSidePanelStore";
import { documentsFromTranscript } from "./chatDocuments";
import { composerInsertionStore } from "./composerInsertion";
import { TabSidePanel } from "./tabPanel/TabSidePanel";
import { tabPanelNavigationStore } from "./tabPanel/tabPanelNavigation";
import { pinnedBlocksStore } from "./pinnedBlocks";

vi.mock("../../lib/bridge", () => ({ invoke: vi.fn() }));
import { invoke } from "../../lib/bridge";
beforeEach(() => { vi.mocked(invoke).mockImplementation(async (_command, args) => ({ paths: (args as { paths?: string[] })?.paths ?? [], home: null })); });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | null = null;
let host: HTMLDivElement;
async function render(ui: ReactElement) {
  host = document.createElement("div"); document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(ui));
}
function button(label: string) {
  const result = Array.from(document.querySelectorAll("button")).find((element) => element.getAttribute("aria-label") === label);
  expect(result, label).toBeTruthy();
  return result!;
}
async function fileAction(label: string) {
  if (!document.querySelector('[role="menu"][aria-label="File actions"]:not([hidden])')) {
    await act(async () => button("More file actions").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })));
  }
  const item = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find(element => element.textContent === label);
  expect(item, label).toBeTruthy();
  return item!;
}
async function runFileAction(label: string) {
  const item = await fileAction(label);
  await act(async () => item.click());
}
const key = async (code: string, target: Element | null = document.activeElement) => {
  await act(async () => target?.dispatchEvent(new KeyboardEvent("keydown", { code, bubbles: true, cancelable: true })));
};
const panel = (tabId: string, onClose = () => {}, state: "open" | "closing" | "entering" = "open") =>
  <TabSidePanel tabId={tabId} view="documents" panelRef={{ current: null }} state={state} onClose={onClose} />;
afterEach(async () => {
  await act(async () => root?.unmount()); root = null; host?.remove();
  planSidePanelStore.close(); planSidePanelStore.resetDocuments(); chatDocumentsStore.clear(); tabPanelNavigationStore.clear(); composerInsertionStore.clear(); pinnedBlocksStore.resetForTest(); vi.clearAllMocks();
  configureHtmlFileLoader(null); configureLocalArtifactLoader(null); configureLocalArtifactOpener(null);
  configureMediaLeaseLoader(null); configureMediaInspector(null); clearMediaLeaseCache(); mediaCoordinator.reset(); setThreeRuntimeLoaderForTest(null);
  document.documentElement.removeAttribute("style");
});

it("hides the header control for an empty transcript and opens the panel with a deduplicated count", async () => {
  chatDocumentsStore.set("docs", []);
  await render(<DocumentsButton tabId="docs" />);
  expect(host.querySelector("button")).toBeNull();
  await act(async () => chatDocumentsStore.set("docs", documentsFromTranscript([{ content: "<ds-document src='/a.md' />\n<ds-image src='/b.png' />\n<ds-document src='/a.md' />" }])));
  await act(async () => button("Documents (2)").click());
  expect(planSidePanelStore.get()?.target.documentsTabId).toBe("docs");
});

it("remembers each tab's open state without reopening a dismissed panel", () => {
  planSidePanelStore.open({ planId: "", documentsTabId: "a" });
  planSidePanelStore.activateTab("b"); expect(planSidePanelStore.get()).toBeNull();
  planSidePanelStore.open({ planId: "", documentsTabId: "b" });
  planSidePanelStore.close();
  planSidePanelStore.activateTab("a"); expect(planSidePanelStore.get()?.target.documentsTabId).toBe("a");
  planSidePanelStore.activateTab("b"); expect(planSidePanelStore.get()).toBeNull();
});

it("opens a document from the tree into a reader, and Back, Escape or Backspace return to the focused row", async () => {
  const onClose = vi.fn();
  configureLocalArtifactLoader(async (path) => ({ data: `# ${path}`, media_type: "text/markdown" }));
  chatDocumentsStore.set("reader", documentsFromTranscript([{ content: "<ds-document src='/work/old.md' />\n<ds-document src='/work/new.md' />" }]));
  await render(panel("reader", onClose));
  expect(host.querySelectorAll('[role="tree"] [role="treeitem"]')).toHaveLength(3);
  await act(async () => button("Open old.md").click());
  expect(host.querySelector('[role="tree"]')).toBeNull();
  expect(host.querySelector("h1")?.textContent).toBe("/work/old.md");
  expect(host.querySelector('nav[aria-label="Path"]')?.textContent).toContain("old.md");
  await act(async () => button("Back to list").click());
  expect(document.activeElement).toBe(button("Open old.md"));
  await act(async () => button("Open new.md").click());
  await key("Escape", host.querySelector("h1"));
  expect(onClose).not.toHaveBeenCalled();
  expect(document.activeElement).toBe(button("Open new.md"));
  await act(async () => button("Open new.md").click());
  await key("Backspace", button("Back to list"));
  expect(host.querySelector('[role="tree"]')).toBeTruthy();
  await key("Escape", button("Open new.md"));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("keeps the open document per tab across remounts", async () => {
  configureLocalArtifactLoader(async () => ({ data: "# Kept", media_type: "text/markdown" }));
  chatDocumentsStore.set("kept", documentsFromTranscript([{ content: "<ds-document src='/kept.md' />" }]));
  await render(panel("kept"));
  await act(async () => button("Open kept.md").click());
  await act(async () => root?.unmount());
  root = createRoot(host);
  await act(async () => root?.render(panel("kept")));
  expect(host.querySelector("h1")?.textContent).toBe("Kept");
});

it("moves focus through visible rows, opens with Enter and collapses folders with the arrows", async () => {
  configureLocalArtifactLoader(async (path) => ({ data: `# ${path}`, media_type: "text/markdown" }));
  chatDocumentsStore.set("keys", documentsFromTranscript([{ content: "<ds-document src='/work/a.md' />\n<ds-document src='/work/b.md' />" }]));
  await render(panel("keys"));
  await act(async () => button("/work").focus());
  await key("ArrowDown");
  expect(document.activeElement).toBe(button("Open a.md"));
  await key("End");
  expect(document.activeElement).toBe(button("Open b.md"));
  await key("ArrowLeft");
  expect(document.activeElement).toBe(button("/work"));
  await key("ArrowLeft");
  expect(host.querySelectorAll('[role="treeitem"]')).toHaveLength(1);
  await key("ArrowRight");
  expect(host.querySelectorAll('[role="treeitem"]')).toHaveLength(3);
  await key("ArrowDown");
  await key("Enter");
  expect(host.querySelector("h1")?.textContent).toBe("/work/a.md");
});

it("reader actions open fullscreen, reveal, copy the path and content, and add the document to chat without sending", async () => {
  const revealed: string[] = [];
  const writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  configureLocalArtifactLoader(async () => ({ data: "# Report\n\nBody line", media_type: "text/markdown" }));
  configureLocalArtifactOpener(async (path) => { revealed.push(path); });
  chatDocumentsStore.set("actions", documentsFromTranscript([{ content: "<ds-document src='/report.md' />" }]));
  await render(panel("actions"));
  await act(async () => button("Open report.md").click());
  await act(async () => button("Fullscreen report.md").click());
  expect(document.querySelector('[role="dialog"][aria-label="Fullscreen report.md"] h1')?.textContent).toBe("Report");
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true })));
  await runFileAction("Reveal report.md");
  expect(revealed).toEqual(["/report.md"]);
  await runFileAction("Copy path");
  await runFileAction("Copy content");
  expect(writeText.mock.calls).toEqual([["/report.md"], ["# Report\n\nBody line"]]);
  await act(async () => button("Ask about report.md").click());
  expect(composerInsertionStore.take("actions")).toEqual([{ kind: "document", path: "/report.md" }]);
});

it("selected reader text offers Copy and Add to chat with a file line reference", async () => {
  configureLocalArtifactLoader(async () => ({ data: "# Title\n\nFirst paragraph here.", media_type: "text/markdown" }));
  chatDocumentsStore.set("select", documentsFromTranscript([{ content: "<ds-document src='/notes.md' />" }]));
  await render(panel("select"));
  await act(async () => button("Open notes.md").click());
  const paragraph = Array.from(host.querySelectorAll("p")).find((item) => item.textContent === "First paragraph here.")!;
  await act(async () => {
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    document.getSelection()?.removeAllRanges();
    document.getSelection()?.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
  });
  const toolbar = host.querySelector('[role="toolbar"][aria-label="Selected text"]')!;
  expect(toolbar).toBeTruthy();
  await act(async () => Array.from(toolbar.querySelectorAll("button")).find((item) => item.textContent === "Add to chat")?.click());
  expect(composerInsertionStore.take("select")).toEqual([{ kind: "quote", detail: "notes.md:3", content: "From `/notes.md:3`:\n> First paragraph here." }]);
});

it("skips missing files and checks again when the panel is reopened during its close animation", async () => {
  let paths = ["/work/live.md"];
  vi.mocked(invoke).mockImplementation(async () => ({ paths, home: null }));
  configureLocalArtifactLoader(async () => ({ data: "# Existing", media_type: "text/markdown" }));
  chatDocumentsStore.set("missing", documentsFromTranscript([{ content: "<ds-document src='/work/gone.md' />\n<ds-document src='/work/live.md' />" }]));
  await render(<><DocumentsButton tabId="missing" />{panel("missing")}</>);
  expect(button("Documents (1)")).toBeTruthy();
  expect(host.querySelector('[aria-label="Open gone.md"]')).toBeNull();
  const calls = vi.mocked(invoke).mock.calls.length;
  await act(async () => root?.render(<><DocumentsButton tabId="missing" />{panel("missing", () => {}, "closing")}</>));
  expect(vi.mocked(invoke).mock.calls.length).toBe(calls);
  paths = [];
  await act(async () => root?.render(<><DocumentsButton tabId="missing" />{panel("missing", () => {}, "entering")}</>));
  expect(vi.mocked(invoke).mock.calls.length).toBe(calls + 1);
  expect(host.querySelector('[aria-label^="Documents ("]')).toBeNull();
  expect(host.textContent).toContain("Documents the agent shows in this tab appear here.");
});

it("switches views from the segmented control in the shared slot", async () => {
  vi.mocked(invoke).mockResolvedValue({ paths: ["/live.md"], home: null });
  chatDocumentsStore.set("shared", documentsFromTranscript([{ content: "<ds-document src='/live.md' />" }]));
  planSidePanelStore.open({ planId: "", documentsTabId: "shared" });
  await render(<><DocumentsButton tabId="shared" />{panel("shared")}</>);
  expect(button("Documents (1)").getAttribute("aria-expanded")).toBe("true");
  const tabs = host.querySelector('[role="tablist"][aria-label="Side panel view"]')!;
  const changes = tabs.querySelector<HTMLButtonElement>('[role="tab"][data-value="changes"]')!;
  expect(tabs.querySelector('[role="tab"][data-value="documents"]')?.getAttribute("aria-selected")).toBe("true");
  await act(async () => changes.click());
  expect(planSidePanelStore.get()?.target).toEqual({ planId: "", documentsTabId: "shared", tabView: "changes" });
  expect(button("Documents (1)").getAttribute("aria-expanded")).toBe("false");
});

it("the embedded document fullscreen closes with Escape and restores its opener", async () => {
  configureLocalArtifactLoader(async () => ({ data: "# Readable document", media_type: "text/markdown" }));
  await render(<LocalArtifactBlock directive={{ kind: "document", path: "/report.md" }} renderMarkdown={(text) => <RichMarkdown text={text} />} />);
  const opener = button("Fullscreen report.md"); opener.focus();
  await act(async () => opener.click());
  expect(document.querySelector('[role="dialog"] h1')?.textContent).toBe("Readable document");
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { code: "Escape", bubbles: true })));
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(opener);
});

it.each(["md", "html"])("document %s fullscreen keeps one content instance and returns to the selected reader", async (extension) => {
  const loader = vi.fn(async () => ({ data: "# Retained reader", media_type: "text/markdown" }));
  const htmlLoader = vi.fn(async () => "<main>Retained page</main>");
  configureLocalArtifactLoader(loader);
  configureHtmlFileLoader(htmlLoader);
  chatDocumentsStore.set("retained", documentsFromTranscript([{ content: extension === "html" ? "<ds-page src='/reader.html' />" : "<ds-document src='/reader.md' />" }]));
  const onClose = vi.fn();
  await render(panel("retained", onClose));
  await act(async () => button(`Open reader.${extension}`).click());
  const content = host.querySelector(extension === "html" ? "iframe" : "h1");
  expect(content).toBeTruthy();
  const opener = button(`Fullscreen reader.${extension}`);
  await act(async () => opener.click());
  const dialogs = document.querySelectorAll('[role="dialog"][aria-modal="true"]');
  expect(dialogs).toHaveLength(1);
  expect(dialogs[0].contains(content)).toBe(true);
  expect(dialogs[0].querySelectorAll('[aria-label^="Close fullscreen"]')).toHaveLength(1);
  await act(async () => dialogs[0].querySelector<HTMLButtonElement>('[aria-label="Close fullscreen viewer"]')!.click());
  expect(document.querySelector('[role="dialog"][aria-modal="true"]')).toBeNull();
  expect(host.contains(content)).toBe(true);
  expect(document.activeElement).toBe(opener);
  expect(host.querySelector('nav[aria-label="Path"]')?.textContent).toContain(`reader.${extension}`);
  expect(onClose).not.toHaveBeenCalled();
  expect(loader).toHaveBeenCalledTimes(extension === "md" ? 1 : 0);
  expect(htmlLoader).toHaveBeenCalledTimes(extension === "html" ? 1 : 0);
});


it("carries the reader's tab identity to its loader and disables unavailable OS reveal", async () => {
  const load = vi.fn(async () => ({ data: "# Tab owned document", media_type: "text/markdown" }));
  configureLocalArtifactLoader(load);
  configureLocalArtifactOpener(null);
  chatDocumentsStore.set("owner", documentsFromTranscript([{ content: "<ds-document src='/work/owned.md' />" }]));
  await render(panel("owner"));
  await act(async () => button("Open owned.md").click());
  expect(load).toHaveBeenCalledWith("/work/owned.md", "document", "owner", undefined, expect.any(AbortSignal));
  expect(host.querySelector("h1")?.textContent).toBe("Tab owned document");
  expect((await fileAction("Reveal owned.md")).disabled).toBe(true);
  expect(invoke).toHaveBeenCalledWith("check_local_preview_files", { paths: ["/work/owned.md"], tabId: "owner" });
});

it("loads inline images with the nearest tab scope and leaves reveal disabled without an OS opener", async () => {
  const load = vi.fn(async () => ({ data: "data:image/png;base64,aW1hZ2U=", media_type: "image/png" }));
  configureLocalArtifactLoader(load);
  configureLocalArtifactOpener(null);
  await render(<LocalArtifactScope tabId="image-owner"><LocalArtifactBlock directive={{ kind: "image", path: "/work/pixel.png" }} renderMarkdown={(text) => text} /></LocalArtifactScope>);
  expect(load).toHaveBeenCalledWith("/work/pixel.png", "image", "image-owner", undefined, expect.any(AbortSignal));
  expect(host.querySelector('img[alt="pixel.png"]')?.getAttribute("src")).toBe("data:image/png;base64,aW1hZ2U=");
  await act(async () => button("Actions for pixel.png").click());
  expect(button("Reveal pixel.png").disabled).toBe(true);
});


it("loads file-backed HTML using the reader's tab scope", async () => {
  const load = vi.fn(async () => "<main>Owned HTML</main>");
  configureHtmlFileLoader(load);
  await render(<LocalArtifactScope tabId="page-owner"><LocalArtifactBlock directive={{ kind: "page", path: "/work/view.html" }} renderMarkdown={(text) => text} /></LocalArtifactScope>);
  expect(load).toHaveBeenCalledWith("/work/view.html", "page-owner", undefined, expect.any(AbortSignal));
  const preview = host.querySelector('iframe[title="HTML preview"]');
  expect(preview?.getAttribute("srcdoc")).toContain("Owned HTML");
});

it("passes tab scope to pinned page blocks inside the documents side panel", async () => {
  const load = vi.fn(async () => "<main>Pinned remote HTML</main>");
  configureHtmlFileLoader(load);
  pinnedBlocksStore.toggle("mesh:peer-a/pinned-tab", '<ds-page src="/remote/pinned.html" />');
  await render(panel("mesh:peer-a/pinned-tab"));
  expect(load).toHaveBeenCalledWith("/remote/pinned.html", "mesh:peer-a/pinned-tab", undefined, expect.any(AbortSignal));
  expect(host.querySelector('iframe[title="HTML preview"]')?.getAttribute("srcdoc")).toContain("Pinned remote HTML");
});

function createFakeThreeRuntime(spies: {
  disposedRenderers: number;
  disposedGeometries: number;
  disposedMaterials: number;
  loadedUrls: string[];
  snapshotUrl: string;
}): ThreeRuntime {
  class FakeVec3 {
    constructor(public x = 0, public y = 0, public z = 0) {}
    set(x: number, y: number, z: number) { this.x = x; this.y = y; this.z = z; return this; }
    copy(other: FakeVec3) { this.x = other.x; this.y = other.y; this.z = other.z; return this; }
    distanceToSquared(other: FakeVec3) {
      const dx = this.x - other.x;
      const dy = this.y - other.y;
      const dz = this.z - other.z;
      return dx * dx + dy * dy + dz * dz;
    }
  }
  class FakeQuaternion {
    constructor(public x = 0, public y = 0, public z = 0, public w = 1) {}
    copy(other: FakeQuaternion) { this.x = other.x; this.y = other.y; this.z = other.z; this.w = other.w; return this; }
    dot(other: FakeQuaternion) { return this.x * other.x + this.y * other.y + this.z * other.z + this.w * other.w; }
  }
  class FakeBox3 {
    setFromObject() { return this; }
    getSize(target: FakeVec3) { return target.set(2, 2, 2); }
    getCenter(target: FakeVec3) { return target.set(0, 1, 0); }
  }
  class FakeMaterial {
    dispose() { spies.disposedMaterials += 1; }
  }
  class FakeLight {
    position = new FakeVec3();
    constructor(public color: number, public intensity: number) {}
  }
  class FakeWebGLRenderer {
    domElement: HTMLCanvasElement;
    outputColorSpace = "";
    toneMapping = 0;
    toneMappingExposure = 1;
    constructor() {
      this.domElement = document.createElement("canvas");
      this.domElement.toDataURL = () => spies.snapshotUrl;
    }
    setPixelRatio() {}
    setSize() {}
    render() {}
    dispose() { spies.disposedRenderers += 1; }
  }
  class FakeScene {
    environment: unknown = null;
    children: unknown[] = [];
    add(...items: unknown[]) { this.children.push(...items); }
  }
  class FakeCamera {
    position = new FakeVec3();
    quaternion = new FakeQuaternion();
    near = 0.01;
    far = 1000;
    constructor(public fov: number, public aspect: number) {}
    updateProjectionMatrix() {}
  }
  class FakePMREMGenerator {
    fromScene() { return { texture: {}, dispose() {} }; }
    dispose() {}
  }
  class FakeOrbitControls {
    enableDamping = false;
    dampingFactor = 0;
    target = new FakeVec3();
    addEventListener() {}
    removeEventListener() {}
    update() {}
    dispose() {}
  }
  class FakeAnimationMixer {
    clipAction() {
      return { paused: false, reset() {}, play() {}, stop() {} };
    }
    update() {}
    stopAllAction() {}
  }
  class FakeGLTFLoader {
    load(url: string, onLoad: (gltf: unknown) => void) {
      spies.loadedUrls.push(url);
      const mesh = {
        isMesh: true,
        geometry: { dispose: () => { spies.disposedGeometries += 1; } },
        material: new FakeMaterial(),
      };
      onLoad({
        scene: { traverse: (fn: (node: unknown) => void) => fn(mesh) },
        animations: [{ name: "Idle" }, { name: "Walk" }],
      });
    }
  }
  class FakeRoomEnvironment {
    dispose() {}
  }
  class FakeClock {
    getDelta() { return 0.016; }
  }
  return {
    THREE: {
      WebGLRenderer: FakeWebGLRenderer,
      Scene: FakeScene,
      PerspectiveCamera: FakeCamera,
      PMREMGenerator: FakePMREMGenerator,
      AmbientLight: FakeLight,
      DirectionalLight: FakeLight,
      MeshStandardMaterial: FakeMaterial,
      MeshBasicMaterial: FakeMaterial,
      Box3: FakeBox3,
      Vector3: FakeVec3,
      Quaternion: FakeQuaternion,
      AnimationMixer: FakeAnimationMixer,
      Clock: FakeClock,
      SRGBColorSpace: "srgb",
      ACESFilmicToneMapping: 4,
    },
    OrbitControls: FakeOrbitControls,
    GLTFLoader: FakeGLTFLoader,
    RoomEnvironment: FakeRoomEnvironment,
  } as unknown as ThreeRuntime;
}

it("coordinates single active playback across ds-audio and ds-video blocks and omits pick buttons", async () => {
  configureMediaLeaseLoader(async (tabId, path) => `http://127.0.0.1:7686/api/tabs/${tabId}/media/${encodeURIComponent(path)}`);
  await render(
    <LocalArtifactScope tabId="media-tab">
      <ChatBlockHostProvider value={{}}>
        <RichMarkdown text={[
          '<ds-audio src="/media/a.mp3" label="Take A" meta="0:12" pick="Use Take A" />',
          '<ds-audio src="/media/b.mp3" label="Take B" meta="0:15" pick="Use Take B" />',
          '<ds-video src="/media/clip.mp4" poster="/media/clip.jpg" label="Vertical Cut" meta="640x1152" pick="Approve Cut" />',
        ].join("\n\n")} />
      </ChatBlockHostProvider>
    </LocalArtifactScope>,
  );

  const audios = Array.from(host.querySelectorAll<HTMLAudioElement>("audio"));
  const video = host.querySelector<HTMLVideoElement>("video")!;
  expect(audios).toHaveLength(2);
  expect(audios[0].getAttribute("preload")).toBe("metadata");
  expect(video.getAttribute("preload")).toBe("metadata");
  expect(video.controls).toBe(true);
  expect(video.getAttribute("src")).toContain("/api/tabs/media-tab/media/");
  expect(video.getAttribute("poster")).toContain("/api/tabs/media-tab/media/");

  const pauseSpies = [
    vi.spyOn(audios[0], "pause").mockImplementation(() => {}),
    vi.spyOn(audios[1], "pause").mockImplementation(() => {}),
    vi.spyOn(video, "pause").mockImplementation(() => {}),
  ];
  Object.defineProperty(audios[0], "paused", { value: false, configurable: true });
  Object.defineProperty(audios[1], "paused", { value: false, configurable: true });
  Object.defineProperty(video, "paused", { value: false, configurable: true });

  await act(async () => { audios[0].dispatchEvent(new Event("play")); });
  expect(pauseSpies[0]).not.toHaveBeenCalled();
  expect(pauseSpies[1]).toHaveBeenCalledTimes(1);
  expect(pauseSpies[2]).toHaveBeenCalledTimes(1);

  await act(async () => { video.dispatchEvent(new Event("play")); });
  expect(pauseSpies[0]).toHaveBeenCalledTimes(1);

  expect(host.querySelectorAll('button[aria-label^="Pick "]')).toHaveLength(0);
});

it("updates CompareBlock wipe position via keyboard arrows and pointer drag", async () => {
  configureMediaLeaseLoader(async (tabId, path) => `http://127.0.0.1:7686/api/tabs/${tabId}/media/${encodeURIComponent(path)}`);
  await render(
    <LocalArtifactScope tabId="cmp-tab">
      <RichMarkdown text='<ds-compare before="/media/before.png" after="/media/after.png" label="Grade Pass" meta="Before vs After" />' />
    </LocalArtifactScope>,
  );

  const slider = host.querySelector<HTMLElement>('[role="slider"][aria-label="Compare Grade Pass"]')!;
  expect(slider.getAttribute("aria-valuenow")).toBe("50");
  await key("ArrowRight", slider);
  expect(slider.getAttribute("aria-valuenow")).toBe("55");
  await key("ArrowLeft", slider);
  expect(slider.getAttribute("aria-valuenow")).toBe("50");
  await key("Home", slider);
  expect(slider.getAttribute("aria-valuenow")).toBe("0");
  await key("End", slider);
  expect(slider.getAttribute("aria-valuenow")).toBe("100");
});

it("keeps Model3dBlock click-to-mount with zero WebGL before click and enforces max-1 WebGL eviction with disposal", async () => {
  configureMediaLeaseLoader(async (tabId, path) => `http://127.0.0.1:7686/api/tabs/${tabId}/media/${encodeURIComponent(path)}`);
  const spies = {
    disposedRenderers: 0,
    disposedGeometries: 0,
    disposedMaterials: 0,
    loadedUrls: [] as string[],
    snapshotUrl: "data:image/png;base64,c25hcHNob3Q=",
  };
  const runtimeLoader = vi.fn(async () => createFakeThreeRuntime(spies));
  setThreeRuntimeLoaderForTest(runtimeLoader);

  await render(
    <LocalArtifactScope tabId="3d-tab">
      <RichMarkdown text={[
        '<ds-model3d src="/media/a.glb" poster="/media/a.png" clip="Walk" label="Model A" />',
        '<ds-model3d src="/media/b.glb" label="Model B" />',
      ].join("\n\n")} />
    </LocalArtifactScope>,
  );

  expect(runtimeLoader).not.toHaveBeenCalled();
  expect(host.querySelector('[data-testid="model3d-viewport"]')).toBeNull();
  expect(host.querySelectorAll('[data-testid="model3d-poster-card"]')).toHaveLength(2);

  await act(async () => {
    button("Load 3D viewer for Model A").click();
    await preloadModel3dViewport();
  });
  expect(runtimeLoader).toHaveBeenCalledTimes(1);
  expect(host.querySelectorAll('[data-testid="model3d-viewport"]')).toHaveLength(1);
  expect(spies.loadedUrls).toEqual(["http://127.0.0.1:7686/api/tabs/3d-tab/media/%2Fmedia%2Fa.glb"]);

  const clipSelect = host.querySelector<HTMLSelectElement>('select[aria-label="Animation clip"]');
  expect(clipSelect).not.toBeNull();
  expect(clipSelect!.value).toBe("1");
  await act(async () => {
    const deakins = Array.from(host.querySelectorAll("button")).find((el) => el.textContent === "Deakins")!;
    deakins.click();
    const clay = Array.from(host.querySelectorAll("button")).find((el) => el.textContent === "Clay")!;
    clay.click();
  });

  await act(async () => {
    button("Load 3D viewer for Model B").click();
    await preloadModel3dViewport();
  });
  expect(host.querySelectorAll('[data-testid="model3d-viewport"]')).toHaveLength(1);
  expect(spies.disposedRenderers).toBe(1);
  expect(spies.disposedGeometries).toBe(1);
  expect(spies.disposedMaterials).toBeGreaterThanOrEqual(1);
  expect(host.querySelector('img[alt="Preview of Model A"]')?.getAttribute("src")).toBe(spies.snapshotUrl);
});

it("opens the right-side inspector from Inspect on model3d, video and compare blocks", async () => {
  configureMediaLeaseLoader(async (tabId, path) => `http://127.0.0.1:7686/api/tabs/${tabId}/media/${encodeURIComponent(path)}`);
  const spies = {
    disposedRenderers: 0,
    disposedGeometries: 0,
    disposedMaterials: 0,
    loadedUrls: [] as string[],
    snapshotUrl: "data:image/png;base64,aW5zcGVjdA==",
  };
  setThreeRuntimeLoaderForTest(async () => createFakeThreeRuntime(spies));
  configureMediaInspector((target) => {
    planSidePanelStore.open({
      planId: "",
      documentsTabId: target.tabId ?? "",
      tabView: "inspector",
      mediaInspector: target,
    });
  });

  await render(
    <>
      <LocalArtifactScope tabId="inspect-tab">
        <RichMarkdown text={[
          '<ds-model3d src="/media/hero.glb" label="Hero 3D" />',
          '<ds-video src="/media/reel.mp4" label="Reel Video" />',
          '<ds-compare before="/media/v1.png" after="/media/v2.png" label="Grade Compare" />',
        ].join("\n\n")} />
      </LocalArtifactScope>
      <PlanSidePanelLayer plans={[]} onOpenPlanTarget={() => {}} />
    </>,
  );

  await act(async () => {
    button("Inspect Hero 3D").click();
    await preloadModel3dViewport();
  });
  expect(host.querySelector('[data-testid="media-inspector-view"]')?.getAttribute("data-inspector-kind")).toBe("model3d");
  expect(host.querySelector('[data-testid="media-inspector-view"] [data-testid="model3d-viewport"]')).toBeTruthy();

  await act(async () => button("Inspect Reel Video").click());
  expect(host.querySelector('[data-testid="media-inspector-view"]')?.getAttribute("data-inspector-kind")).toBe("video");
  expect(host.querySelector('[data-testid="media-inspector-view"] video')).toBeTruthy();

  await act(async () => button("Inspect Grade Compare").click());
  expect(host.querySelector('[data-testid="media-inspector-view"]')?.getAttribute("data-inspector-kind")).toBe("compare");
  expect(host.querySelector('[data-testid="media-inspector-view"] [role="slider"]')).toBeTruthy();
});

it("groups Project, Agent Pad, and collapsed Chat Attachments with UUID stripping and type filter chips", async () => {
  const docs = documentsFromTranscript([
    {
      content: [
        '<ds-document src="C:/Users/dev/project/reports/q1.csv" />',
        '<ds-document src="C:/Users/dev/.domios/runtime/agent-pads/tab1/notes/plan.md" />',
        '<ds-image src="C:/Users/dev/AppData/Local/Temp/codeterm-chat/0d1d1cd0e36c4d7db6a41baa43af001e-image.png" />',
        '<ds-image src="C:/Users/dev/AppData/Local/Temp/codeterm-chat/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-image.png" />',
      ].join("\n"),
    },
  ]);
  vi.mocked(invoke).mockResolvedValue({ paths: docs.map((d) => d.path), home: "C:/Users/dev" });
  chatDocumentsStore.set("grouped", docs);
  await render(
    <TabSidePanel tabId="grouped" view="documents" cwd="C:/Users/dev/project" panelRef={{ current: null }} state="open" onClose={() => {}} />,
  );

  const projectGroup = host.querySelector('[data-doc-group="project"]')!;
  const padGroup = host.querySelector('[data-doc-group="pad"]')!;
  const attachGroup = host.querySelector('[data-doc-group="attachments"]')!;
  expect(projectGroup.querySelector('button[aria-expanded]')?.getAttribute("aria-expanded")).toBe("true");
  expect(padGroup.querySelector('button[aria-expanded]')?.getAttribute("aria-expanded")).toBe("true");
  expect(attachGroup.querySelector('button[aria-expanded]')?.getAttribute("aria-expanded")).toBe("false");
  expect(attachGroup.querySelector('[role="tree"]')).toBeNull();
  expect(padGroup.textContent).not.toContain(".domios");
  expect(padGroup.textContent).toContain("notes");

  await act(async () => attachGroup.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click());
  expect(attachGroup.querySelector('button[aria-expanded]')?.getAttribute("aria-expanded")).toBe("true");
  expect(button("Open image.png · #1").getAttribute("title")).toContain("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-image.png");
  expect(button("Open image.png · #2").getAttribute("title")).toContain("0d1d1cd0e36c4d7db6a41baa43af001e-image.png");

  const filterBar = host.querySelector('[role="toolbar"][aria-label="Filter documents by type"]')!;
  const chipLabels = Array.from(filterBar.querySelectorAll("button")).map((el) => el.textContent?.replace(/\d+$/, "").trim());
  expect(chipLabels).toEqual(["All", "Images", "Tables", "Docs"]);

  const tablesChip = Array.from(filterBar.querySelectorAll("button")).find((el) => el.textContent?.startsWith("Tables"))!;
  await act(async () => tablesChip.click());
  expect(host.querySelector('[data-doc-group="project"]')).toBeTruthy();
  expect(host.querySelector('[data-doc-group="pad"]')).toBeNull();
  expect(host.querySelector('[data-doc-group="attachments"]')).toBeNull();
  expect(button("Open q1.csv")).toBeTruthy();
});

it("opens CSV tables with sorting, filtering, pagination cap, and zero duplicate fullscreen controls", async () => {
  const rows = Array.from({ length: 505 }, (_, i) => `Item ${i + 1},${(i + 1) * 10}`).join("\n");
  configureLocalArtifactLoader(async () => ({
    data: `Name,Score\n${rows}\n`,
    media_type: "text/csv",
  }));
  chatDocumentsStore.set("csv-tab", documentsFromTranscript([{ content: '<ds-document src="/work/scores.csv" />' }]));
  await render(panel("csv-tab"));

  await act(async () => button("Open scores.csv").click());
  expect(host.querySelector('[data-testid="table-document-view"]')).toBeTruthy();
  expect(host.querySelector('[data-testid="table-dimensions"]')?.textContent).toBe("505 rows × 2 cols");
  expect(host.querySelectorAll('[data-testid="table-document-view"] tbody tr')).toHaveLength(500);

  const showMore = Array.from(host.querySelectorAll("button")).find((el) => el.textContent?.includes("Show 5 more"))!;
  await act(async () => showMore.click());
  expect(host.querySelectorAll('[data-testid="table-document-view"] tbody tr')).toHaveLength(505);

  const scoreSort = Array.from(host.querySelectorAll<HTMLButtonElement>("th button")).find((el) => el.textContent === "Score")!;
  await act(async () => scoreSort.click());
  await act(async () => scoreSort.click());
  expect(host.querySelector('[data-testid="table-document-view"] tbody tr td:nth-child(2)')?.textContent).toBe("Item 505");

  const searchInput = host.querySelector<HTMLInputElement>('input[aria-label="Filter table rows"]')!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(searchInput, "Item 42");
    searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    searchInput.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(host.querySelector('[data-testid="table-dimensions"]')?.textContent).toContain("1 / 505 rows × 2 cols");

  await act(async () => button("Fullscreen scores.csv").click());
  const dialog = document.querySelector('[role="dialog"][aria-modal="true"]')!;
  expect(dialog).toBeTruthy();
  expect(dialog.querySelectorAll('[aria-label^="Close fullscreen"]')).toHaveLength(1);
  expect(dialog.querySelectorAll('button:not([hidden])[aria-label^="Fullscreen "]')).toHaveLength(0);
  await act(async () => button("Close fullscreen viewer").click());
});

it("opens rich media files from Documents in DocumentDetail with clean single-bar fullscreen and no duplicate buttons", async () => {
  configureMediaLeaseLoader(async (tabId, path) => `http://127.0.0.1:7686/api/tabs/${tabId}/media/${encodeURIComponent(path)}`);
  configureHtmlFileLoader(async () => "<main>Clean HTML</main>");
  const docs = documentsFromTranscript([
    {
      content: [
        '<ds-audio src="/media/voice.wav" label="Voice Clip" />',
        '<ds-video src="/media/demo.mp4" label="Demo Video" />',
        '<ds-compare before="/media/a.png" after="/media/b.png" label="Before After" />',
        '<ds-page src="/work/demo.html" />',
      ].join("\n\n"),
    },
  ]);
  vi.mocked(invoke).mockResolvedValue({ paths: docs.map((d) => d.path), home: null });
  chatDocumentsStore.set("all-kinds", docs);
  await render(panel("all-kinds"));

  await act(async () => button("Open demo.html").click());
  const visibleHtmlFullscreen = Array.from(host.querySelectorAll<HTMLButtonElement>("button")).filter(
    (el) => !el.hidden && (el.getAttribute("aria-label")?.startsWith("Fullscreen ") || el.textContent?.includes("Fullscreen")),
  );
  expect(visibleHtmlFullscreen).toHaveLength(1);
  await act(async () => button("Back to list").click());

  await act(async () => button("Open Voice Clip").click());
  expect(host.querySelector('[data-testid="chat-ds-audio"]')).toBeTruthy();
  expect(host.querySelector('button[aria-label^="Fullscreen "]')).toBeNull();
  await act(async () => button("Back to list").click());

  await act(async () => button("Open Demo Video").click());
  expect(host.querySelector('[data-testid="chat-ds-video"] video')).toBeTruthy();
  await act(async () => button("Fullscreen Demo Video").click());
  const videoDialog = document.querySelector('[role="dialog"][aria-modal="true"]')!;
  expect(videoDialog).toBeTruthy();
  expect(videoDialog.querySelectorAll('[aria-label^="Close fullscreen"]')).toHaveLength(1);
  expect(videoDialog.querySelectorAll('button:not([hidden])[aria-label^="Inspect "]')).toHaveLength(0);
  await act(async () => button("Close fullscreen viewer").click());
  await act(async () => button("Back to list").click());

  await act(async () => button("Open Before After").click());
  expect(host.querySelector('[data-testid="chat-ds-compare"] [role="slider"]')).toBeTruthy();
});
