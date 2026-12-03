import { act, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { connectNoticeToasts } from "../../lib/notices";
import type { Notification } from "../../lib/types";
import { NotificationToastContainer } from "../Notifications/NotificationToast";
import { BROWSER_SURFACE_CHROME } from "./browserChrome";
import { resolveToolbar } from "./surfaceChromeModel";
import { SurfaceToolbar } from "./SurfaceToolbar";
import { useSurfaceNotices } from "./useSurfaceNotices";
import type { SurfaceNotice } from "./surfaceStreamTransport";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Harness({ notice, need }: { notice: SurfaceNotice | null; need: string | null }) {
  const [toasts, setToasts] = useState<Notification[]>([]);
  useEffect(() => connectNoticeToasts((toast) => setToasts((current) => [...current.filter((item) => item.id !== toast.id), { ...toast, timestamp: 1, read: false }])), []);
  useSurfaceNotices(notice, need, "surface");
  return <NotificationToastContainer toasts={toasts} onDismiss={(id) => setToasts((current) => current.filter((item) => item.id !== id))} />;
}

it("renders browser notices and attention requests in the shared stack with dismissal", async () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const notice: SurfaceNotice = { text: "opaque browser result", tone: "error" };
  try {
    await act(async () => root.render(<Harness notice={notice} need="opaque attention" />));
    expect(host.querySelectorAll('[data-testid="notification-toast"]')).toHaveLength(2);
    expect(host.textContent).toContain(notice.text);
    expect(host.textContent).not.toContain("Something went wrong");
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Show notification: Browser notice"]')!.click());
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain(notice.text);
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="Close expanded notification"]')!.click());
    expect(host.querySelector('[data-testid="surface-notice"]')).toBeNull();
    await act(async () => { for (const button of host.querySelectorAll<HTMLButtonElement>('button[aria-label="Dismiss"]')) button.click(); });
    await act(async () => root.render(<Harness notice={notice} need="opaque attention" />));
    expect(host.querySelector('[data-testid="notification-toast"]')).toBeNull();
  } finally { await act(async () => root.unmount()); host.remove(); }
});

it("positions browser toasts below the visible SurfaceToolbar and ignores inert hidden tabs", async () => {
  const host = document.createElement("div"); document.body.append(host); const root = createRoot(host);
  const rect = (left: number, top: number, width: number, height: number) =>
    ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) }) as DOMRect;
  const items = resolveToolbar(BROWSER_SURFACE_CHROME, { interactive: false, picking: false, state: { owner: "Jev", url: "https://a.test/" } });
  const noop = () => undefined;
  function Layout({ showToolbar }: { showToolbar: boolean }) {
    return (
      <>
        <div data-testid="title" data-toast-obstacle />
        <div inert>
          <div data-testid="hidden-bar" data-toast-obstacle />
        </div>
        {showToolbar && <SurfaceToolbar label="Jev's Browser" items={items} onButton={noop} onToggle={noop} onSubmit={noop} onSelect={noop} />}
        <Harness notice={{ text: "opaque failure", tone: "error" }} need={null} />
      </>
    );
  }
  try {
    await act(async () => root.render(<Layout showToolbar={false} />));
    const title = host.querySelector<HTMLElement>('[data-testid="title"]')!;
    const hiddenBar = host.querySelector<HTMLElement>('[data-testid="hidden-bar"]')!;
    const toastHost = host.querySelector<HTMLElement>('[data-testid="toast-host"]')!;
    title.getBoundingClientRect = () => rect(0, 0, 1200, 32);
    hiddenBar.getBoundingClientRect = () => rect(240, 32, 960, 200);
    toastHost.getBoundingClientRect = () => rect(780, 38, 420, 40);
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(toastHost.style.top).toBe("38px");

    await act(async () => root.render(<Layout showToolbar />));
    const toolbar = host.querySelector<HTMLElement>('[role="toolbar"]')!;
    expect(toolbar.hasAttribute("data-toast-obstacle")).toBe(true);
    toolbar.getBoundingClientRect = () => rect(240, 64, 960, 40);
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(toastHost.style.top).toBe("110px");
  } finally { await act(async () => root.unmount()); host.remove(); }
});
