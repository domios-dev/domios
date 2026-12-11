import { z } from 'zod';
import preset808Kick from '../../../../presets/808-kick.preset.json';
import presetChantMono from '../../../../presets/chant-mono.preset.json';
import presetClap from '../../../../presets/clap.preset.json';
import presetClosedHat from '../../../../presets/closed-hat.preset.json';
import presetFmBell from '../../../../presets/fm-bell.preset.json';
import presetFmEpiano from '../../../../presets/fm-epiano.preset.json';
import presetInitSawLead from '../../../../presets/init-saw-lead.preset.json';
import presetNoiseSweep from '../../../../presets/noise-sweep.preset.json';
import presetOpenHat from '../../../../presets/open-hat.preset.json';
import presetOrgan from '../../../../presets/organ.preset.json';
import presetPluck from '../../../../presets/pluck.preset.json';
import presetRim from '../../../../presets/rim.preset.json';
import presetRobotTalkbox from '../../../../presets/robot-talkbox.preset.json';
import presetSawBass from '../../../../presets/saw-bass.preset.json';
import presetSnare from '../../../../presets/snare.preset.json';
import presetSoftPad from '../../../../presets/soft-pad.preset.json';
import presetSquareLead from '../../../../presets/square-lead.preset.json';
import presetStringPad from '../../../../presets/string-pad.preset.json';
import presetSubBass from '../../../../presets/sub-bass.preset.json';
import presetTom from '../../../../presets/tom.preset.json';
import presetVocoderChoir from '../../../../presets/vocoder-choir.preset.json';
import presetAnalogUnisonSaw from '../../../../presets/analog-unison-saw.preset.json';
import presetSyncLead from '../../../../presets/sync-lead.preset.json';
import presetLadderBass from '../../../../presets/ladder-bass.preset.json';
import presetJunoStab from '../../../../presets/juno-stab.preset.json';
import presetTalkLead from '../../../../presets/talk-lead.preset.json';
import type { EngineDef, ParamValue } from '../../../shared/contract';
import { BUILT_IN_ENGINE_MAP, cloneParamValue, ParamValueSchema, validateParamValue } from './registry';

export interface PresetDef {
  id: string;
  name: string;
  engine: string;
  params: Record<string, ParamValue>;
  tags: string[];
  notes?: string;
}

export const PresetFileSchema = z.object({
  name: z.string().min(1).max(120),
  engine: z.string().min(1),
  params: z.record(z.string(), ParamValueSchema),
  tags: z.array(z.string().min(1)),
  notes: z.string().optional(),
});

export function slugifyPresetName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export type PresetValidationResult =
  | { ok: true; preset: PresetDef }
  | { ok: false; error: string };

/**
 * Validate a raw preset JSON object against both the preset schema and
 * the target synth engine's declared parameter schema.
 */
export function validatePresetAgainstEngine(
  id: string,
  raw: unknown,
  getEngine: (kind: string) => EngineDef | undefined,
): PresetValidationResult {
  const parsed = PresetFileSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      error: `Preset "${id}" schema error at ${issue?.path?.join('.') || 'root'}: ${issue?.message ?? 'invalid'}`,
    };
  }

  const data = parsed.data;
  const engine = getEngine(data.engine);
  if (!engine) {
    return {
      ok: false,
      error: `Preset "${id}" references unknown engine "${data.engine}".`,
    };
  }

  const paramByPath = new Map(engine.params.map((p) => [p.path, p]));
  const clonedParams: Record<string, ParamValue> = {};

  for (const [k, v] of Object.entries(data.params)) {
    const pDef = paramByPath.get(k);
    if (!pDef) {
      return {
        ok: false,
        error: `Preset "${id}" sets unknown parameter "${k}" for engine "${engine.kind}".`,
      };
    }
    const err = validateParamValue(pDef, v);
    if (err) {
      return {
        ok: false,
        error: `Preset "${id}" parameter "${k}" invalid (${err.rule}): ${err.message}`,
      };
    }
    clonedParams[k] = cloneParamValue(v);
  }

  return {
    ok: true,
    preset: {
      id,
      name: data.name,
      engine: data.engine,
      params: clonedParams,
      tags: [...data.tags],
      ...(data.notes !== undefined ? { notes: data.notes } : {}),
    },
  };
}

const RAW_BUILT_IN_PRESETS: ReadonlyArray<[string, unknown]> = [
  ['analog-unison-saw', presetAnalogUnisonSaw],
  ['sync-lead', presetSyncLead],
  ['ladder-bass', presetLadderBass],
  ['juno-stab', presetJunoStab],
  ['talk-lead', presetTalkLead],
  ['init-saw-lead', presetInitSawLead],
  ['square-lead', presetSquareLead],
  ['soft-pad', presetSoftPad],
  ['string-pad', presetStringPad],
  ['sub-bass', presetSubBass],
  ['saw-bass', presetSawBass],
  ['pluck', presetPluck],
  ['fm-bell', presetFmBell],
  ['fm-epiano', presetFmEpiano],
  ['organ', presetOrgan],
  ['noise-sweep', presetNoiseSweep],
  ['808-kick', preset808Kick],
  ['snare', presetSnare],
  ['clap', presetClap],
  ['closed-hat', presetClosedHat],
  ['open-hat', presetOpenHat],
  ['tom', presetTom],
  ['rim', presetRim],
  ['robot-talkbox', presetRobotTalkbox],
  ['vocoder-choir', presetVocoderChoir],
  ['chant-mono', presetChantMono],
];

function loadBuiltInPresets(): readonly PresetDef[] {
  const out: PresetDef[] = [];
  for (const [id, raw] of RAW_BUILT_IN_PRESETS) {
    const res = validatePresetAgainstEngine(id, raw, (kind) => BUILT_IN_ENGINE_MAP.get(kind));
    if (!res.ok) {
      throw new Error(`Built-in preset validation failed: ${res.error}`);
    }
    out.push(res.preset);
  }
  return out;
}

export const BUILT_IN_PRESETS: readonly PresetDef[] = loadBuiltInPresets();

export const BUILT_IN_PRESET_MAP: ReadonlyMap<string, PresetDef> = new Map(
  BUILT_IN_PRESETS.map((p) => [p.id, p]),
);

export function listBuiltInPresets(filter?: { engine?: string; tag?: string }): PresetDef[] {
  let items = [...BUILT_IN_PRESETS];
  if (filter?.engine) {
    const eng = filter.engine.trim().toLowerCase();
    items = items.filter((p) => p.engine.toLowerCase() === eng);
  }
  if (filter?.tag) {
    const t = filter.tag.trim().toLowerCase();
    items = items.filter((p) => p.tags.some((pt) => pt.toLowerCase() === t));
  }
  return items;
}

export function findBuiltInPreset(query: string): PresetDef | undefined {
  const trimmed = query.trim();
  if (!trimmed) return undefined;
  const direct = BUILT_IN_PRESET_MAP.get(trimmed.toLowerCase());
  if (direct) return direct;
  const slug = slugifyPresetName(trimmed);
  const bySlug = BUILT_IN_PRESET_MAP.get(slug);
  if (bySlug) return bySlug;
  const lower = trimmed.toLowerCase();
  return BUILT_IN_PRESETS.find((p) => p.name.toLowerCase() === lower || slugifyPresetName(p.name) === slug);
}
