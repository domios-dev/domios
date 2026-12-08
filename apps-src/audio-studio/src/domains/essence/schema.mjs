/** Runtime contract for bundled synth essences. All values are plain JSON. */
const identifier = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const strings = value => Array.isArray(value) && value.length > 0 && value.every(nonempty);
const scalar = value => nonempty(value) || typeof value === 'boolean' || finite(value);
const paramValue = value => scalar(value) || (record(value) && Object.values(value).every(scalar));

/** Returns actionable errors rather than accepting an invalid recipe into the index. */
export function validateEssence(value) {
  const errors = [];
  if (!record(value)) return ['essence must be an object'];
  if (!nonempty(value.id) || !identifier.test(value.id)) errors.push('id must be a lowercase hyphenated identifier');
  if (!nonempty(value.name)) errors.push('name must be nonempty');
  if (!strings(value.tags)) errors.push('tags must be a nonempty string array');
  if (!nonempty(value.technique)) errors.push('technique must be nonempty');
  if (!strings(value.formulas)) errors.push('formulas must be a nonempty string array');
  if (!nonempty(value.why)) errors.push('why must be nonempty');
  if (value.recipe?.type === 'sampler' ? !['CC0-1.0', 'CC-BY-3.0', 'CC-BY-4.0'].includes(value.licence) : value.licence !== 'MIT') errors.push('licence must be MIT for synth/effects or CC0-1.0 / CC-BY-3.0 / CC-BY-4.0 for samples');
  if (!Array.isArray(value.references) || value.references.length === 0 || !value.references.every(ref => record(ref) && nonempty(ref.source) && (ref.note === undefined || nonempty(ref.note)))) errors.push('references must be a nonempty array of {source, note?}');
  if (!record(value.params)) errors.push('params must be an object of ranges');
  else for (const [name, range] of Object.entries(value.params)) {
    if (!nonempty(name) || !record(range) || !finite(range.min) || !finite(range.max) || !finite(range.default) || range.min > range.default || range.default > range.max || (range.unit !== undefined && !nonempty(range.unit))) errors.push(`params.${name} must have finite min <= default <= max and optional unit`);
  }
  const recipe = value.recipe;
  if (!record(recipe)) errors.push('recipe must be an object');
  else if (recipe.type === 'native') {
    if (!['subtractive', 'fm'].includes(recipe.engine)) errors.push('native recipe engine must be subtractive or fm');
    if (!record(recipe.patch) || Object.keys(recipe.patch).length === 0 || !Object.values(recipe.patch).every(paramValue)) errors.push('native recipe patch must contain parameter values');
    if (recipe.lane !== undefined && !record(recipe.lane)) errors.push('native recipe lane must be an object');
    if (recipe.composition !== undefined) {
      const score = recipe.composition;
      if (!record(score) || !finite(score.bpm) || score.bpm < 40 || score.bpm > 240 || !finite(score.beats) || score.beats <= 0 || score.beats > 16 || score.beats * 60 / score.bpm > 5 || !Number.isInteger(score.root) || score.root < 0 || score.root > 127) errors.push('composition requires bpm 40..240, beats 0..16, duration <= 5 seconds, and a MIDI root');
      else {
        if (!Array.isArray(score.notes) || score.notes.length < 1 || score.notes.length > 64 || score.notes.some(note => !record(note) || !Number.isInteger(note.pitch) || note.pitch < 0 || note.pitch > 127 || !finite(note.startBeat) || !finite(note.durBeats) || note.startBeat < 0 || note.durBeats <= 0 || note.startBeat + note.durBeats > score.beats || !finite(note.velocity) || note.velocity < 0 || note.velocity > 1 || (note.pitchExpression !== undefined && !nonempty(note.pitchExpression)))) errors.push('composition notes must be bounded MIDI notes with optional pitch expressions');
        if (!Array.isArray(score.automation) || score.automation.length > 8 || score.automation.some(curve => !record(curve) || !['gain', 'pan', 'pitch', 'filter.cutoff', 'filter.res', 'drive.amount'].includes(curve.param) || !finite(curve.startBeat) || !finite(curve.endBeat) || curve.startBeat < 0 || curve.startBeat >= curve.endBeat || curve.endBeat > score.beats || !finite(curve.from) || !finite(curve.to) || !nonempty(curve.expression))) errors.push('composition automation must contain bounded expression segments');
      }
    }
  } else if (recipe.type === 'wam') {
    if (!nonempty(recipe.plugin) || !identifier.test(recipe.plugin)) errors.push('wam recipe plugin must be an identifier');
    if (!record(recipe.state) || !Object.values(recipe.state).every(finite)) errors.push('wam recipe state must contain finite numeric values');
    if (!Number.isInteger(recipe.note) || recipe.note < 0 || recipe.note > 127) errors.push('wam recipe note must be MIDI 0..127');
  } else if (recipe.type === 'sampler') {
    if (!nonempty(recipe.asset) || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*\.wav$/.test(recipe.asset) || recipe.asset.split('/').includes('..')) errors.push('sampler asset must be a relative WAV path');
    if (!/^[a-f0-9]{64}$/.test(recipe.sha256 ?? '')) errors.push('sampler sha256 must identify the asset');
    if (!Number.isInteger(recipe.root) || recipe.root < 0 || recipe.root > 127) errors.push('sampler root must be MIDI 0..127');
    for (const field of ['sourceUrl', 'licenceUrl']) { try { if (new URL(recipe[field]).protocol !== 'https:') throw new Error(); } catch { errors.push(`sampler ${field} must be an HTTPS URL`); } }
    if (!nonempty(recipe.author)) errors.push('sampler author must be nonempty');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(recipe.licenceChecked ?? '') || Number.isNaN(Date.parse(recipe.licenceChecked))) errors.push('sampler licenceChecked must be an ISO date');
    if (!record(recipe.patch) || !Object.values(recipe.patch).every(paramValue) || 'sample' in recipe.patch || 'map' in recipe.patch) errors.push('sampler patch must contain parameter values without sample or map');
    if (recipe.slices !== undefined && (!Array.isArray(recipe.slices) || !recipe.slices.length || recipe.slices.length > 32 || recipe.root + recipe.slices.length > 128 || recipe.slices.some(s => !record(s) || !finite(s.startSec) || !finite(s.endSec) || s.startSec < 0 || s.startSec >= s.endSec))) errors.push('sampler slices must contain valid bounded ranges');
  } else if (recipe.type === 'effect') {
    const sends = recipe.lane?.sends;
    if (!record(recipe.lane) || Object.keys(recipe.lane).some(k => k !== 'sends') || !record(sends) || Object.entries(sends).some(([k,v]) => !['reverb','delay'].includes(k) || !finite(v) || v < 0 || v > 1)) errors.push('effect lane must contain only valid sends');
    const bus = recipe.bus;
    if (!record(bus) || Object.keys(bus).some(k => !['reverb','delay'].includes(k)) || (!bus.reverb && !bus.delay)) errors.push('effect requires reverb or delay bus settings');
    if (bus?.reverb) {
      const r = bus.reverb;
      if (!record(r) || Object.keys(r).some(k => !['type','decay','predelayMs','damp','hpfHz','mixGainDb','size'].includes(k)) || !['room','plate','hall'].includes(r.type) || ![[r.decay,.1,30],[r.predelayMs,0,500],[r.damp,0,1],[r.hpfHz,20,1000],[r.mixGainDb,-60,12],[r.size,.25,2]].every(([v,a,b]) => finite(v) && v >= a && v <= b)) errors.push('invalid reverb bus');
    }
    if (bus?.delay) {
      const d = bus.delay;
      if (!record(d) || Object.keys(d).some(k => !['division','feedback','toneHz','pingpong'].includes(k)) || !/^1\/(1|2|4|8|16|32|64)(d|t)?$/.test(d.division ?? '') || !finite(d.feedback) || d.feedback < 0 || d.feedback > .95 || !finite(d.toneHz) || d.toneHz < 20 || d.toneHz > 20000 || typeof d.pingpong !== 'boolean') errors.push('invalid delay bus');
    }
  } else errors.push('recipe type must be native, wam, sampler or effect');
  return errors;
}

export function assertEssence(value, source = 'essence') {
  const errors = validateEssence(value);
  if (errors.length) throw new Error(`${source}: ${errors.join('; ')}`);
  return value;
}
