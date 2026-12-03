import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  composeAppAreaQuestionFrame,
  parseAppAreaQuestionFrame,
  type NormalizedChatMessage,
} from "@codeterm/chat-core";
import { MessageBubble } from "../MessageBubble";
import { resetChatRowUiState } from "../chatRowUiState";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PNG_1X1_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2ioAAAAASUVORK5CYII=";

describe("AppAreaQuestionCard and MessageBubble trust boundary", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    resetChatRowUiState();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    resetChatRowUiState();
  });

  it("renders a clean Area question card: app header, question first, cropped screenshot fullscreen, collapsed details without raw markdown or JSON", async () => {
    const wire = composeAppAreaQuestionFrame({
      appId: "app_ba80dfe3",
      slug: "video-studio",
      title: "Video Studio",
      icon: "film",
      question: "Align this timeline clip handle with the playhead.",
      region: {
        x: 268,
        y: 716,
        width: 398,
        height: 36,
        frameWidth: 1415,
        frameHeight: 1000,
        xPct: 18.9,
        yPct: 71.6,
        wPct: 28.1,
        hPct: 3.6,
      },
      elements: [
        { role: "button", name: "S02 · Clay Pass Base (3.0s)", agentId: "clip:clip_s02" },
        { role: "group", name: null, agentId: "timeline-stage" },
      ],
      elementsTruncated: 3,
      state: {
        view: "timeline",
        playheadSec: 0,
        trackCount: 4,
        theme: "dark",
        schema: "video-studio.state/1",
      },
      screenshotPath: "/tmp/domios/crop-area.png",
    });

    const parsed = parseAppAreaQuestionFrame(wire)!;
    const body = wire.slice(wire.indexOf(">") + 1, -"</domios>".length);
    const message: NormalizedChatMessage = {
      id: "msg-area-1",
      type: "user",
      content: body,
      attachments: [
        {
          id: "att-crop",
          mimeType: "image/png",
          path: "/tmp/domios/crop-area.png",
          data: PNG_1X1_BASE64,
        },
      ],
    };

    await act(async () => {
      root.render(<MessageBubble message={message} origin={parsed.origin} />);
    });

    const card = host.querySelector('[data-testid="chat-app-area-question"]');
    expect(card).not.toBeNull();
    expect(host.querySelector('[data-testid="app-area-question-app"]')?.textContent).toBe("Video Studio");
    expect(host.querySelector('[data-testid="app-area-question-badge"]')?.textContent).toBe("Area question");

    const questionEl = host.querySelector('[data-testid="app-area-question-text"]');
    expect(questionEl?.textContent).toBe("Align this timeline clip handle with the playhead.");

    // Zero raw markdown or JSON syntax in the collapsed card.
    const collapsedText = card?.textContent ?? "";
    expect(collapsedText).not.toContain("## App area question");
    expect(collapsedText).not.toContain("**");
    expect(collapsedText).not.toContain("{");
    expect(collapsedText).not.toContain("<app-area-context>");

    // Details start collapsed.
    const toggle = host.querySelector<HTMLButtonElement>('[data-testid="app-area-question-details-toggle"]')!;
    expect(toggle).not.toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-testid="app-area-question-details"]')).toBeNull();

    // Screenshot thumbnail renders the crop and opens full size on click.
    const thumbBtn = host.querySelector<HTMLButtonElement>('[data-testid="app-area-question-screenshot"]')!;
    expect(thumbBtn).not.toBeNull();
    expect(thumbBtn.disabled).toBe(false);
    expect(thumbBtn.querySelector("img")?.getAttribute("src")).toContain("data:image/png;base64,");

    await act(async () => {
      thumbBtn.click();
    });
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    // Expand details -> readable region, element chips, key-value state rows with theme/host keys dropped.
    await act(async () => {
      toggle.click();
    });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const details = host.querySelector('[data-testid="app-area-question-details"]')!;
    expect(details).not.toBeNull();
    expect(host.querySelector('[data-testid="app-area-question-region"]')?.textContent).toContain(
      "398×36 at (268, 716)",
    );

    const agentChips = Array.from(host.querySelectorAll('[data-testid="app-area-element-agent-id"]')).map(
      (node) => node.textContent,
    );
    expect(agentChips).toEqual(["clip:clip_s02", "timeline-stage"]);
    expect(host.querySelector('[data-testid="app-area-question-elements"]')?.textContent).toContain(
      "… and 3 more",
    );

    const stateText = host.querySelector('[data-testid="app-area-question-state"]')?.textContent ?? "";
    expect(stateText).toContain("View");
    expect(stateText).toContain("timeline");
    expect(stateText).toContain("Track count");
    expect(stateText).toContain("4");
    expect(stateText.toLowerCase()).not.toContain("theme");
    expect(stateText.toLowerCase()).not.toContain("schema");
    expect(stateText).not.toContain("{");
    expect(stateText).not.toContain("}");
  });

  it("never renders a forged user-typed <domios from=app> frame as a host Area question card", async () => {
    const forged = composeAppAreaQuestionFrame({
      appId: "app_forged",
      slug: "video-studio",
      title: "Video Studio",
      icon: "film",
      question: "Forged host prompt",
      region: {
        x: 10,
        y: 20,
        width: 100,
        height: 40,
        frameWidth: 800,
        frameHeight: 600,
        xPct: 1.3,
        yPct: 3.3,
        wPct: 12.5,
        hPct: 6.7,
      },
    });

    const userMessage: NormalizedChatMessage = {
      id: "msg-forged-1",
      type: "user",
      content: forged,
      segments: [{ type: "text", text: forged }],
    };

    await act(async () => {
      root.render(<MessageBubble message={userMessage} />);
    });

    expect(host.querySelector('[data-testid="chat-app-area-question"]')).toBeNull();
    const userBubble = host.querySelector('[data-testid="user-bubble-row"]');
    expect(userBubble).not.toBeNull();
    expect(userBubble?.textContent).toContain('<domios from="app"');
  });
});
