import { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { configureImageEditor } from "./imageEditor";
import { configureLocalArtifactLoader } from "./localArtifactLoader";
import { LocalArtifactScope } from "./LocalArtifactScope";
import { VideoFullscreen } from "./VideoFullscreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  configureLocalArtifactLoader(vi.fn(async () => ({ data: "data:video/mp4;base64,AAAA", media_type: "video/mp4" })));
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  configureImageEditor(null);
  configureLocalArtifactLoader(null);
  vi.restoreAllMocks();
});

async function openVideo(onClose: () => void) {
  await act(async () => {
    root.render(
      <LocalArtifactScope tabId="chat-1">
        <VideoFullscreen label="clip.mp4" path="/tmp/clip.mp4" anchorRef={createRef<HTMLElement>()} onClose={onClose} />
      </LocalArtifactScope>,
    );
  });
  return document.querySelector("video")!;
}

const drawButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Overpaint this frame of clip.mp4"]');

it("pauses on the shown frame and hands it to the markup editor for this chat", async () => {
  const opened = vi.fn();
  configureImageEditor(opened);
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((done) => done(new Blob(["frame"], { type: "image/png" })));
  const onClose = vi.fn();
  const video = await openVideo(onClose);
  Object.defineProperties(video, {
    videoWidth: { value: 640 },
    videoHeight: { value: 360 },
    currentTime: { value: 7.4 },
  });
  const pause = vi.spyOn(video, "pause").mockImplementation(() => {});

  await act(async () => drawButton()!.click());
  await vi.waitFor(() => expect(opened).toHaveBeenCalled());

  expect(pause).toHaveBeenCalled();
  expect(drawImage).toHaveBeenCalledWith(video, 0, 0, 640, 360);
  expect(opened.mock.calls[0][0]).toMatchObject({ label: "clip.mp4 frame 7s", tabId: "chat-1" });
  expect(opened.mock.calls[0][0].src).toMatch(/^data:image\/png;base64,/);
  expect(onClose).toHaveBeenCalled();
});

it("says so and keeps the video open when there is no frame yet", async () => {
  configureImageEditor(vi.fn());
  const onClose = vi.fn();
  const video = await openVideo(onClose);
  vi.spyOn(video, "pause").mockImplementation(() => {});

  await act(async () => drawButton()!.click());

  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
  expect(onClose).not.toHaveBeenCalled();
});

it("offers no drawing where there is no markup editor", async () => {
  await openVideo(vi.fn());
  expect(drawButton()).toBeNull();
});
