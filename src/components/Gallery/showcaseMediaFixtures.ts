import type { CanvasFilePort, LocalArtifactKind, LocalPreviewFile } from "@codeterm/chat-ui";

export const SHOWCASE_PATHS = {
  imageSingle: "/showcase/media/lighting-study.png",
  imageGallery: [
    "/showcase/media/architecture-overview.png",
    "/showcase/media/mesh-topology.png",
    "/showcase/media/render-shaded.png",
  ] as const,
  compareBefore: "/showcase/media/render-wireframe.png",
  compareAfter: "/showcase/media/render-shaded.png",
  audioWarm: "/showcase/media/voice-warm-chord.wav",
  audioBright: "/showcase/media/voice-bright-arp.wav",
  videoTurntable: "/showcase/media/turntable-loop.mp4",
  videoPoster: "/showcase/media/turntable-poster.png",
  modelCrystal: "/showcase/media/crystal-rig.glb",
  modelPoster: "/showcase/media/crystal-poster.png",
  canvasBoard: "/showcase/boards/media-review.canvas.json",
  docRelease: "/showcase/docs/release-notes.md",
  docMetricsCsv: "/showcase/docs/render-benchmarks.csv",
  pageHtml: "/showcase/pages/telemetry-overview.html",
  userScreenshot: "/showcase/attachments/viewport-diff.png",
  userSpecFile: "/showcase/attachments/render-pipeline.toml",
  userVoiceNote: "/showcase/attachments/review-note.wav",
} as const;

const FALLBACK_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

// Compact 2.5s 160x96 H.264 Baseline yuv420p MP4 (+faststart) animated wave clip.
const SHOWCASE_MP4_BASE64 = [
  "AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAOHbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAACcQAAQAAAQAAAAAAAAAAAA",
  "AAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAArJ0cmFrAAAAXHRraGQA",
  "AAADAAAAAAAAAAAAAAABAAAAAAAACcQAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAKAAAABgAA",
  "AAAAAkZWR0cwAAABxlbHN0AAAAAAAAAAEAAAnEAAAAAAABAAAAAAIqbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAZABVxAAAAAAALWhk",
  "bHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAAB1W1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZW",
  "YAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAZVzdGJsAAAAuXN0c2QAAAAAAAAAAQAAAKlhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAKAAYABI",
  "AAAASAAAAAAAAAABFUxhdmM2MS4xOS4xMDEgbGlieDI2NAAAAAAAAAAAAAAAGP//AAAAL2F2Y0MBQsAe/+EAF2dCwB7ZAo2wEQAAAwABAAADAB",
  "QPFi5IAQAFaMuApLIAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAABBOQAAAAAAAAAYc3R0cwAAAAAAAAABAAAAGQAABAAAAAAUc3RzcwAA",
  "AAAAAAABAAAAAQAAABxzdHNjAAAAAAAAAAEAAAABAAAAGQAAAAEAAAB4c3RzegAAAAAAAAAAAAAAGQAAA4AAAACMAAAApgAAALgAAAC3AAAAuw",
  "AAALYAAACwAAAAvgAAALUAAACxAAAAxAAAALMAAACoAAAAqQAAAKgAAADAAAAAvgAAALYAAADNAAAAuAAAALsAAAC8AAAAswAAAKkAAAAUc3Rj",
  "bwAAAAAAAAABAAADtwAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbw",
  "AAABxkYXRhAAAAAQAAAABMYXZmNjEuNy4xMDAAAAAIZnJlZQAAFGptZGF0AAACcQYF//9t3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2",
  "NCByMzIwNCAzNzM2OTdiIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW",
  "4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTAgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MToweDExMSBtZT1oZXggc3Vi",
  "bWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MC",
  "BjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTMgbG9va2FoZWFkX3RocmVhZHM9",
  "MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPT",
  "AgYmZyYW1lcz0wIHdlaWdodHA9MCBrZXlpbnQ9MjUwIGtleWludF9taW49MTAgc2NlbmVjdXQ9NDAgaW50cmFfcmVmcmVzaD0wIHJjX2xvb2th",
  "aGVhZD00MCByYz1jcmYgbWJ0cmVlPTEgY3JmPTM2LjAgcWNvbXA9MC42MCBxcG1pbj0wIHFwbWF4PTY5IHFwc3RlcD00IGlwX3JhdGlvPTEuND",
  "AgYXE9MToxLjAwAIAAAAEHZYiEXEYRIAVYIgSBYM+J+I0zykwqHz4geCBjGfBkNBxgz4MmgHYwBnxA/IwGL2jId9vzqJ8F5p0QSH0aZsDyAbIF",
  "BiIkJJcUxzOS4wdEkiv0SS5lxJMN15yWgWY7Ekx/lJiSZVTYMgbKILAzkqOx85C9RO4LysSSPKCz5yS8aGOxJLj/OrkSJ3IhuckK1GMbRsO4SE",
  "g1ESSPKdyJ5pZyWgX8STH+JJcj4jBrM0Yo5LjFc5KjFGiSY7ppgaIEyBIMSNCSRcXecnecnUSTKkSTBA0SS4IGiSXHacn6JJmSbBqCZGQIBiSR",
  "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",
].join("");;

function decodeBase64(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Synthesize a clean 16-bit PCM WAV Blob (22.05 kHz mono) with smooth ADSR envelope. */
export function buildWavAudioBytes(mode: "warm-chord" | "bright-arp", durationSec = 2.2): Uint8Array<ArrayBuffer> {
  const sampleRate = 22050;
  const numSamples = Math.floor(sampleRate * durationSec);
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(36, "data");
  view.setUint32(40, dataBytes, true);

  const notes = [523.25, 659.25, 783.99, 1046.5];
  for (let i = 0; i < numSamples; i += 1) {
    const t = i / sampleRate;
    const attack = Math.min(1, t / 0.08);
    const release = Math.min(1, Math.max(0, (durationSec - t) / 0.35));
    const env = attack * release;
    let sample = 0;
    if (mode === "warm-chord") {
      // Warm A-major triad (A4 + C#5 + E5) with gentle harmonic shimmer.
      sample =
        0.42 * Math.sin(2 * Math.PI * 440.0 * t) +
        0.30 * Math.sin(2 * Math.PI * 554.37 * t) +
        0.24 * Math.sin(2 * Math.PI * 659.25 * t) +
        0.08 * Math.sin(2 * Math.PI * 880.0 * t) * Math.exp(-t * 1.4);
    } else {
      // Clean arpeggiated C-major chime sequence.
      const stepDur = durationSec / notes.length;
      const stepIdx = Math.min(notes.length - 1, Math.floor(t / stepDur));
      const localT = t - stepIdx * stepDur;
      const noteEnv = Math.min(1, localT / 0.02) * Math.exp(-localT * 3.8);
      const freq = notes[stepIdx];
      sample =
        0.65 * Math.sin(2 * Math.PI * freq * t) * noteEnv +
        0.22 * Math.sin(2 * Math.PI * freq * 2 * t) * noteEnv +
        0.15 * Math.sin(2 * Math.PI * 261.63 * t) * 0.5;
    }
    const clamped = Math.max(-1, Math.min(1, sample * env * 0.55));
    view.setInt16(44 + i * 2, Math.round(clamped * 32767), true);
  }
  return new Uint8Array(buffer);
}

/** Build a valid self-contained binary glTF 2.0 (.glb) crystal with 2 NLA clips: Spin_Idle & Bounce_Pulse. */
export function buildCrystalGlbBytes(): Uint8Array<ArrayBuffer> {
  // 12-facet hexagonal bipyramid crystal (6 top triangles + 6 bottom triangles = 36 vertices).
  const sides = 6;
  const radius = 0.85;
  const halfHeight = 1.15;
  const ring: [number, number, number][] = [];
  for (let i = 0; i < sides; i += 1) {
    const a = (i / sides) * Math.PI * 2;
    ring.push([Math.cos(a) * radius, 0, Math.sin(a) * radius]);
  }
  const top: [number, number, number] = [0, halfHeight, 0];
  const bot: [number, number, number] = [0, -halfHeight, 0];

  const palette: [number, number, number][] = [
    [0.24, 0.78, 0.98],
    [0.39, 0.55, 0.98],
    [0.64, 0.44, 0.98],
    [0.22, 0.86, 0.78],
    [0.34, 0.68, 0.98],
    [0.82, 0.46, 0.94],
  ];

  const posList: number[] = [];
  const normList: number[] = [];
  const colList: number[] = [];

  const pushTri = (
    a: [number, number, number],
    b: [number, number, number],
    c: [number, number, number],
    color: [number, number, number],
  ) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    for (const v of [a, b, c]) {
      posList.push(v[0], v[1], v[2]);
      normList.push(nx, ny, nz);
      colList.push(color[0], color[1], color[2]);
    }
  };

  for (let i = 0; i < sides; i += 1) {
    const curr = ring[i];
    const next = ring[(i + 1) % sides];
    const topColor = palette[i % palette.length];
    const botColor: [number, number, number] = [topColor[0] * 0.72, topColor[1] * 0.78, Math.min(1, topColor[2] * 1.05)];
    // CCW winding outward from crystal center.
    pushTri(top, next, curr, topColor);
    pushTri(bot, curr, next, botColor);
  }

  const positions = new Float32Array(posList);
  const normals = new Float32Array(normList);
  const colors = new Float32Array(colList);

  const posMin = [Infinity, Infinity, Infinity];
  const posMax = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k += 1) {
      if (positions[i + k] < posMin[k]) posMin[k] = positions[i + k];
      if (positions[i + k] > posMax[k]) posMax[k] = positions[i + k];
    }
  }

  // Clip 0: Spin_Idle (4s continuous Y rotation, 5 keyframes).
  const spinTimes = new Float32Array([0, 1, 2, 3, 4]);
  const s45 = Math.SQRT1_2;
  const spinQuats = new Float32Array([
    0, 0, 0, 1,
    0, s45, 0, s45,
    0, 1, 0, 0,
    0, s45, 0, -s45,
    0, 0, 0, -1,
  ]);

  // Clip 1: Bounce_Pulse (2s bounce + rhythmic scale pulse, 5 keyframes).
  const bounceTimes = new Float32Array([0, 0.5, 1.0, 1.5, 2.0]);
  const bounceTrans = new Float32Array([
    0, 0.0, 0,
    0, 0.38, 0,
    0, 0.0, 0,
    0, -0.14, 0,
    0, 0.0, 0,
  ]);
  const bounceScale = new Float32Array([
    1.0, 1.0, 1.0,
    1.12, 0.92, 1.12,
    0.94, 1.12, 0.94,
    1.08, 0.95, 1.08,
    1.0, 1.0, 1.0,
  ]);

  const arrays = [positions, normals, colors, spinTimes, spinQuats, bounceTimes, bounceTrans, bounceScale];
  const bufferViews: { buffer: number; byteOffset: number; byteLength: number; target?: number }[] = [];
  let binLength = 0;
  for (let idx = 0; idx < arrays.length; idx += 1) {
    const arr = arrays[idx];
    const view: { buffer: number; byteOffset: number; byteLength: number; target?: number } = {
      buffer: 0,
      byteOffset: binLength,
      byteLength: arr.byteLength,
    };
    if (idx < 3) view.target = 34962; // ARRAY_BUFFER
    bufferViews.push(view);
    binLength += arr.byteLength;
  }

  const binPaddedLen = Math.ceil(binLength / 4) * 4;
  const binBuf = new Uint8Array(binPaddedLen);
  for (let idx = 0; idx < arrays.length; idx += 1) {
    const src = new Uint8Array(arrays[idx].buffer, arrays[idx].byteOffset, arrays[idx].byteLength);
    binBuf.set(src, bufferViews[idx].byteOffset);
  }

  const vertexCount = positions.length / 3;
  const gltf = {
    asset: { version: "2.0", generator: "Domios ChatShowcase" },
    scene: 0,
    scenes: [{ name: "ShowcaseScene", nodes: [0] }],
    nodes: [{ name: "CrystalRig", mesh: 0 }],
    materials: [
      {
        name: "CrystalPBR",
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          metallicFactor: 0.28,
          roughnessFactor: 0.24,
        },
        emissiveFactor: [0.04, 0.07, 0.12],
      },
    ],
    meshes: [
      {
        name: "FacetedCrystal",
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, COLOR_0: 2 },
            material: 0,
          },
        ],
      },
    ],
    animations: [
      {
        name: "Spin_Idle",
        samplers: [{ input: 3, output: 4, interpolation: "LINEAR" }],
        channels: [{ sampler: 0, target: { node: 0, path: "rotation" } }],
      },
      {
        name: "Bounce_Pulse",
        samplers: [
          { input: 5, output: 6, interpolation: "LINEAR" },
          { input: 5, output: 7, interpolation: "LINEAR" },
        ],
        channels: [
          { sampler: 0, target: { node: 0, path: "translation" } },
          { sampler: 1, target: { node: 0, path: "scale" } },
        ],
      },
    ],
    buffers: [{ byteLength: binLength }],
    bufferViews,
    accessors: [
      { bufferView: 0, componentType: 5126, count: vertexCount, type: "VEC3", min: posMin, max: posMax },
      { bufferView: 1, componentType: 5126, count: vertexCount, type: "VEC3" },
      { bufferView: 2, componentType: 5126, count: vertexCount, type: "VEC3" },
      { bufferView: 3, componentType: 5126, count: 5, type: "SCALAR", min: [0], max: [4] },
      { bufferView: 4, componentType: 5126, count: 5, type: "VEC4" },
      { bufferView: 5, componentType: 5126, count: 5, type: "SCALAR", min: [0], max: [2] },
      { bufferView: 6, componentType: 5126, count: 5, type: "VEC3" },
      { bufferView: 7, componentType: 5126, count: 5, type: "VEC3" },
    ],
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPaddedLen = Math.ceil(jsonBytes.length / 4) * 4;
  const totalBytes = 12 + 8 + jsonPaddedLen + 8 + binPaddedLen;

  const glb = new ArrayBuffer(totalBytes);
  const view = new DataView(glb);
  const out = new Uint8Array(glb);

  // GLB Header
  view.setUint32(0, 0x46546c67, true); // "glTF"
  view.setUint32(4, 2, true);
  view.setUint32(8, totalBytes, true);

  // Chunk 0: JSON
  view.setUint32(12, jsonPaddedLen, true);
  view.setUint32(16, 0x4e4f534a, true); // "JSON"
  out.set(jsonBytes, 20);
  for (let i = jsonBytes.length; i < jsonPaddedLen; i += 1) out[20 + i] = 0x20;

  // Chunk 1: BIN
  const binHeaderOffset = 20 + jsonPaddedLen;
  view.setUint32(binHeaderOffset, binPaddedLen, true);
  view.setUint32(binHeaderOffset + 4, 0x004e4942, true); // "BIN\0"
  out.set(binBuf, binHeaderOffset + 8);

  return out;
}

type SceneId =
  | "before"
  | "after"
  | "lighting"
  | "architecture"
  | "topology"
  | "video-poster"
  | "model-poster"
  | "screenshot";

function drawShowcaseScene(scene: SceneId): { dataUri: string; blob: Blob } {
  if (typeof document !== "undefined") {
    const canvas = document.createElement("canvas");
    canvas.width = 960;
    canvas.height = 540;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      renderCanvasScene(ctx, canvas.width, canvas.height, scene);
      const dataUri = canvas.toDataURL("image/png");
      const comma = dataUri.indexOf(",");
      if (comma > 0 && dataUri.startsWith("data:image/png;base64,")) {
        const bytes = decodeBase64(dataUri.slice(comma + 1));
        return { dataUri, blob: new Blob([bytes], { type: "image/png" }) };
      }
    }
  }
  const fallbackBytes = decodeBase64(FALLBACK_PNG_BASE64);
  return {
    dataUri: `data:image/png;base64,${FALLBACK_PNG_BASE64}`,
    blob: new Blob([fallbackBytes], { type: "image/png" }),
  };
}

function renderCanvasScene(ctx: CanvasRenderingContext2D, w: number, h: number, scene: SceneId): void {
  if (scene === "before") {
    ctx.fillStyle = "#0b1220";
    ctx.fillRect(0, 0, w, h);
    // Blueprint wireframe grid + scanlines.
    ctx.strokeStyle = "rgba(88, 166, 255, 0.16)";
    ctx.lineWidth = 1;
    for (let x = 0; x < w; x += 32) {
      ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, h); ctx.stroke();
    }
    for (let y = 0; y < h; y += 32) {
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke();
    }
    // Simulated low-sample noise dots.
    ctx.fillStyle = "rgba(148, 163, 184, 0.25)";
    for (let i = 0; i < 420; i += 1) {
      const rx = ((i * 2654435761) >>> 0) % w;
      const ry = ((i * 1597334677) >>> 0) % h;
      ctx.fillRect(rx, ry, 2, 2);
    }
    drawCrystalWireframe(ctx, w / 2, h / 2, 160, "#60a5fa");
    drawHudLabel(ctx, "PASS 01 · WIREFRAME / 4 SPP", "Unlit topology mesh · no GI bounce", "#93c5fd");
    return;
  }

  if (scene === "after") {
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, "#0d1326");
    bg.addColorStop(0.55, "#192144");
    bg.addColorStop(1, "#0b2434");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    const glow = ctx.createRadialGradient(w * 0.5, h * 0.46, 20, w * 0.5, h * 0.46, 290);
    glow.addColorStop(0, "rgba(56, 189, 248, 0.55)");
    glow.addColorStop(0.5, "rgba(139, 92, 246, 0.22)");
    glow.addColorStop(1, "rgba(13, 19, 38, 0)");
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);
    drawCrystalShaded(ctx, w / 2, h / 2, 160);
    drawHudLabel(ctx, "PASS 04 · ACES PBR / 256 SPP", "RoomEnvironment IBL + specular bloom", "#7dd3fc");
    return;
  }

  if (scene === "lighting" || scene === "model-poster") {
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, "#111827");
    bg.addColorStop(1, "#1e1b4b");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    const keyGlow = ctx.createRadialGradient(w * 0.34, h * 0.32, 10, w * 0.34, h * 0.32, 320);
    keyGlow.addColorStop(0, "rgba(251, 191, 36, 0.36)");
    keyGlow.addColorStop(1, "rgba(17, 24, 39, 0)");
    ctx.fillStyle = keyGlow;
    ctx.fillRect(0, 0, w, h);
    drawCrystalShaded(ctx, w * 0.52, h * 0.5, 150);
    drawHudLabel(
      ctx,
      scene === "model-poster" ? "CRYSTAL RIG · GLTF 2.0" : "STUDIO THREE-POINT LIGHTING",
      scene === "model-poster" ? "Click ▶ 3D to mount interactive Three.js viewport" : "Key 2.0 · Fill 0.85 · Rim 1.15 · ACES Filmic",
      "#fde68a",
    );
    return;
  }

  if (scene === "architecture") {
    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, w, h);
    const nodes = [
      { x: 110, y: 170, label: "Daemon HTTP/WS", color: "#38bdf8" },
      { x: 380, y: 170, label: "Chat Core Parser", color: "#a78bfa" },
      { x: 660, y: 170, label: "Chat UI Surface", color: "#34d399" },
      { x: 380, y: 340, label: "Media Lease Port", color: "#fbbf24" },
    ];
    ctx.strokeStyle = "rgba(148, 163, 184, 0.55)";
    ctx.lineWidth = 2.5;
    for (const [a, b] of [[0, 1], [1, 2], [1, 3], [3, 2]]) {
      ctx.beginPath();
      ctx.moveTo(nodes[a].x + 95, nodes[a].y + 32);
      ctx.lineTo(nodes[b].x + 95, nodes[b].y + 32);
      ctx.stroke();
    }
    for (const node of nodes) {
      ctx.fillStyle = "#1e293b";
      ctx.strokeStyle = node.color;
      ctx.lineWidth = 2;
      ctx.fillRect(node.x, node.y, 190, 64);
      ctx.strokeRect(node.x, node.y, 190, 64);
      ctx.fillStyle = "#f8fafc";
      ctx.font = "600 16px system-ui, sans-serif";
      ctx.fillText(node.label, node.x + 18, node.y + 38);
    }
    drawHudLabel(ctx, "ARCHITECTURE OVERVIEW", "Zero-copy media lease + streaming ds-block scanner", "#a5b4fc");
    return;
  }

  if (scene === "topology") {
    ctx.fillStyle = "#09131c";
    ctx.fillRect(0, 0, w, h);
    const cx = w / 2, cy = h / 2;
    const pts = Array.from({ length: 6 }, (_, i) => {
      const a = (i / 6) * Math.PI * 2 - Math.PI / 2;
      return { x: cx + Math.cos(a) * 165, y: cy + Math.sin(a) * 135, name: `Peer ${i + 1}` };
    });
    ctx.strokeStyle = "rgba(45, 212, 191, 0.4)";
    ctx.lineWidth = 2;
    for (const pt of pts) {
      ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(pt.x, pt.y); ctx.stroke();
    }
    ctx.fillStyle = "#0ea5e9";
    ctx.beginPath(); ctx.arc(cx, cy, 26, 0, Math.PI * 2); ctx.fill();
    for (const pt of pts) {
      ctx.fillStyle = "#14b8a6";
      ctx.beginPath(); ctx.arc(pt.x, pt.y, 14, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = "#e2e8f0";
      ctx.font = "500 13px system-ui, sans-serif";
      ctx.fillText(pt.name, pt.x - 20, pt.y + 30);
    }
    drawHudLabel(ctx, "MESH TOPOLOGY", "6 online peers · relay fallback verified", "#5eead4");
    return;
  }

  if (scene === "video-poster") {
    const bg = ctx.createLinearGradient(0, 0, w, h);
    bg.addColorStop(0, "#0f172a");
    bg.addColorStop(0.5, "#1d3557");
    bg.addColorStop(1, "#312e81");
    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);
    // Wave ribbons
    for (let k = 0; k < 4; k += 1) {
      ctx.strokeStyle = `rgba(125, 211, 252, ${0.22 + k * 0.14})`;
      ctx.lineWidth = 3;
      ctx.beginPath();
      for (let x = 0; x <= w; x += 16) {
        const y = h * 0.5 + Math.sin((x / w) * Math.PI * 3 + k * 0.8) * (42 + k * 12);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    drawHudLabel(ctx, "SHADER TURNTABLE · 2.5s H.264", "Click Play or Inspect to scrub clip", "#bae6fd");
    return;
  }

  // screenshot
  ctx.fillStyle = "#11161f";
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "#1c2433";
  ctx.fillRect(48, 60, w - 96, h - 120);
  ctx.strokeStyle = "#334155";
  ctx.lineWidth = 2;
  ctx.strokeRect(48, 60, w - 96, h - 120);
  ctx.fillStyle = "#22c55e";
  ctx.fillRect(72, 110, 320, 26);
  ctx.fillStyle = "#ef4444";
  ctx.fillRect(72, 156, 260, 26);
  ctx.fillStyle = "#38bdf8";
  ctx.fillRect(72, 204, 420, 140);
  drawHudLabel(ctx, "VIEWPORT DIFF ATTACHMENT", "User screenshot · 960×540 PNG", "#86efac");
}

function drawCrystalWireframe(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number, color: string): void {
  const pts = [
    [cx, cy - r],
    [cx - r * 0.78, cy - r * 0.12],
    [cx - r * 0.25, cy + r * 0.14],
    [cx + r * 0.42, cy + r * 0.12],
    [cx + r * 0.78, cy - r * 0.14],
    [cx, cy + r],
  ];
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  const edges = [[0, 1], [0, 2], [0, 3], [0, 4], [1, 2], [2, 3], [3, 4], [4, 1], [5, 1], [5, 2], [5, 3], [5, 4]];
  for (const [a, b] of edges) {
    ctx.beginPath();
    ctx.moveTo(pts[a][0], pts[a][1]);
    ctx.lineTo(pts[b][0], pts[b][1]);
    ctx.stroke();
  }
}

function drawCrystalShaded(ctx: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  const top: [number, number] = [cx, cy - r];
  const bot: [number, number] = [cx, cy + r];
  const p1: [number, number] = [cx - r * 0.78, cy - r * 0.12];
  const p2: [number, number] = [cx - r * 0.22, cy + r * 0.16];
  const p3: [number, number] = [cx + r * 0.44, cy + r * 0.12];
  const p4: [number, number] = [cx + r * 0.78, cy - r * 0.14];

  const facets: { pts: [number, number][]; fill: string }[] = [
    { pts: [top, p1, p2], fill: "#38bdf8" },
    { pts: [top, p2, p3], fill: "#818cf8" },
    { pts: [top, p3, p4], fill: "#c084fc" },
    { pts: [bot, p2, p1], fill: "#0284c7" },
    { pts: [bot, p3, p2], fill: "#4f46e5" },
    { pts: [bot, p4, p3], fill: "#7e22ce" },
  ];
  for (const facet of facets) {
    ctx.beginPath();
    ctx.moveTo(facet.pts[0][0], facet.pts[0][1]);
    ctx.lineTo(facet.pts[1][0], facet.pts[1][1]);
    ctx.lineTo(facet.pts[2][0], facet.pts[2][1]);
    ctx.closePath();
    ctx.fillStyle = facet.fill;
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}

function drawHudLabel(ctx: CanvasRenderingContext2D, title: string, subtitle: string, accent: string): void {
  ctx.fillStyle = "rgba(10, 15, 28, 0.78)";
  ctx.fillRect(28, 24, 460, 68);
  ctx.strokeStyle = "rgba(255,255,255,0.14)";
  ctx.lineWidth = 1;
  ctx.strokeRect(28, 24, 460, 68);
  ctx.fillStyle = accent;
  ctx.font = "700 17px ui-monospace, SFMono-Regular, Menlo, monospace";
  ctx.fillText(title, 44, 52);
  ctx.fillStyle = "#cbd5e1";
  ctx.font = "400 13px system-ui, sans-serif";
  ctx.fillText(subtitle, 44, 75);
}

const RELEASE_NOTES_MD = `# Domios v24 Media & Chat Surface Notes

This local document preview (\`<ds-document />\`) renders Markdown directly through the Domios preview port with **Fullscreen** and **Reload** controls.

## Highlights

- **Auto-collapse at 1100px**: Long assistant responses fold with a subtle gradient mask and \`Full view\` / \`Collapse\` toggle.
- **Media Lease & Inspector**: \`<ds-video>\`, \`<ds-model3d>\`, and \`<ds-compare>\` stream through scoped leases and open in the right-side \`MediaInspectorView\`.
- **Single-active playback**: Starting a second \`<ds-audio>\` or \`<ds-video>\` pauses the first via \`mediaCoordinator\`.

| Block | Fullscreen | Side Inspector | Card Menu (⋮) |
| --- | --- | --- | --- |
| \`<ds-image>\` | Glass Lightbox | — | Reveal · Refresh · Copy |
| \`<ds-audio>\` | — | — | Reveal · Refresh · Copy |
| \`<ds-video>\` | Glass Lightbox | Yes | Reveal · Refresh · Copy |
| \`<ds-model3d>\` | Glass Lightbox | Yes | Reveal · Refresh · Copy |
| \`<ds-compare>\` | Glass Lightbox | Yes | Reveal · Refresh · Copy |
| \`<ds-canvas>\` | Yes | — | — |
`;

const BENCHMARKS_CSV = [
  "Scene,Pass,FPS,Frame_ms,Triangles,VRAM_MB,Status",
  "Crystal Rig,ACES PBR,60.0,6.4,12480,148,Pass",
  "Crystal Rig,Clay Preview,60.0,3.1,12480,96,Pass",
  "Crystal Rig,Wireframe,60.0,2.4,12480,64,Pass",
  "Turntable Wave,H.264 Decode,60.0,4.2,0,42,Pass",
  "Lighting Study,Gallery Lightbox,60.0,1.9,0,58,Pass",
  "Mesh Topology,Zoom 200%,60.0,2.6,0,61,Pass",
  "Before/After Pass,Wipe 60Hz,60.0,2.1,0,74,Pass",
  "Canvas Board,7 Mixed Items,59.8,8.7,12480,210,Pass",
  "Transcript Stress,+100 Mixed Rows,60.0,5.3,0,88,Pass",
  "Token Burst,30ms Append,60.0,3.8,0,72,Pass",
  "Agent Flood,10 Inbound Cards,59.9,4.9,0,79,Pass",
  "Wallpaper Alpha,1100px Collapse,60.0,2.2,0,52,Pass",
].join("\n");

const TELEMETRY_PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  body { font-family: system-ui, sans-serif; margin: 0; padding: 16px; color: #e2e8f0; background: #0f172a; }
  .grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; margin-top: 12px; }
  .card { background: rgba(30, 41, 59, 0.85); border: 1px solid rgba(148, 163, 184, 0.25); border-radius: 10px; padding: 12px; }
  .k { font-size: 11px; text-transform: uppercase; letter-spacing: 0.08em; color: #94a3b8; }
  .v { font-size: 22px; font-weight: 700; margin-top: 4px; color: #38bdf8; }
  .sub { font-size: 11px; color: #94a3b8; margin-top: 4px; }
</style>
</head>
<body>
  <h3 style="margin:0;font-size:15px;">File-backed Page Preview (&lt;ds-page /&gt;)</h3>
  <p style="margin:4px 0 0;font-size:12px;color:#94a3b8;">Loaded offline via configureHtmlFileLoader inside a sandboxed iframe.</p>
  <div class="grid">
    <div class="card"><div class="k">Frame Budget</div><div class="v">16.6 ms</div><div class="sub">0 dropped frames</div></div>
    <div class="card"><div class="k">Active Leases</div><div class="v">10</div><div class="sub">100% in-memory Blob</div></div>
    <div class="card"><div class="k">NLA Clips</div><div class="v">2</div><div class="sub">Spin_Idle · Bounce_Pulse</div></div>
  </div>
</body>
</html>`;

const CANVAS_BOARD_JSON = JSON.stringify(
  {
    format: "domios.canvas/1",
    title: "v24 Media Review Board",
    items: [
      {
        id: "board-note",
        kind: "note",
        x: 0,
        y: 0,
        w: 360,
        h: 220,
        title: "QA Checklist",
        markdown:
          "### Visual Sign-off\n- Drag **Compare** wipe slider\n- Mount **Crystal Rig** 3D model\n- Audition **Voice A** audio\n- Toggle **Fullscreen** from the toolbar",
      },
      {
        id: "board-image",
        kind: "image",
        x: 400,
        y: 0,
        w: 440,
        h: 280,
        title: "Lighting Study",
        src: SHOWCASE_PATHS.imageSingle,
      },
      {
        id: "board-compare",
        kind: "compare",
        x: 880,
        y: 0,
        w: 480,
        h: 320,
        title: "Wireframe vs PBR",
        before: SHOWCASE_PATHS.compareBefore,
        after: SHOWCASE_PATHS.compareAfter,
        label: "Pass 01 → Pass 04",
        meta: "256 SPP",
      },
      {
        id: "board-audio",
        kind: "audio",
        x: 0,
        y: 260,
        w: 360,
        h: 120,
        title: "Voice Audition",
        src: SHOWCASE_PATHS.audioWarm,
        label: "Warm Chord Take",
        meta: "22 kHz WAV",
      },
      {
        id: "board-video",
        kind: "video",
        x: 400,
        y: 320,
        w: 440,
        h: 310,
        title: "Shader Turntable",
        src: SHOWCASE_PATHS.videoTurntable,
        poster: SHOWCASE_PATHS.videoPoster,
        label: "Wave Shader Loop",
        meta: "H.264 · 2.5s",
      },
      {
        id: "board-model3d",
        kind: "model3d",
        x: 880,
        y: 360,
        w: 480,
        h: 340,
        title: "Crystal Rig",
        src: SHOWCASE_PATHS.modelCrystal,
        poster: SHOWCASE_PATHS.modelPoster,
        clip: "Spin_Idle",
        label: "Faceted Crystal (.glb)",
        meta: "2 NLA clips",
      },
      {
        id: "board-html",
        kind: "html",
        x: 0,
        y: 420,
        w: 360,
        h: 260,
        title: "Inline Telemetry Widget",
        html: `<div class="p-4 rounded-xl bg-slate-900 text-slate-100 font-sans h-full flex flex-col justify-between">
  <div>
    <div class="text-[10px] uppercase tracking-widest text-sky-400 font-semibold">Canvas HTML Card</div>
    <div class="text-lg font-bold mt-1">All 7 Canvas Kinds Live</div>
    <p class="text-xs text-slate-400 mt-1">image · audio · video · model3d · compare · html · note</p>
  </div>
  <div class="flex gap-2 mt-3">
    <span class="px-2 py-0.5 text-[11px] rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">Offline Blob</span>
    <span class="px-2 py-0.5 text-[11px] rounded-full bg-sky-500/20 text-sky-300 border border-sky-500/30">domios.canvas/1</span>
  </div>
</div>`,
      },
    ],
    views: [
      { name: "overview", x: -20, y: -20, w: 1400, h: 740 },
      { name: "media-row", x: 380, y: -20, w: 1000, h: 740 },
      { name: "notes", x: -20, y: -20, w: 400, h: 700 },
    ],
  },
  null,
  2,
);

export interface ShowcaseMediaRegistry {
  blobUrls: readonly string[];
  loadLocalArtifact: (
    path: string,
    kind: LocalArtifactKind | "image-original",
  ) => Promise<LocalPreviewFile>;
  loadHtmlFile: (path: string) => Promise<string>;
  leaseMedia: (_tabId: string | undefined, path: string) => Promise<string>;
  canvasFilePort: CanvasFilePort;
  isDisposed: () => boolean;
  dispose: () => void;
}

export function createShowcaseMediaRegistry(): ShowcaseMediaRegistry {
  let disposed = false;
  const blobUrls: string[] = [];
  const createBlobUrl = (blob: Blob): string => {
    if (typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      const url = URL.createObjectURL(blob);
      blobUrls.push(url);
      return url;
    }
    return `data:${blob.type || "application/octet-stream"};base64,${FALLBACK_PNG_BASE64}`;
  };

  const sceneMap: Record<string, { dataUri: string; blob: Blob }> = {
    [SHOWCASE_PATHS.compareBefore]: drawShowcaseScene("before"),
    [SHOWCASE_PATHS.compareAfter]: drawShowcaseScene("after"),
    [SHOWCASE_PATHS.imageSingle]: drawShowcaseScene("lighting"),
    [SHOWCASE_PATHS.imageGallery[0]]: drawShowcaseScene("architecture"),
    [SHOWCASE_PATHS.imageGallery[1]]: drawShowcaseScene("topology"),
    [SHOWCASE_PATHS.videoPoster]: drawShowcaseScene("video-poster"),
    [SHOWCASE_PATHS.modelPoster]: drawShowcaseScene("model-poster"),
    [SHOWCASE_PATHS.userScreenshot]: drawShowcaseScene("screenshot"),
  };

  const leaseMap = new Map<string, string>();
  for (const [path, asset] of Object.entries(sceneMap)) {
    leaseMap.set(path, createBlobUrl(asset.blob));
  }

  const warmWavBytes = buildWavAudioBytes("warm-chord");
  const brightWavBytes = buildWavAudioBytes("bright-arp");
  leaseMap.set(SHOWCASE_PATHS.audioWarm, createBlobUrl(new Blob([warmWavBytes], { type: "audio/wav" })));
  leaseMap.set(SHOWCASE_PATHS.audioBright, createBlobUrl(new Blob([brightWavBytes], { type: "audio/wav" })));
  leaseMap.set(SHOWCASE_PATHS.userVoiceNote, createBlobUrl(new Blob([warmWavBytes], { type: "audio/wav" })));

  const mp4Bytes = decodeBase64(SHOWCASE_MP4_BASE64);
  leaseMap.set(SHOWCASE_PATHS.videoTurntable, createBlobUrl(new Blob([mp4Bytes], { type: "video/mp4" })));

  const glbBytes = buildCrystalGlbBytes();
  leaseMap.set(SHOWCASE_PATHS.modelCrystal, createBlobUrl(new Blob([glbBytes], { type: "model/gltf-binary" })));

  let canvasDocText = CANVAS_BOARD_JSON;
  const specText = `[pipeline]\nprofile = "aces-filmic"\nsamples = 256\ndenosing = true\n\n[output]\nformat = "png"\nresolution = [960, 540]\n`;

  const loadLocalArtifact = async (
    path: string,
    kind: LocalArtifactKind | "image-original",
  ): Promise<LocalPreviewFile> => {
    if (kind === "image" || kind === "image-original") {
      const asset = sceneMap[path];
      if (asset) return { data: asset.dataUri, media_type: "image/png" };
      return { data: `data:image/png;base64,${FALLBACK_PNG_BASE64}`, media_type: "image/png" };
    }
    if (kind === "canvas" || path === SHOWCASE_PATHS.canvasBoard) {
      return { data: canvasDocText, media_type: "application/json" };
    }
    if (path === SHOWCASE_PATHS.docRelease) {
      return { data: RELEASE_NOTES_MD, media_type: "text/markdown" };
    }
    if (path === SHOWCASE_PATHS.docMetricsCsv) {
      return { data: BENCHMARKS_CSV, media_type: "text/csv" };
    }
    if (path === SHOWCASE_PATHS.userSpecFile) {
      return { data: specText, media_type: "text/plain" };
    }
    return { data: `# ${path}\n\nOffline fixture preview.`, media_type: "text/markdown" };
  };

  const loadHtmlFile = async (path: string): Promise<string> => {
    if (path === SHOWCASE_PATHS.pageHtml) return TELEMETRY_PAGE_HTML;
    return `<!doctype html><html><body><p>Preview for ${path}</p></body></html>`;
  };

  const leaseMedia = async (_tabId: string | undefined, path: string): Promise<string> => {
    const url = leaseMap.get(path);
    if (!url) throw new Error(`Unknown showcase media fixture: ${path}`);
    return url;
  };

  const canvasFilePort: CanvasFilePort = {
    write: async (_path, _tabId, _base, document) => {
      canvasDocText = document;
      return { status: "written" };
    },
    watch: async () => ({ writable: false, watching: true, release() {} }),
  };

  const dispose = () => {
    disposed = true;
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      for (const url of blobUrls) URL.revokeObjectURL(url);
    }
    blobUrls.length = 0;
  };

  return {
    blobUrls,
    loadLocalArtifact,
    loadHtmlFile,
    leaseMedia,
    canvasFilePort,
    isDisposed: () => disposed,
    dispose,
  };
}
