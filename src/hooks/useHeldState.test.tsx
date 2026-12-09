// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { useHeldState } from "./useHeldState";

it("a repeated value renders nothing; a changed value renders once", async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const root = createRoot(document.createElement("div"));
  let renders = 0;
  let view!: ReturnType<typeof useHeldState<string | null>>;
  function Consumer() { renders++; view = useHeldState<string | null>(null); return null; }
  await act(async () => root.render(<Consumer />));
  const set = view[1];
  await act(async () => { set(null); set(null); });
  expect(renders).toBe(1);
  await act(async () => { set("a"); });
  expect([renders, view[0]]).toEqual([2, "a"]);
  await act(async () => { set("a"); set(null); });
  expect([renders, view[0], view[1]]).toEqual([3, null, set]);
  await act(async () => root.unmount());
});
