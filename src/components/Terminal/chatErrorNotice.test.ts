import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { authoredCause } from "../../lib/describeError";
import { tabActivity } from "../../lib/tabActivity";
import { ChatTabRecovery } from "./ChatTabRecovery";
import { createChatErrorNotice, type ChatErrorIssue } from "./chatErrorNotice";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ports = () => ({ upsertToast: vi.fn(), dismissToast: vi.fn(), report: vi.fn() });

it("reports once per failure episode to the dock, never as a toast, and allows a later failure", () => {
  const io = ports();
  const notice = createChatErrorNotice("own", io);
  notice.show("opaque"); notice.show("opaque");
  expect(io.report).toHaveBeenCalledTimes(1);
  expect(io.report.mock.calls[0][0]).toMatchObject({ raw: "opaque" });
  expect(io.upsertToast).not.toHaveBeenCalled();
  notice.dismiss(); notice.show("opaque");
  expect(io.report).toHaveBeenCalledTimes(3);
});

it("recovery clears only its chat and never reports a new failure", () => {
  const io = ports();
  const notice = createChatErrorNotice("other", io);
  notice.show("opaque"); notice.recover(); notice.recover();
  expect(io.dismissToast.mock.calls).toEqual([["chat-error:other"]]);
  expect(io.report.mock.calls.slice(1)).toEqual([[null]]);
});

it("clears any problem, including a held message, once a later message is accepted", () => {
  const io = ports();
  const notice = createChatErrorNotice("own", io);
  notice.show("opaque"); notice.recover(); notice.show("later");
  notice.sent();
  expect(io.report).toHaveBeenLastCalledWith(null);
  notice.show("", { kind: "temporary", key: "k", startedAt: 0 });
  notice.recover();
  expect(io.report).not.toHaveBeenLastCalledWith(null);
  notice.sent();
  expect(io.report).toHaveBeenLastCalledWith(null);
  notice.show("later");
  expect(io.report).toHaveBeenLastCalledWith(expect.objectContaining({ raw: "later" }));
});

it("preserves backend raw details for send failures and authored causes with raw details", () => {
  const io = ports();
  const notice = createChatErrorNotice("send-tab", io);
  const backendError = "/api/tabs/send-tab/chat-send → HTTP 409: Image was not sent: unreadable file";
  notice.show(backendError);
  expect(io.report).toHaveBeenLastCalledWith({
    title: "That didn't go through",
    detail: "The operation could not finish. Review the details before trying again.",
    raw: backendError,
  });

  notice.show(authoredCause("This harness cannot read image attachments.", "imagePaths=false"));
  expect(io.report).toHaveBeenLastCalledWith({
    title: "That didn't go through",
    detail: "This harness cannot read image attachments.",
    raw: "imagePaths=false",
  });

  notice.show(authoredCause("Plain authored notice without backend details."));
  expect(io.report).toHaveBeenLastCalledWith({
    title: "That didn't go through",
    detail: "Plain authored notice without backend details.",
    raw: "",
  });

  const stalledStartup = JSON.stringify({
    kind: "agent_startup_failed",
    tab_state: "alive_awaiting_inspection",
    prompt_question: "Opaque trust prompt question?",
  });
  notice.show(stalledStartup);
  expect(io.report).toHaveBeenLastCalledWith({
    title: "That didn't go through",
    detail: "Opaque trust prompt question?",
    raw: stalledStartup,
  });
});

it("exposes a Details toggle on composer send failures that reveals the redacted backend cause", async () => {
  const io = ports();
  let reported: ChatErrorIssue | null = null;
  io.report.mockImplementation((issue: ChatErrorIssue | null) => { reported = issue; });
  const notice = createChatErrorNotice("details-tab", io);
  const rawCause = "plugin sendMessage failed: Bearer sk-secret-token-value image payload rejected";
  notice.show(rawCause);
  expect(reported).not.toBeNull();

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  try {
    await act(async () => root.render(createElement(ChatTabRecovery, {
      tabId: "details-tab",
      tab: null,
      activity: tabActivity(null, null),
      restartable: false,
      composerError: reported,
      onDismissError: () => notice.dismiss(),
      bindingSessionId: null,
      canRepair: false,
      heldElsewhere: 0,
      messages: [],
      providerName: "Rotterdom",
    })));
    const card = host.querySelector('[data-testid="chat-composer-error"]')!;
    expect(card.getAttribute("aria-label")).toBe("That didn't go through");
    const detailsButton = [...card.querySelectorAll("button")].find(button => button.textContent?.trim() === "Details");
    expect(detailsButton).toBeTruthy();
    expect(detailsButton!.getAttribute("aria-expanded")).toBe("false");
    expect(card.querySelector("pre")).toBeNull();

    await act(async () => detailsButton!.click());
    expect(detailsButton!.getAttribute("aria-expanded")).toBe("true");
    const pre = card.querySelector("pre");
    expect(pre?.textContent).toContain("plugin sendMessage failed:");
    expect(pre?.textContent).toContain("image payload rejected");
    expect(pre?.textContent).not.toContain("sk-secret-token-value");

    notice.show(authoredCause("Plain notice without backend details."));
    await act(async () => root.render(createElement(ChatTabRecovery, {
      tabId: "details-tab",
      tab: null,
      activity: tabActivity(null, null),
      restartable: false,
      composerError: reported,
      onDismissError: () => notice.dismiss(),
      bindingSessionId: null,
      canRepair: false,
      heldElsewhere: 0,
      messages: [],
      providerName: "Rotterdom",
    })));
    const plainCard = host.querySelector('[data-testid="chat-composer-error"]')!;
    expect([...plainCard.querySelectorAll("button")].some(button => button.textContent?.trim() === "Details")).toBe(false);

    for (const duplicated of [
      { title: "That didn't go through", detail: "Try again.", raw: "That didn't go through" },
      { title: "That didn't go through", detail: "Same cause.", raw: "Same cause." },
    ]) {
      await act(async () => root.render(createElement(ChatTabRecovery, {
        tabId: "details-tab",
        tab: null,
        activity: tabActivity(null, null),
        restartable: false,
        composerError: duplicated,
        onDismissError: () => notice.dismiss(),
        bindingSessionId: null,
        canRepair: false,
        heldElsewhere: 0,
        messages: [],
        providerName: "Rotterdom",
      })));
      const dupCard = host.querySelector('[data-testid="chat-composer-error"]')!;
      expect([...dupCard.querySelectorAll("button")].some(button => button.textContent?.trim() === "Details")).toBe(false);
    }
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

it("shows a refused Stop in plain words without HTTP 500, URLs, or raw JSON", () => {
  const io = ports();
  const notice = createChatErrorNotice("stop-refused-tab", io);
  notice.show(`/api/tabs/151dc99e/stop -> HTTP 409: ${JSON.stringify({
    ok: false,
    error: {
      code: "stop_refused",
      message: "The agent couldn't stop this turn. Try again in a moment.",
    },
  })}`);
  expect(io.report).toHaveBeenCalledWith({
    title: "That didn't go through",
    detail: "The agent couldn't stop this turn. Try again in a moment.",
    raw: "",
  });
});
