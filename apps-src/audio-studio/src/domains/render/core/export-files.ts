import type { ExportFormat, ProjectDoc } from '../../../shared/contract';
import { estimateKey, expandProjectNotes } from '../../perception/core/music';

export const EXPORT_FORMATS: readonly ExportFormat[] = ['wav', 'flac', 'mp3'];
export const MP3_BITRATE = '320k';
const MAX_NAME_CHARS = 96;

/** Characters forbidden or troublesome in file names on Windows, macOS and Linux. */
const UNSAFE_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;

export function sanitizeFileLabel(label: string, fallback: string): string {
  const clean = label.normalize('NFC').replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim()
    .slice(0, MAX_NAME_CHARS).replace(/[. ]+$/, '');
  return clean || fallback;
}

export interface ExportStemInput { name: string; lane: string }
export interface NamedExportStem extends ExportStemInput { fileName: string }

/** DAW import order and names: `01 Kick.wav`, `02 Bass.wav`, ... with aux returns last. */
export function nameExportStems(doc: Pick<ProjectDoc, 'lanes'>, stems: readonly ExportStemInput[]): NamedExportStem[] {
  const laneNames = new Map(doc.lanes.map((lane) => [lane.id, lane.name]));
  const auxNames: Record<string, string> = { reverb: 'Reverb return', delay: 'Delay return' };
  const width = Math.max(2, String(stems.length).length);
  return stems.map((stem, index) => {
    const label = laneNames.get(stem.lane) ?? auxNames[stem.lane] ?? stem.name;
    const number = String(index + 1).padStart(width, '0');
    return { ...stem, fileName: `${number} ${sanitizeFileLabel(label, stem.lane)}.wav` };
  });
}

/** The project stores no key, so the README reports the note-based estimate when one exists. */
function estimatedKey(doc: ProjectDoc): string | undefined {
  const estimate = estimateKey(expandProjectNotes(doc), doc.tempo.sig[0] || 4);
  return estimate.confidence > 0 ? `${estimate.tonic} ${estimate.mode} (estimated from notes)` : undefined;
}

export function stemsReadme(doc: ProjectDoc, stems: readonly NamedExportStem[], opts: { bits: number; sampleRate: number }): string {
  const key = estimatedKey(doc);
  const lines = [
    `${doc.title || doc.slug}`,
    '',
    `Project: ${doc.slug}`,
    `Revision: ${doc.revision}`,
    `Tempo: ${doc.tempo.bpm} BPM`,
    `Time signature: ${doc.tempo.sig[0]}/${doc.tempo.sig[1]}`,
    ...(key ? [`Key: ${key}`] : []),
    `Bars: ${doc.bars}`,
    `Format: ${opts.sampleRate} Hz, ${opts.bits === 32 ? '32-bit float' : `${opts.bits}-bit`} stereo WAV`,
    '',
    'Every stem starts at bar 1 and has the same length; import them at the session start.',
    'Stems are tapped after each lane channel strip and before the master bus.',
    '',
    ...stems.map((stem) => stem.fileName),
    '',
  ];
  return lines.join('\n');
}

/** Sibling path with a different extension: `mix.wav` -> `mix.mid`. */
export function withExtension(file: string, extension: string): string {
  const slash = Math.max(file.lastIndexOf('/'), file.lastIndexOf('\\'));
  const dot = file.lastIndexOf('.');
  return `${dot > slash + 1 ? file.slice(0, dot) : file}.${extension}`;
}

/** ffmpeg arguments that encode a WAV file into the requested delivery format. */
export function ffmpegEncodeArgs(format: Exclude<ExportFormat, 'wav'>, input: string, output: string, bits: 16 | 24): string[] {
  const codec = format === 'flac'
    ? ['-c:a', 'flac', '-sample_fmt', bits === 16 ? 's16' : 's32', '-compression_level', '8']
    : ['-c:a', 'libmp3lame', '-b:a', MP3_BITRATE];
  return ['-hide_banner', '-loglevel', 'error', '-y', '-i', input, '-vn', ...codec, '-f', format, output];
}
