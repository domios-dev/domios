import { describe, expect, it } from "vitest";
import type { ProviderDescriptor } from "../../lib/types";
import { addCapsule, capsuleToken, EMPTY_CAPSULES } from "./composerCapsules";
import {
  extractAttachableDraftText,
  isComposerDraftOverLimit,
  measureComposerDraftBytes,
  resolveProviderMaxMessageBytes,
  utf8ByteLength,
} from "./composerMessageLimit";

function descriptor(overrides: Partial<ProviderDescriptor> = {}): ProviderDescriptor {
  return {
    schema_version: 28,
    id: "opaque-provider",
    display_name: "Opaque",
    transport: "chat_backend",
    system_prompt_delivery: "session_config",
    available_models: [],
    settings_schema: [],
    notifications_schema: [],
    supports_lazy_skills: false,
    has_hooks: false,
    ...overrides,
  };
}

describe("composerMessageLimit", () => {
  it("resolves launch-profile limit over runtime default over provider default, ignoring absent or zero limits", () => {
    expect(resolveProviderMaxMessageBytes(undefined, null)).toBeNull();
    expect(resolveProviderMaxMessageBytes(descriptor(), null)).toBeNull();
    expect(resolveProviderMaxMessageBytes(descriptor({ max_message_bytes: 0 }), null)).toBeNull();
    expect(resolveProviderMaxMessageBytes(descriptor({ max_message_bytes: 500 }), null)).toBe(500);
    expect(resolveProviderMaxMessageBytes(descriptor({
      max_message_bytes: 500,
      agent_runtime: { maxMessageBytes: 400 },
    }), null)).toBe(400);
    expect(resolveProviderMaxMessageBytes(descriptor({
      max_message_bytes: 500,
      agent_runtime: {
        maxMessageBytes: 400,
        launchProfiles: {
          "profile-a": { binary: "bin", args: [], maxMessageBytes: 180_000 },
          "profile-b": { binary: "bin", args: [] },
        },
      },
    }), "profile-a")).toBe(180_000);
    expect(resolveProviderMaxMessageBytes(descriptor({
      max_message_bytes: 500,
      agent_runtime: {
        maxMessageBytes: 400,
        launchProfiles: {
          "profile-a": { binary: "bin", args: [], maxMessageBytes: 180_000 },
          "profile-b": { binary: "bin", args: [] },
        },
      },
    }), "profile-b")).toBe(400);
  });

  it("counts UTF-8 bytes including serialized capsules, reply markers, and attachments", () => {
    expect(utf8ByteLength("€€")).toBe(6);
    const added = addCapsule(EMPTY_CAPSULES, { kind: "text", path: "/tmp/note.txt", lines: 3 }, "");
    const token = capsuleToken(added.capsule.label);
    const bytes = measureComposerDraftBytes({
      text: `hi ${token}`,
      capsules: added.registry,
      attachments: ["/tmp/extra.log"],
      reply: { label: "Agent", excerpt: "quoted", ref: "r1", path: "/tmp/q.txt" },
      keepReplyInline: false,
    });
    expect(bytes).toBeGreaterThan(100);
    expect(isComposerDraftOverLimit({
      text: `hi ${token}`,
      capsules: added.registry,
      attachments: ["/tmp/extra.log"],
      reply: { label: "Agent", excerpt: "quoted", ref: "r1", path: "/tmp/q.txt" },
      keepReplyInline: false,
    }, bytes)).toBe(false);
    expect(isComposerDraftOverLimit({
      text: `hi ${token}`,
      capsules: added.registry,
      attachments: ["/tmp/extra.log"],
      reply: { label: "Agent", excerpt: "quoted", ref: "r1", path: "/tmp/q.txt" },
      keepReplyInline: false,
    }, bytes - 1)).toBe(true);
    expect(isComposerDraftOverLimit({
      text: "x".repeat(500_000),
      capsules: EMPTY_CAPSULES,
      attachments: [],
      reply: null,
    }, null)).toBe(false);
  });

  it("extracts attachable prose while preserving existing capsule tokens", () => {
    expect(extractAttachableDraftText("   ", "   ")).toBeNull();
    const plain = extractAttachableDraftText("line 1\nline 2", "line 1\nline 2")!;
    expect(plain.prose).toBe("line 1\nline 2");
    expect(plain.replacementWithToken("[TEXT]")).toBe("[TEXT]");

    const imgToken = capsuleToken("image1");
    const mixed = extractAttachableDraftText(`${imgToken} long body`, `${imgToken} long body`)!;
    expect(mixed.prose).toBe("long body");
    expect(mixed.replacementWithToken("[TEXT]")).toBe(`${imgToken} [TEXT]`);

    expect(extractAttachableDraftText(imgToken, imgToken)).toBeNull();
  });
});
