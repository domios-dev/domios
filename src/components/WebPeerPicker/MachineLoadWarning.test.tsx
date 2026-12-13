import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MachineLoad } from "./machineLoadModel";

const backend = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("../../lib/bridge", () => ({ invoke: backend.invoke }));
import { MachineLoadWarning } from "./MachineLoadWarning";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const GB = 1024 ** 3;
const fine: MachineLoad = {
  state: "ok", cpu_percent: 12, memory_available_bytes: 14 * GB, memory_total_bytes: 31 * GB,
  disk_free_bytes: 200 * GB, disk_total_bytes: 1000 * GB,
};
let host: HTMLDivElement;
let root: Root;
let visibility: DocumentVisibilityState;

beforeEach(() => {
  vi.useFakeTimers();
  visibility = "visible";
  vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
  backend.invoke.mockReset().mockResolvedValue(fine);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const render = () => act(async () => root.render(<MachineLoadWarning peerId="peer-1" machine="ROG" />));
const nextRead = () => act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
const warning = () => host.querySelector('[role="status"]');

it.each<[Partial<MachineLoad>, string]>([
  [{ state: "low_memory", memory_available_bytes: 2 * GB }, "2.0 GB"],
  [{ state: "low_disk", disk_free_bytes: 14 * GB }, "14.0 GB"],
  [{ state: "overloaded", cpu_percent: 96.6 }, "97%"],
])("names the machine and the number for %o, then clears itself", async (pressure, number) => {
  await render();
  expect(warning()).toBeNull();
  backend.invoke.mockResolvedValue({ ...fine, ...pressure });
  await nextRead();
  expect(warning()?.textContent).toContain(number);
  expect(warning()?.getAttribute("aria-label")).toContain("ROG");
  backend.invoke.mockResolvedValue(fine);
  await nextRead();
  expect(warning()).toBeNull();
  expect(backend.invoke).toHaveBeenLastCalledWith("machine_load", { peerId: "peer-1" });
});

it("shows nothing when the machine stops answering or never measured the value", async () => {
  backend.invoke.mockResolvedValue({ ...fine, state: "low_disk", disk_free_bytes: 14 * GB });
  await render();
  expect(warning()).not.toBeNull();
  backend.invoke.mockRejectedValue(new Error("404"));
  await nextRead();
  expect(warning()).toBeNull();
  backend.invoke.mockResolvedValue({ ...fine, state: "overloaded", cpu_percent: null });
  await nextRead();
  expect(warning()).toBeNull();
});

it("stops reading while the window is hidden and reads at once when it returns", async () => {
  await render();
  visibility = "hidden";
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await nextRead();
  expect(backend.invoke).toHaveBeenCalledTimes(1);
  visibility = "visible";
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(backend.invoke).toHaveBeenCalledTimes(2);
});
