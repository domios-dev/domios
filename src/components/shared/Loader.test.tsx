import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { Loader } from "./Loader";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

async function render(node: React.ReactNode) {
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(node));
  return { host, close: () => act(async () => root.unmount()) };
}

it("exposes the conversation loading status and its supporting detail", async () => {
  const view = await render(<Loader label="Loading the conversation" detail="Reading history" data-testid="loader" />);
  try {
    const status = view.host.querySelector('[role=status][aria-label="Loading the conversation"]')!;
    expect(status.textContent).toContain("Reading history");
  } finally { await view.close(); }
});

it("renders accessible status immediately when deferred mode is disabled", async () => {
  const view = await render(<><Loader label="Starting Domios" variant="fullscreen" deferred={false} data-testid="boot" />
    <Loader label="Loading transcript" variant="compact" /></>);
  try {
    expect(view.host.querySelector('[data-testid="boot"] [role="status"][aria-label="Starting Domios"]')).not.toBeNull();
    expect(view.host.querySelector('[role="status"][aria-label="Loading transcript"]')).not.toBeNull();
  } finally { await view.close(); }
});
