import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vitest";
import { MessageBubble } from "./MessageBubble";

type Props = React.ComponentProps<typeof MessageBubble>;

async function shown(message: Props["message"], origin?: Props["origin"]) {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
  const host = document.createElement("div");
  const root = createRoot(host);
  await act(async () => root.render(<MessageBubble showTimestamp={false} message={message} origin={origin} />));
  const text = host.textContent ?? "";
  const output = host.querySelector('[aria-label="Command output"]')?.textContent?.trim();
  await act(async () => root.unmount());
  return { text, output };
}

it("names a typed command once", async () => {
  const { text } = await shown({ id: "c", type: "user", content: "" }, { kind: "command", commands: [{ name: "/cost" }] });
  expect(text.split("/cost")).toHaveLength(2);
});

it.each<[string, Props["message"], Props["origin"]]>([
  ["recorded as the person's row", { id: "u", type: "user", content: "" }, { kind: "command", commands: [{ name: "local-command-stdout", stdout: "Compacted" }] }],
  ["recorded as a system row", { id: "s", type: "local_command", tagName: "local-command-stdout", content: "Compacted" }, undefined],
])("shows what a command printed without its tag name, %s", async (_, message, origin) => {
  const { text, output } = await shown(message, origin);
  expect(output).toBe("Compacted");
  expect(text).not.toContain("local-command-stdout");
});
