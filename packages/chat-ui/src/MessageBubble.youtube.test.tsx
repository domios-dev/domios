import assert from "node:assert/strict";
import test from "node:test";
import { act } from "react";
import type { MessageSegment } from "@codeterm/chat-core";
import { mediaCoordinator } from "./blocks/mediaCoordinator";
import { MessageBubble, mount } from "./dsBlocks.testdata";

const ID_A = "dQw4w9WgXcQ";
const ID_B = "M7lc1UVf-VE";

test("renders zero-lag poster facade with no eager iframe, mounts youtube-nocookie iframe on Play, and unloads on Close", async () => {
  mediaCoordinator.reset();
  const view = await mount();
  const content = [
    "Here is the walkthrough:",
    "",
    `<domios type="youtube" id="${ID_A}" start="83" title="Architecture Demo" />`,
    "",
    `And another clip: <domios type="youtube" url="https://youtu.be/${ID_B}?t=2m5s" />`,
  ].join("\n");

  try {
    await view.render(<MessageBubble message={{ id: "yt-assistant", type: "assistant", content }} />);

    const cards = view.host.querySelectorAll<HTMLElement>('[data-testid="chat-youtube-card"]');
    assert.equal(cards.length, 2);
    assert.equal(view.host.querySelectorAll("iframe").length, 0, "must never mount iframes eagerly");

    const first = cards[0];
    assert.equal(first.dataset.youtubeId, ID_A);
    assert.equal(first.dataset.youtubeState, "poster");
    assert.ok(first.textContent?.includes("Architecture Demo"));
    assert.equal(first.querySelector('[data-testid="chat-youtube-timestamp"]')?.textContent, "1:23");

    const thumb = first.querySelector<HTMLImageElement>('[data-testid="chat-youtube-thumb"]');
    assert.ok(thumb);
    assert.equal(thumb.getAttribute("src"), `https://i.ytimg.com/vi/${ID_A}/hqdefault.jpg`);
    assert.equal(thumb.getAttribute("loading"), "lazy");
    assert.equal(thumb.getAttribute("decoding"), "async");

    const externalLink = first.querySelector<HTMLAnchorElement>('[data-testid="chat-youtube-external-link"]');
    assert.ok(externalLink);
    assert.equal(externalLink.getAttribute("href"), `https://www.youtube.com/watch?v=${ID_A}&t=83s`);

    assert.equal(first.querySelector('[data-testid="chat-youtube-unload"]'), null);

    const playFirst = first.querySelector<HTMLButtonElement>('[data-testid="chat-youtube-play"]');
    assert.ok(playFirst);
    await act(async () => playFirst.click());

    assert.equal(first.dataset.youtubeState, "playing");
    const iframe = first.querySelector<HTMLIFrameElement>('[data-testid="chat-youtube-iframe"]');
    assert.ok(iframe, "clicking Play mounts the iframe");
    assert.equal(
      iframe.getAttribute("src"),
      `https://www.youtube-nocookie.com/embed/${ID_A}?autoplay=1&rel=0&start=83`,
    );
    assert.equal(iframe.getAttribute("referrerpolicy"), "strict-origin-when-cross-origin");
    assert.ok(iframe.getAttribute("allow")?.includes("autoplay"));
    assert.equal(view.host.querySelectorAll("iframe").length, 1);

    // Playing a second card unloads the first card via mediaCoordinator so only one player runs at once.
    const second = cards[1];
    assert.equal(second.querySelector('[data-testid="chat-youtube-timestamp"]')?.textContent, "2:05");
    const playSecond = second.querySelector<HTMLButtonElement>('[data-testid="chat-youtube-play"]');
    assert.ok(playSecond);
    await act(async () => playSecond.click());

    assert.equal(first.dataset.youtubeState, "poster");
    assert.equal(first.querySelector("iframe"), null);
    assert.equal(second.dataset.youtubeState, "playing");
    const secondIframe = second.querySelector<HTMLIFrameElement>('[data-testid="chat-youtube-iframe"]');
    assert.equal(
      secondIframe?.getAttribute("src"),
      `https://www.youtube-nocookie.com/embed/${ID_B}?autoplay=1&rel=0&start=125`,
    );

    const unload = second.querySelector<HTMLButtonElement>('[data-testid="chat-youtube-unload"]');
    assert.ok(unload, "playing card shows Unload button");
    await act(async () => unload.click());

    assert.equal(second.dataset.youtubeState, "poster");
    assert.equal(view.host.querySelectorAll("iframe").length, 0, "unloading removes the iframe");
  } finally {
    mediaCoordinator.reset();
    await view.close();
  }
});

test("shows graceful dark fallback when thumbnail fails to load and handles 20 embeds with zero iframes", async () => {
  const view = await mount();
  const many = Array.from({ length: 20 }, (_, i) => `<domios type="youtube" id="${ID_A}" title="Clip ${i + 1}" />`).join("\n\n");
  try {
    await view.render(<MessageBubble message={{ id: "yt-many", type: "assistant", content: many }} />);
    const cards = view.host.querySelectorAll<HTMLElement>('[data-testid="chat-youtube-card"]');
    assert.equal(cards.length, 20);
    assert.equal(view.host.querySelectorAll("iframe").length, 0);

    const thumb = cards[0].querySelector<HTMLImageElement>('[data-testid="chat-youtube-thumb"]');
    assert.ok(thumb);
    await act(async () => {
      thumb.dispatchEvent(new Event("error"));
    });
    assert.equal(cards[0].querySelector('[data-testid="chat-youtube-thumb"]'), null);
    assert.ok(cards[0].querySelector('[data-testid="chat-youtube-thumb-fallback"]'));
  } finally {
    await view.close();
  }
});

test("rejects unsafe/malformed tags, preserves code examples, stays inert for untrusted neighbors, and works in user bubbles", async () => {
  const view = await mount();
  const mixed = [
    'Unsafe: <domios type="youtube" url="javascript:alert(1)" />',
    'Bad host: <domios type="youtube" url="https://evil.example/watch?v=dQw4w9WgXcQ" />',
    'Bad id: <domios type="youtube" id="short" />',
    'Inline code: `<domios type="youtube" id="dQw4w9WgXcQ" />`',
    "```text",
    '<domios type="youtube" id="dQw4w9WgXcQ" />',
    "```",
  ].join("\n\n");

  try {
    await view.render(<MessageBubble message={{ id: "yt-invalid", type: "assistant", content: mixed }} />);
    assert.equal(view.host.querySelectorAll('[data-testid="chat-youtube-card"]').length, 0);
    assert.equal(view.host.querySelectorAll("iframe").length, 0);
    assert.ok(view.host.textContent?.includes('<domios type="youtube" url="javascript:alert(1)" />'));
    assert.ok(view.host.textContent?.includes('<domios type="youtube" id="short" />'));

    // Untrusted Neighbor message must not mount external embeds.
    await view.render(
      <MessageBubble
        message={{ id: "yt-neighbor", type: "assistant", content: `<domios type="youtube" id="${ID_A}" />` }}
        origin={{ kind: "neighbor", peerId: "peer-1", label: "Alice", trust: "untrusted" } as never}
      />,
    );
    assert.equal(view.host.querySelectorAll('[data-testid="chat-youtube-card"]').length, 0);
    assert.equal(view.host.querySelectorAll("iframe").length, 0);

    // User bubble with structured envelope unknown_frame segment renders the poster facade cleanly.
    const marker = `<domios type="youtube" url="https://www.youtube.com/shorts/${ID_B}" title="Quick Short" />`;
    const segments: MessageSegment[] = [
      { type: "text", text: "Check this: " },
      { type: "unknown_frame", raw: marker, attrs: { type: "youtube" }, body: "" },
    ];
    await view.render(<MessageBubble message={{ id: "yt-user", type: "user", content: `Check this: ${marker}`, segments }} />);
    const userCards = view.host.querySelectorAll<HTMLElement>('[data-testid="chat-youtube-card"]');
    assert.equal(userCards.length, 1);
    assert.equal(userCards[0].dataset.youtubeId, ID_B);
    assert.equal(view.host.querySelectorAll("iframe").length, 0);
  } finally {
    await view.close();
  }
});
