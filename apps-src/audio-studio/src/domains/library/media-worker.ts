import crypto from 'node:crypto';
import { worker } from 'workerpool';
import { open, readFile } from 'node:fs/promises';
import { computePeaks, decodeWav, encodeWav, slicePcm } from './core/wav';
import { applyGainPcm, cropPcm, processPcm, type ProcessOptions } from './core/process';
import { detectTransients } from './core/transients';
import type { Pcm, ProjectDoc, Section } from '../../shared/contract';
import type { SpectralFeatures } from '../analysis/core/types';
import type { LoudnessResult } from '../render/core/loudness';
import type { MasterSectionTelemetry } from '../render/core/master-analysis';
import type { DescribeOptions } from '../perception/core/describe';
import type { AnalyseOptions } from '../analysis/core/analyse';

type Job = { kind: string; file?: string; bytes?: Uint8Array; pcm?: Pcm; sensitivity?: number; minGapSec?: number; startSec?: number; endSec?: number; gainDb?: number; options?: ProcessOptions; analysisOptions?: AnalyseOptions; imageKind?: 'spectrogram' | 'waveform'; width?: number; height?: number; sampleRate?: number; frames?: number; channels?: number; startFrame?:number; endFrame?:number; features?:SpectralFeatures; loudness?:LoudnessResult; loudnesses?:LoudnessResult[]; doc?:ProjectDoc; describeOptions?:DescribeOptions; sections?:Section[]; bpm?:number; telemetry?:MasterSectionTelemetry[]; offsetFrames?:number };
// Shared PCM avoids copying entire samples on the server thread when jobs are queued.
function sharePcm(pcm: Pcm): Pcm {
  return { sampleRate: pcm.sampleRate, channels: pcm.channels.map((channel) => {
    const shared = new Float32Array(new SharedArrayBuffer(channel.byteLength));
    shared.set(channel);
    return shared;
  }) };
}
async function run(job: Job) {
  if (job.kind === 'clone') return sharePcm(job.pcm!);
  if (job.kind === 'silence') return { sampleRate: job.sampleRate!, channels: Array.from({ length: job.channels! }, () => new Float32Array(new SharedArrayBuffer(job.frames! * 4))) };
  if (job.kind === 'render-window') {
    // WaveFile decodes bytes but cannot seek a file window; contract WAVs have a fixed RIFF header.
    const handle=await open(job.file!,'r');
    try {
      const header=Buffer.alloc(44);
      const readExact=async (buffer:Buffer,position:number) => {
        let offset=0;
        while (offset<buffer.length) { const {bytesRead}=await handle.read(buffer,offset,buffer.length-offset,position+offset); if (!bytesRead) throw new Error('Truncated render WAV'); offset+=bytesRead; }
      };
      await readExact(header,0);
      if (header.toString('ascii',0,4)!=='RIFF' || header.toString('ascii',8,12)!=='WAVE' ||
          header.toString('ascii',12,16)!=='fmt ' || header.readUInt32LE(16)!==16 ||
          header.toString('ascii',36,40)!=='data') throw new Error('Invalid render WAV header');
      const align=header.readUInt16LE(32), dataBytes=header.readUInt32LE(40);
      const channels=header.readUInt16LE(22), bits=header.readUInt16LE(34), format=header.readUInt16LE(20), sampleRate=header.readUInt32LE(24);
      const stat=await handle.stat();
      if (!channels || !sampleRate || (job.sampleRate !== undefined && job.sampleRate!==sampleRate) || ![16,24,32].includes(bits) || !((format===1 && bits!==32) || (format===3 && bits===32)) ||
          align!==channels*bits/8 || dataBytes%align || dataBytes>stat.size-44 ||
          (job.startFrame!==undefined && !Number.isSafeInteger(job.startFrame)) ||
          (job.endFrame!==undefined && !Number.isSafeInteger(job.endFrame))) throw new Error('Invalid render WAV metadata');
      const frames=dataBytes/align, start=Math.max(0,Math.min(frames,job.startFrame ?? 0));
      const end=Math.max(start,Math.min(frames,job.endFrame ?? frames)), size=(end-start)*align;
      const bytes=Buffer.allocUnsafe(44+size); header.copy(bytes); bytes.writeUInt32LE(36+size,4); bytes.writeUInt32LE(size,40);
      if (size) await readExact(bytes.subarray(44),44+start*align);
      return sharePcm(decodeWav(bytes).pcm);
    } finally { await handle.close(); }
  }
  if (job.kind === 'render-loudness') {
    const {measureLoudness}=await import('../render/core/loudness');
    const pcm=job.pcm!, start=job.startFrame ?? 0, end=job.endFrame ?? pcm.channels[0]?.length ?? 0;
    return measureLoudness(pcm.channels.map(channel=>channel.subarray(start,end)),pcm.sampleRate);
  }
  if (job.kind === 'render-features') {
    const [{computeFeatures},{downmixToMono,computeStft}]=await Promise.all([import('../analysis/core/features'),import('../analysis/core/stft')]);
    const pcm=job.pcm!, start=job.startFrame ?? 0, end=job.endFrame ?? pcm.channels[0]?.length ?? 0;
    const mono=downmixToMono({sampleRate:pcm.sampleRate,channels:pcm.channels.map(channel=>channel.subarray(start,end))});
    return computeFeatures(mono,computeStft(mono,pcm.sampleRate));
  }
  if (job.kind === 'render-extras') {
    const {describeWindowExtras}=await import('../perception/core/describe');
    const pcm=job.pcm!, start=job.startFrame ?? 0, end=job.endFrame ?? pcm.channels[0]?.length ?? 0;
    return describeWindowExtras({sampleRate:pcm.sampleRate,channels:pcm.channels.map(channel=>channel.subarray(start,end))});
  }
  if (job.kind === 'render-listen-window') {
    const {measureListenWindow}=await import('../review/core/listen');
    return measureListenWindow(job.pcm!,{loudness:job.loudness,features:job.features});
  }
  if (job.kind === 'render-describe') {
    const {buildTrackSheetData}=await import('../perception/core/describe');
    return buildTrackSheetData(job.doc!,job.describeOptions);
  }
  if (job.kind === 'render-master') {
    const {analyzeMasterSections}=await import('../render/core/master-analysis');
    return analyzeMasterSections(job.pcm!,job.sections!,job.bpm!,job.telemetry,job.loudnesses,job.offsetFrames);
  }
  if (job.kind === 'analysis') {
    const { analysePcm } = await import('../analysis/core/analyse');
    return analysePcm(job.pcm!, job.analysisOptions);
  }
  if (job.kind === 'image') {
    const [{ downmixToMono, computeStft }, { drawSpectrogramRgba, SPEC_DEFAULT_WIDTH, SPEC_DEFAULT_HEIGHT }, { drawWaveformRgba, WAVE_DEFAULT_WIDTH, WAVE_DEFAULT_HEIGHT }, { encodeRgbaToPng }] = await Promise.all([
      import('../analysis/core/stft'), import('../analysis/core/draw-spectrogram'),
      import('../analysis/core/draw-waveform'), import('../analysis/core/png'),
    ]);
    const pcm = job.pcm!;
    const mono = downmixToMono(pcm);
    const image = job.imageKind === 'spectrogram'
      ? drawSpectrogramRgba(computeStft(mono, pcm.sampleRate), { width: job.width ?? SPEC_DEFAULT_WIDTH, height: job.height ?? SPEC_DEFAULT_HEIGHT })
      : drawWaveformRgba(mono, { width: job.width ?? WAVE_DEFAULT_WIDTH, height: job.height ?? WAVE_DEFAULT_HEIGHT, sampleRate: pcm.sampleRate });
    return encodeRgbaToPng(image);
  }
  if (job.kind === 'encode') { const bytes = encodeWav(job.pcm!, '24'); return { bytes, sha256: crypto.createHash('sha256').update(bytes).digest('hex') }; }
  if (job.kind === 'crop') return sharePcm(cropPcm(job.pcm!, job.startSec!, job.endSec!));
  if (job.kind === 'process') { const result = processPcm(job.pcm!, job.options!); return { ...result, pcm: sharePcm(result.pcm) }; }
  if (job.kind === 'slice') {
    const cut = slicePcm(job.pcm!, job.startSec!, job.endSec!);
    return sharePcm(job.gainDb ? applyGainPcm(cut, job.gainDb) : cut);
  }
  const bytes = job.bytes ?? await readFile(job.file!);
  const decoded = decodeWav(bytes);
  if (job.kind === 'decode') return { ...decoded, pcm: sharePcm(decoded.pcm), sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
  if (job.kind === 'transients') return detectTransients(decoded.pcm, { sensitivity: job.sensitivity, minGapSec: job.minGapSec });
  if (job.kind !== 'peaks') throw new Error(`Unknown media job: ${job.kind}`);
  const levels: Array<Array<[number, number]>> = [computePeaks(decoded.pcm, 8192)];
  while (levels[levels.length - 1].length > 16) {
    const prev = levels[levels.length - 1];
    const next: Array<[number, number]> = [];
    for (let i = 0; i < prev.length; i += 2) next.push([Math.min(prev[i][0], prev[i + 1][0]), Math.max(prev[i][1], prev[i + 1][1])]);
    levels.push(next);
  }
  return levels;
}
worker({ run });
