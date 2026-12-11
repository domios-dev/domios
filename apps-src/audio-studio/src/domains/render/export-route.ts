import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Hono } from 'hono';
import { z } from 'zod';
import { serveWavFile } from '../../../server/media-stream';
import { exportCapabilities, resolveFfmpeg, runFfmpeg } from '../../../server/tools';
import type { ExportFormat, ProjectDoc, ServerContext } from '../../shared/contract';
import { sha256Hex, writeFileAtomic } from './core/contract-writer';
import { EXPORT_FORMATS, ffmpegEncodeArgs, nameExportStems, stemsReadme, withExtension } from './core/export-files';
import { buildMidiFile } from './core/midi-export';
import { ServiceUnavailableError, type RenderOutput } from './core/mix';
import { parseBarsRange } from './core/schedule';
import type { BitDepth } from './core/wav';

export interface ExportTicket {
  ctx: ServerContext; slug: string; file: string; revision: number; sha256: string; contentType: string;
  identity: { dev: number; ino: number; size: number; mtimeMs: number };
}

const CONTENT_TYPES: Record<ExportFormat, string> = { wav: 'audio/wav', flac: 'audio/flac', mp3: 'audio/mpeg' };

const exportBodySchema = z
  .object({
    out: z.string().min(1).optional(),
    inline: z.boolean().optional(),
    bars: z.string().optional(),
    format: z.enum(EXPORT_FORMATS as [ExportFormat, ...ExportFormat[]]).optional(),
    stems: z.boolean().optional(),
    midi: z.boolean().optional(),
    bits: z.union([z.literal(16), z.literal(24), z.literal(32)]).optional(),
  })
  .refine((d) => Boolean(d.inline) || (typeof d.out === 'string' && d.out.length > 0), {
    message: 'Either out or inline: true is required',
  })
  .refine((d) => d.format !== 'flac' || d.bits !== 32, { message: 'FLAC export supports 16 or 24 bits.' });

export function resolveInsideWorkspace(workspaceDir: string, requestedOut: string): string | null {
  const wsRoot = path.resolve(workspaceDir);
  const resolved = path.resolve(wsRoot, requestedOut);
  const rel = path.relative(wsRoot, resolved);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    return null;
  }
  return resolved;
}

const posixRelative = (root: string, file: string) => path.relative(root, file).split(path.sep).join('/');

async function encodeMix(ffmpeg: string, wav: Uint8Array, format: Exclude<ExportFormat, 'wav'>, bits: 16 | 24): Promise<Uint8Array> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-export-'));
  try {
    const input = path.join(dir, 'mix.wav'), output = path.join(dir, `mix.${format}`);
    await fs.writeFile(input, wav);
    await runFfmpeg(ffmpeg, ffmpegEncodeArgs(format, input, output, bits));
    return new Uint8Array(await fs.readFile(output));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** `POST /projects/:slug/export` and the opaque download capability for its result. */
export function registerExportRoutes(api: Hono, ctx: ServerContext, exportTickets: Map<string, ExportTicket>): void {
  // POST /projects/:slug/export { out, format?, bits?, bars?, stems?, midi?, inline? }
  api.post('/projects/:slug/export', async (c) => {
    const slug = c.req.param('slug');
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'invalid_value', message: 'Request body must be valid JSON' }, 400);
    }

    const parsed = exportBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json({ error: 'invalid_value', message: parsed.error.issues[0]?.message ?? 'Invalid export parameters' }, 400);
    }

    const { out, inline = false, bars, format = 'wav', stems = false, midi = false, bits = 24 } = parsed.data;
    let resolvedOut: string | null = null;
    if (!inline) {
      resolvedOut = resolveInsideWorkspace(ctx.config.workspaceDir, out!);
      if (!resolvedOut) {
        return c.json({ error: 'out_of_bounds', message: 'Export path must resolve inside the workspace directory' }, 400);
      }
    }

    let ffmpeg: string | null = null;
    if (format !== 'wav') {
      ffmpeg = await resolveFfmpeg(ctx.config);
      const capabilities = await exportCapabilities(ctx.config);
      if (!ffmpeg || !capabilities[format]) {
        const reason = ffmpeg ? `the ffmpeg at ${ffmpeg} has no ${format === 'mp3' ? 'libmp3lame' : 'flac'} encoder` : 'ffmpeg was not found';
        return c.json({
          error: 'format_unavailable', format,
          message: `${format.toUpperCase()} export needs ffmpeg, but ${reason}. Install ffmpeg or set "ffmpegPath" in aus.config.json, or export WAV.`,
        }, 422);
      }
    }

    let doc: ProjectDoc;
    try {
      doc = await ctx.store.get(slug);
    } catch (err) {
      return c.json({ error: 'unknown_id', message: err instanceof Error ? err.message : 'Project not found' }, 404);
    }

    let fromBeat: number | undefined;
    let toBeat: number | undefined;
    if (bars !== undefined && bars.trim() !== '') {
      try {
        const range = parseBarsRange(bars, doc.tempo.sig[0] || 4);
        fromBeat = range.fromBeat;
        toBeat = range.toBeat;
      } catch (err) {
        return c.json({ error: 'invalid_value', message: err instanceof Error ? err.message : 'Invalid bars range' }, 400);
      }
    }

    // Deep-clone document snapshot so concurrent edits cannot affect this export
    const frozenDoc = structuredClone(doc);
    const sampleRate = frozenDoc.sampleRate || ctx.config.sampleRate || 48000;
    const renderBits: BitDepth = format === 'mp3' ? 24 : bits;

    let result: RenderOutput;
    let mix: Uint8Array;
    try {
      result = await ctx.services['render.renderProject']!(frozenDoc, { fromBeat, toBeat, stems, bits: renderBits });
      mix = format === 'wav' ? result.mix : await encodeMix(ffmpeg!, result.mix, format, renderBits === 16 ? 16 : 24);
    } catch (err) {
      if (err instanceof ServiceUnavailableError) {
        return c.json({ error: 'service_unavailable', service: err.service, message: 'audio engine not available in this build' }, 503);
      }
      return c.json({ error: 'render_failed', message: err instanceof Error ? err.message : String(err) }, 500);
    }

    const namedStems = stems ? nameExportStems(frozenDoc, result.stems) : [];
    const readme = namedStems.length > 0 ? stemsReadme(frozenDoc, namedStems, { bits: renderBits, sampleRate }) : undefined;
    const midiBytes = midi ? buildMidiFile(frozenDoc) : undefined;
    const summary = {
      project: slug,
      revision: frozenDoc.revision,
      format,
      durationSec: Math.round(result.durationSec * 1000000) / 1000000,
      sampleRate,
      bitDepth: renderBits,
      loudnessLufs: result.loudnessLufs,
      peakDbfs: result.peakDbfs,
      prePeakDbfs: result.prePeakDbfs ?? result.peakDbfs,
      stemsPoint: result.stemsPoint ?? 'post-lane-pre-master',
      sha256: sha256Hex(mix),
    };

    if (inline) {
      return c.json({
        ...summary,
        mixBase64: Buffer.from(mix).toString('base64'),
        stems: namedStems.map((stem, index) => ({
          name: stem.name,
          lane: stem.lane,
          fileName: stem.fileName,
          wavBase64: Buffer.from(result.stems[index].wav).toString('base64'),
        })),
        ...(readme ? { readme } : {}),
        ...(midiBytes ? { midiBase64: Buffer.from(midiBytes).toString('base64') } : {}),
      });
    }

    const files: string[] = [];
    await writeFileAtomic(resolvedOut!, mix);
    files.push(resolvedOut!);

    const writtenStems: Array<{ name: string; lane: string; path: string; absolutePath: string }> = [];
    if (readme) {
      const stemsDir = path.join(path.dirname(resolvedOut!), 'stems');
      await fs.mkdir(stemsDir, { recursive: true });
      for (const [index, stem] of namedStems.entries()) {
        const stemPath = path.join(stemsDir, stem.fileName);
        await writeFileAtomic(stemPath, result.stems[index].wav);
        writtenStems.push({ name: stem.name, lane: stem.lane, path: posixRelative(ctx.config.workspaceDir, stemPath), absolutePath: stemPath });
        files.push(stemPath);
      }
      const readmePath = path.join(stemsDir, 'README.txt');
      await writeFileAtomic(readmePath, readme);
      files.push(readmePath);
    }
    let midiPath: string | undefined;
    if (midiBytes) {
      midiPath = withExtension(resolvedOut!, 'mid');
      await writeFileAtomic(midiPath, midiBytes);
      files.push(midiPath);
    }

    // Only files created by this backend receive an opaque download capability.
    const realRoot = await fs.realpath(ctx.config.workspaceDir);
    const realOutput = await fs.realpath(resolvedOut!);
    const outputWithinRoot = resolveInsideWorkspace(realRoot, realOutput);
    let downloadId: string | undefined;
    if (outputWithinRoot) {
      const handle = await fs.open(realOutput, 'r');
      let info: Awaited<ReturnType<typeof handle.stat>>;
      try { info = await handle.stat(); } finally { await handle.close(); }
      downloadId = randomUUID();
      exportTickets.set(downloadId, {
        ctx, slug, file: realOutput, revision: frozenDoc.revision, sha256: summary.sha256, contentType: CONTENT_TYPES[format],
        identity: { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs },
      });
      if (exportTickets.size > 128) exportTickets.delete(exportTickets.keys().next().value!);
    }
    return c.json({
      ...summary,
      ...(downloadId ? { downloadId } : {}),
      out: posixRelative(ctx.config.workspaceDir, resolvedOut!),
      absolutePath: resolvedOut!,
      stems: writtenStems,
      ...(midiPath ? { midi: { path: posixRelative(ctx.config.workspaceDir, midiPath), absolutePath: midiPath } } : {}),
      files,
    });
  });

  // Opaque per-export capability; never accepts a caller-supplied filesystem path.
  api.on(['GET', 'HEAD'], '/projects/:slug/exports/:id', async (c) => {
    const ticket = exportTickets.get(c.req.param('id'));
    if (!ticket || ticket.ctx !== ctx || ticket.slug !== c.req.param('slug')) return c.json({ error: 'unknown_id', message: 'Export not found; export it again.' }, 404);
    try { await ctx.store.get(ticket.slug); } catch { return c.json({ error: 'unknown_id', message: 'Project not found.' }, 404); }
    try {
      const response = await serveWavFile(ticket.file, c.req.raw, { revision: ticket.revision, tag: `"${ticket.sha256}"`, expectedFile: ticket.identity, cacheControl: 'private, no-store', contentType: ticket.contentType });
      response.headers.set('Content-Disposition', `attachment; filename="audio${path.extname(ticket.file) || '.wav'}"; filename*=UTF-8''${encodeURIComponent(path.basename(ticket.file)).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)}`);
      return response;
    } catch (error) {
      if (['ENOENT', 'ESTALE'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        exportTickets.delete(c.req.param('id'));
        return c.json({ error: 'export_changed', message: 'Export is unavailable or changed; export it again.' }, 410);
      }
      throw error;
    }
  });
}
