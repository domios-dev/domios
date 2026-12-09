import { describe, expect, it } from "vitest";
import { createVisiblePlanRefs, type VisiblePlanRef } from "./visiblePlanRefs";

const ref = (planId: string): VisiblePlanRef => ({ planId, targetKind: "plan" });

describe("visible plan references", () => {
  it("scans a message once per content, rescans only a row whose content grew, and skips tool and system rows", () => {
    const scans: string[] = [];
    const read = createVisiblePlanRefs((text) => { scans.push(text); return text.includes("pl_a") ? [ref("pl_a")] : []; });
    const first = { msg: { type: "assistant", content: "see pl_a" } };
    const streaming = { msg: { type: "assistant", content: "draft" } };
    const tool = { msg: { type: "tool_result", content: "pl_tool" } };
    expect(read([first, streaming, tool])).toEqual([ref("pl_a")]);
    streaming.msg.content = "draft and more";
    read([first, streaming, tool]);
    expect(scans).toEqual(["see pl_a", "draft", "draft and more"]);
  });

  it("keeps the list's identity while the references stay the same, so resolvers and rows stay still", () => {
    const read = createVisiblePlanRefs((text) => text.split(" ").filter((word) => word.startsWith("pl_")).map(ref));
    const before = read([{ msg: { type: "assistant", content: "pl_a" } }]);
    const same = read([{ msg: { type: "assistant", content: "pl_a again" } }, { msg: { type: "user", content: "no plan" } }]);
    const changed = read([{ msg: { type: "assistant", content: "pl_a pl_b" } }]);
    expect(same).toBe(before);
    expect(changed).toEqual([ref("pl_a"), ref("pl_b")]);
  });
});
