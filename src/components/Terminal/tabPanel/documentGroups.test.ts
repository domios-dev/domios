import { describe, expect, it } from "vitest";
import type { ChatDocument } from "../chatDocuments";
import {
  availableDocumentFilters,
  classifyDocumentPath,
  documentCategory,
  groupDocuments,
  stripUuidPrefix,
} from "./documentGroups";

function doc(path: string, kind: ChatDocument["kind"] = "document", extra: Partial<ChatDocument> = {}): ChatDocument {
  const name = extra.name ?? path.replaceAll("\\", "/").split("/").pop() ?? path;
  return { path, kind, name, shownAt: null, ...extra };
}

describe("stripUuidPrefix", () => {
  it("strips 32-hex and hyphenated UUID prefixes while keeping ordinary names intact", () => {
    expect(stripUuidPrefix("0d1d1cd0e36c4d7db6a41baa43af001e-image.png")).toBe("image.png");
    expect(stripUuidPrefix("0d1d1cd0-e36c-4d7d-b6a4-1baa43af001e_report.csv")).toBe("report.csv");
    expect(stripUuidPrefix("screenshot-2026.png")).toBe("screenshot-2026.png");
    expect(stripUuidPrefix("ab12-pasted-image-1.png")).toBe("ab12-pasted-image-1.png");
  });
});

describe("classifyDocumentPath", () => {
  it("routes workspace files, agent pads, and chat attachments to their expected groups", () => {
    expect(classifyDocumentPath("C:\\Developer\\repo\\src\\app.ts")).toEqual({ group: "project", relativePath: null });
    expect(classifyDocumentPath("C:\\Users\\User\\.domios\\runtime\\agent-pads\\4c25e56b\\charts\\q1.csv")).toEqual({
      group: "pad",
      relativePath: "charts/q1.csv",
    });
    expect(classifyDocumentPath("/home/dev/.domios-dev/runtime/agent-pads/tab1/inbox/shot.png")).toEqual({
      group: "attachments",
      relativePath: "shot.png",
    });
    expect(classifyDocumentPath("C:\\Users\\User\\AppData\\Local\\Temp\\codeterm-chat\\0d1d1cd0e36c4d7db6a41baa43af001e-image.png")).toEqual({
      group: "attachments",
      relativePath: "0d1d1cd0e36c4d7db6a41baa43af001e-image.png",
    });
    expect(classifyDocumentPath("/var/uploads/photo.png")).toEqual({
      group: "attachments",
      relativePath: "photo.png",
    });
  });
});

describe("documentCategory & availableDocumentFilters", () => {
  it("categorizes tabular files, media, images, docs, and canvases and omits empty filter chips", () => {
    const docs: ChatDocument[] = [
      doc("/work/metrics.csv", "document"),
      doc("/work/sheet.xlsx", "document"),
      doc("/work/readme.md", "document"),
      doc("/work/shot.png", "image"),
      doc("/work/hero.glb", "model3d"),
      doc("/work/clip.mp4", "video"),
      doc("/work/voice.wav", "audio"),
      doc("/work/diff.png", "compare"),
      doc("/work/board.canvas.json", "canvas"),
    ];

    expect(docs.map(documentCategory)).toEqual([
      "tables",
      "tables",
      "docs",
      "images",
      "media",
      "media",
      "media",
      "images",
      "canvas",
    ]);

    const filters = availableDocumentFilters([docs[0], docs[2], docs[3]]);
    expect(filters).toEqual([
      { id: "all", label: "All", count: 3 },
      { id: "images", label: "Images", count: 1 },
      { id: "tables", label: "Tables", count: 1 },
      { id: "docs", label: "Docs", count: 1 },
    ]);
  });
});

describe("groupDocuments", () => {
  it("partitions documents into Project, Agent Pad, and collapsed Chat Attachments with deduplicated labels", () => {
    const docs: ChatDocument[] = [
      doc("C:/Users/User/project/src/data.csv", "document"),
      doc("C:/Users/User/.domios/runtime/agent-pads/4c25e56b/notes/summary.md", "document"),
      doc("C:/Users/User/AppData/Local/Temp/codeterm-chat/0d1d1cd0e36c4d7db6a41baa43af001e-image.png", "image"),
      doc("C:/Users/User/AppData/Local/Temp/codeterm-chat/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-image.png", "image"),
      doc("C:/Users/User/AppData/Local/Temp/codeterm-chat/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-diagram.png", "image"),
    ];

    const sections = groupDocuments(docs, {
      cwd: "C:/Users/User/project",
      home: "C:/Users/User",
    });

    expect(sections.map((section) => ({
      id: section.id,
      label: section.label,
      defaultCollapsed: section.defaultCollapsed,
      paths: section.items.map((item) => item.treePath),
    }))).toEqual([
      { id: "project", label: "Project", defaultCollapsed: false, paths: ["src/data.csv"] },
      { id: "pad", label: "Agent Pad", defaultCollapsed: false, paths: ["notes/summary.md"] },
      {
        id: "attachments",
        label: "Chat Attachments",
        defaultCollapsed: true,
        paths: ["image.png · #1", "image.png · #2", "diagram.png"],
      },
    ]);

    const tablesOnly = groupDocuments(docs, {
      cwd: "C:/Users/User/project",
      home: "C:/Users/User",
      filter: "tables",
    });
    expect(tablesOnly.map((section) => section.id)).toEqual(["project"]);
    expect(tablesOnly[0].items.map((item) => item.document.path)).toEqual(["C:/Users/User/project/src/data.csv"]);
  });
});
