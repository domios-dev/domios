import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { ScrollToLatestButton } from "./ScrollToLatestButton";
import { TerminalViewControls } from "./TerminalViewControls";

const noop = () => {};

const sharedButton = renderToStaticMarkup(
  <ScrollToLatestButton testId="scroll-control" onClick={noop} />,
);
assert.match(sharedButton, /class="ct-scroll-latest /);
assert(!/\bh-\d/.test(sharedButton), "sizing must not use h-* utilities the coarse-pointer button rule squashes");
assert.match(sharedButton, /aria-label="Scroll to latest"/);

const fullTerminal = renderToStaticMarkup(
  <TerminalViewControls
    compact={false}
    showFit={false}
    showScrollToBottom
    onFit={noop}
    onScrollToBottom={noop}
  />,
);
assert(!fullTerminal.includes("terminal-fit"));
assert.match(fullTerminal, /bottom-2 right-2/);
assert(fullTerminal.includes("terminal-scroll-bottom"));

const embeddedTerminal = renderToStaticMarkup(
  <TerminalViewControls
    compact={false}
    showFit
    showScrollToBottom={false}
    onFit={noop}
    onScrollToBottom={noop}
  />,
);
assert(embeddedTerminal.includes("terminal-fit"));
assert(!embeddedTerminal.includes("terminal-scroll-bottom"));

const livePill = renderToStaticMarkup(
  <ScrollToLatestButton
    testId="scroll-live-pill"
    onClick={noop}
    liveTurn={{
      kind: "tool",
      text: "Editing files",
      fullText: "Editing SCRIPT_ru.md",
      shimmer: true,
      tone: "muted",
      startedAtMs: Date.now() - 72_000,
      revealMessageId: null,
      srText: "Editing SCRIPT_ru.md",
    }}
  />,
);
assert.match(livePill, /data-live-pill="true"/);
assert.match(livePill, /Editing SCRIPT_ru\.md/);
assert.match(livePill, /ct-scroll-latest__time/);
assert.match(livePill, /aria-label="Editing SCRIPT_ru\.md — Scroll to latest"/);
assert(!/\bh-\d/.test(livePill), "live pill sizing must not use h-* utilities");

const retryPill = renderToStaticMarkup(
  <ScrollToLatestButton
    testId="scroll-retry-pill"
    onClick={noop}
    liveTurn={{
      kind: "retry",
      text: "Retry 1: Free usage exceeded",
      fullText: "Retry 1: Free usage exceeded",
      shimmer: false,
      tone: "warning",
      startedAtMs: null,
      revealMessageId: null,
      srText: "Retry 1: Free usage exceeded",
    }}
  />,
);
assert.match(retryPill, /data-tone="warning"/);
assert(!retryPill.includes("ct-scroll-latest__time"), "no time when startedAtMs is null");
