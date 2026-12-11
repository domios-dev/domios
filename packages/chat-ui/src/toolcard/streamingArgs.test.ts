import { describe, expect, it } from "vitest";
import { decodeJsonString, scanStreamingArgs, streamingEditLine, type ArgsScan } from "./streamingArgs";

const lineOf = (args: string) => streamingEditLine(args, scanStreamingArgs(args));
const shown = (args: string) => {
  const line = lineOf(args);
  return line ? `${line.mark} ${line.text.trim()}` : null;
};
/** Every prefix of `args`, scanned both from scratch and by resuming the previous prefix's scan in `step`-char appends. */
function streamPrefixes(args: string, step: number, visit: (prefix: string, fresh: string | null, resumed: string | null) => void) {
  let scan: ArgsScan | undefined;
  for (let end = 0; end <= args.length; end = end === args.length ? end + 1 : Math.min(args.length, end + step)) {
    const prefix = args.slice(0, end);
    scan = scanStreamingArgs(prefix, scan);
    const resumed = streamingEditLine(prefix, scan);
    visit(prefix, shown(prefix), resumed ? `${resumed.mark} ${resumed.text.trim()}` : null);
  }
}

describe("streaming tool-call arguments to the newest edited line", () => {
  it("follows a write_file's content as it streams, line by line", () => {
    expect(shown('{"path":"src/a.ts","content":"const a = 1;\\nconst b')).toBe("+ const b");
    expect(shown('{"path":"src/a.ts","content":"const a = 1;\\n')).toBe("+ const a = 1;");
    expect(shown('{"path":"src/a.ts","content":"const a = 1;\\n  ')).toBe("+ const a = 1;");
    expect(shown('{"path":"src/a.ts","content":"const a = 1;"}')).toBe("+ const a = 1;");
    expect(shown('{"content":"x = 1","path":"src/a')).toBe("+ x = 1");
    expect(shown('{"path":"src/a.ts","cont')).toBeNull();
    expect(shown('{"path":"src/a.ts","content":')).toBeNull();
  });

  it("follows edit_file's new text, showing the old text while the new one is still empty", () => {
    expect(shown('{"path":"a.ts","old":"let a = 1;\\nlet b = 2;","new":"')).toBe("- let b = 2;");
    expect(shown('{"path":"a.ts","old":"let a = 1;","new":"let a = 3;\\nlet c')).toBe("+ let c");
    expect(shown('{"path":"a.ts","edits":[{"old":"x","new":"y"},{"old":"p\\nq","new":"r')).toBe("+ r");
    expect(shown('{"path":"a.ts","edits":[{"old":"x","new":"y"},{"old":"p\\nq","new":"')).toBe("- q");
    expect(shown('{"path":"a.ts","edits":[{"old":"x","new":"y"},{"replace_all":true,"old":"')).toBe("+ y");
    expect(shown('{"path":"a.ts","expected":"old body","content":"')).toBe("- old body");
  });

  it("decodes escapes, unicode and CRLF line ends", () => {
    expect(shown('{"content":"say \\"hi\\"\\tnow \\\\ done')).toBe('+ say "hi"\tnow \\ done');
    expect(shown('{"content":"a\\r\\nпривет мир\\r\\n')).toBe("+ привет мир");
    expect(shown('{"content":"\\u043f\\u0440\\u0438 \\ud83d\\ude00 ok')).toBe("+ при 😀 ok");
    expect(shown('{"content":"raw 😀 эмодзи')).toBe("+ raw 😀 эмодзи");
    expect(shown('{"content":"a\\/b\\u00e9')).toBe("+ a/bé");
  });

  it("drops an escape or surrogate pair cut off by the stream instead of showing garbage", () => {
    expect(shown('{"content":"tail\\')).toBe("+ tail");
    expect(shown('{"content":"tail\\u04')).toBe("+ tail");
    expect(shown('{"content":"face \\ud83d')).toBe("+ face");
    expect(shown('{"content":"face \\ud83d\\ude')).toBe("+ face");
    expect(shown('{"content":"line\\nnext\\')).toBe("+ next");
    expect(decodeJsonString(String.raw`a\qb\u00zzc`, 0, 11)).toBe("abc");
  });

  it("resuming the previous scan gives the same line as scanning from scratch at every streamed prefix", () => {
    const body = 'import { x } from "y";\r\n\tconst s = "a\\\\b";\n// привет 😀 \u0007\n\n  return x;\n';
    for (const args of [JSON.stringify({ path: "src/a.ts", content: body }), JSON.stringify({ path: "a", edits: [{ old: body, new: `${body}!` }] })]) {
      for (const step of [1, 3, 7, 64]) {
        let final: string | null = null;
        streamPrefixes(args, step, (_prefix, fresh, resumed) => { expect(resumed).toBe(fresh); final = fresh; });
        expect(final).toBe(args.includes("edits") ? "+ !" : "+ return x;");
      }
    }
  });

  it("rescans when the text no longer extends what the previous scan saw", () => {
    const first = scanStreamingArgs('{"content":"one\\ntwo');
    const replaced = '{"path":"b","content":"three';
    expect(streamingEditLine(replaced, scanStreamingArgs(replaced, first))?.text).toBe("three");
  });

  it("decodes only the tail of a long value and marks a line that began before it", () => {
    const longLine = "x".repeat(20_000) + "END";
    const line = lineOf(`{"content":"head\\n${longLine}`);
    expect(line?.clipped).toBe(true);
    expect(line?.text.endsWith("END")).toBe(true);
    expect(line!.text.length).toBeLessThanOrEqual(4096);
    const many = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join("\\n");
    expect(lineOf(`{"content":"${many}`)).toEqual({ mark: "+", text: "line 4999", clipped: false });
  });

  it("never splits an escape when the tail window lands on one", () => {
    for (let pad = 0; pad < 8; pad++) {
      const value = "y".repeat(pad) + "\\u00e9\\\\".repeat(1200) + "\\ud83d\\ude00Z";
      const line = lineOf(`{"content":"${value}`);
      expect(line?.clipped).toBe(true);
      expect(line?.text).toMatch(/^\\?(é\\)+😀Z$/u);
    }
  });

  it("returns null for anything that is not a streaming JSON object, and never throws", () => {
    for (const bad of ["", "Edit", "write_file a.ts", "[1,2]", '"content"', '{"content": "x"}}', '{"a": }}', '{"a" 1 "content":"x', '{{"content":"x"', '{"a":[}', "}{"]) {
      expect(lineOf(bad)).toBeNull();
    }
    expect(lineOf('{"path":"a","other":"x\\ny')).toBeNull();
    expect(lineOf('{"lines":["content","x"]')).toBeNull();
    expect(lineOf('{"meta":{"constructor":"x"}')).toBeNull();
    let seed = 7;
    const alphabet = '{}[]":,\\u0n 1tx\r\nñ😀';
    const chars = Array.from(alphabet);
    for (let n = 0; n < 2000; n++) {
      let text = '{"content":"';
      for (let k = 0; k < 40; k++) { seed = (seed * 1103515245 + 12345) % 2147483648; text += chars[seed % chars.length]; }
      expect(() => lineOf(text)).not.toThrow();
    }
  });
});
