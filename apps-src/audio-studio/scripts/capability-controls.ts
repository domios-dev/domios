import { z } from 'zod';
import { laneSchema, masterBusSchema } from '../server/schemas';
import { BusSetSchema, LANE_GAIN_RANGE } from '../src/domains/arrange/ops';
import { AUTO_PARAMS } from '../src/domains/arrange/core/units';

type JsonSchema = { type?: string; enum?: unknown[]; minimum?: number; maximum?: number; properties?: Record<string, JsonSchema>; anyOf?: JsonSchema[]; items?: JsonSchema };
export interface Control { ref: string; range: string; unit: string; automation: string }
const schemas: Array<[string, JsonSchema]> = [
  ['lane', z.toJSONSchema(laneSchema) as JsonSchema],
  ['master', z.toJSONSchema(masterBusSchema) as JsonSchema],
  ['bus', z.toJSONSchema(BusSetSchema) as JsonSchema],
];

export function schemaControls(): Control[] {
  const controls: Control[] = [];
  function walk(prefix: string, input: JsonSchema): void {
    const schema = input.anyOf?.find(x => x.type !== 'null') ?? input;
    if (schema.properties) {
      for (const [key, value] of Object.entries(schema.properties)) {
        if ((prefix === 'bus' && key === 'op') || (prefix === 'lane' && ['id', 'kind', 'inserts'].includes(key))) continue;
        walk(`${prefix}.${key}`, value);
      }
      return;
    }
    const key = prefix.split('.').at(-1)!;
    const alias = prefix.replace(/(?:Hz|Db|Ms|Lufs)$/, '');
    const auto = AUTO_PARAMS.find(p => (p.startsWith('master.') ? p : `lane.${p}`) === alias);
    const range = prefix === 'lane.gainDb' ? `${LANE_GAIN_RANGE.min}..${LANE_GAIN_RANGE.max}` : schema.enum ? schema.enum.join(', ') : schema.minimum !== undefined || schema.maximum !== undefined ? `${schema.minimum ?? '…'}..${schema.maximum ?? '…'}` : schema.type ?? 'value';
    const unit = key.endsWith('Hz') ? 'Hz' : key.endsWith('Ms') ? 'ms' : key.endsWith('Db') ? 'dB' : key.endsWith('Lufs') ? 'LUFS' : key === 'decay' ? 's' : '—';
    controls.push({ ref: prefix, range, unit, automation: auto ?? '—' });
  }
  for (const [prefix, schema] of schemas) walk(prefix, schema);
  return controls;
}
