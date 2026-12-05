import React, { useEffect, useState } from 'react';
import type { PluginParameter, PluginPin, ProjectDoc, Selection, UiApi } from '../../shared/contract';
import {
  clipName,
  clipSourceLabel,
  formatBarRange,
  formatBpm,
  formatDb,
  formatEngineTitle,
  formatFitMatch,
  formatHz,
  formatLength,
  formatMidiNote,
  formatPan,
  formatParamLabel,
  formatParamValue,
  formatPercent,
  formatPosition,
  formatSampleFormat,
  formatSampleRate,
  formatSeconds,
  itemName,
  laneKindLabel,
  laneName,
  plural,
  reactionLabel,
} from '../format';
import { useSelection } from '../selection';

function Row({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-3 border-b py-1.5 text-xs last:border-b-0 aus-border">
      <dt className="aus-muted shrink-0">{label}</dt>
      <dd
        className={`truncate text-right ${mono ? 'aus-mono' : ''}`}
        style={{ color: 'var(--ct-fg)' }}
        title={value}
      >
        {value}
      </dd>
    </div>
  );
}

function ObjectHeader({ kind, title }: { kind: string; title: string }) {
  return (
    <div className="mb-2 flex flex-col gap-0.5 border-b pb-2 aus-border">
      <span className="aus-muted text-[11px]">{kind}</span>
      <div className="truncate text-[13px] font-semibold" style={{ color: 'var(--ct-fg)' }} title={title}>
        {title}
      </div>
    </div>
  );
}


function PluginParameters({ pin, values, api }: { pin: PluginPin; values: Record<string, unknown>; api?: UiApi }) {
  const [metadata, setMetadata] = useState<PluginParameter[]>([]);
  useEffect(() => {
    let active = true;
    setMetadata([]);
    if (api) void api.get<{ plugins: Array<{ pin: PluginPin; descriptor: { parameters: PluginParameter[] } }> }>(`plugins/${encodeURIComponent(pin.id)}`)
      .then((result) => { if (active) setMetadata(result.plugins.find((item) => item.pin.version === pin.version && item.pin.sha256 === pin.sha256)?.descriptor.parameters ?? []); })
      .catch(() => {});
    return () => { active = false; };
  }, [api, pin.id, pin.version, pin.sha256]);
  return <dl className="mt-2 border-t pt-1.5 aus-border">{Object.entries(values).map(([id, value]) => {
    const definition = metadata.find((param) => param.id === id);
    return <Row key={id} label={definition?.name ?? id} value={`${String(value)}${definition?.unit ? ` ${definition.unit}` : ''}`} mono />;
  })}</dl>;
}

function renderInspectorBody(doc: ProjectDoc, selection: Selection, api?: UiApi): React.ReactElement {
  if (selection.kind === 'clip') {
    const clip = doc.clips.find((c) => c.id === selection.clipId);
    if (!clip) {
      return (
        <div>
          <p className="aus-muted">This clip is no longer in the arrangement.</p>
        </div>
      );
    }
    return (
      <div>
        <ObjectHeader kind="Clip" title={clipName(doc, clip)} />
        <dl>
          <Row label="Track" value={laneName(doc, clip.laneId)} />
          {clipSourceLabel(doc, clip) !== clipName(doc, clip) && <Row label="Source" value={clipSourceLabel(doc, clip)} />}
          <Row label="Position" value={formatPosition(doc, clip.startBeat)} mono />
          <Row label="Length" value={formatLength(doc, clip.lengthBeats)} mono />
          <Row label="Offset" value={formatLength(doc, clip.offsetBeats)} mono />
          <Row label="Loop" value={clip.loop ? 'On' : 'Off'} />
          <Row label="Gain" value={formatDb(clip.gainDb)} mono />
        </dl>
      </div>
    );
  }

  if (selection.kind === 'notes') {
    const pat = doc.patterns.find((p) => p.id === selection.patternId);
    if (!pat) {
      return (
        <div>
          <p className="aus-muted">This pattern is no longer in the project.</p>
        </div>
      );
    }
    const selectedNotes = pat.notes.filter((n) => selection.noteIds.includes(n.id));
    const viaClip = selection.clipId ? doc.clips.find((c) => c.id === selection.clipId) : undefined;
    return (
      <div>
        <ObjectHeader kind={selectedNotes.length === 1 ? 'Note' : 'Notes'} title={pat.name} />
        <dl>
          <Row label="Pattern" value={pat.name} />
          <Row label="Count" value={plural(selectedNotes.length, 'note')} mono />
          {viaClip && <Row label="Clip" value={clipName(doc, viaClip)} />}
        </dl>
        {selectedNotes.length > 0 && (
          <ol aria-label="Selected notes" className="mt-2 space-y-1 border-t pt-2 aus-border">
            {selectedNotes.slice(0, 12).map((n) => (
              <li
                key={n.id}
                data-agent-id={n.id}
                className="aus-mono flex items-center justify-between gap-2 text-[11px]"
              >
                <span className="font-medium">{formatMidiNote(n.pitch)}</span>
                <span className="aus-muted truncate">
                  {formatPosition(doc, n.startBeat)} · {formatLength(doc, n.durBeats)} · {formatPercent(n.velocity)}
                </span>
              </li>
            ))}
            {selectedNotes.length > 12 && (
              <li className="aus-muted text-[11px]">… {plural(selectedNotes.length - 12, 'more note')}</li>
            )}
          </ol>
        )}
      </div>
    );
  }

  if (selection.kind === 'time_range') {
    const laneNames = (selection.laneIds ?? []).map((id) => laneName(doc, id));
    return (
      <div>
        <ObjectHeader
          kind="Time range"
          title={formatBarRange(doc, selection.startBeat, selection.endBeat, true)}
        />
        <dl>
          <Row label="Start" value={formatPosition(doc, selection.startBeat)} mono />
          <Row label="End" value={formatPosition(doc, selection.endBeat)} mono />
          <Row label="Length" value={formatLength(doc, selection.endBeat - selection.startBeat)} mono />
          <Row
            label="Time"
            value={`${formatSeconds(selection.startSec)}–${formatSeconds(selection.endSec)}`}
            mono
          />
          {laneNames.length > 0 && <Row label="Tracks" value={laneNames.join(', ')} />}
        </dl>
      </div>
    );
  }

  if (selection.kind === 'sample_range') {
    const sample = doc.samples.find((s) => s.id === selection.sampleId);
    const matchingSlice = sample?.slices.find(
      (sl) =>
        Math.abs(sl.startSec - selection.startSec) < 1e-4 &&
        Math.abs(sl.endSec - selection.endSec) < 1e-4,
    );
    if (matchingSlice && sample) {
      const sliceTitle = matchingSlice.name ?? `Slice ${sample.slices.indexOf(matchingSlice) + 1}`;
      return (
        <div>
          <ObjectHeader kind="Slice" title={sliceTitle} />
          <dl>
            <Row label="Sample" value={sample.name} />
            <Row
              label="Range"
              value={`${formatSeconds(matchingSlice.startSec)}–${formatSeconds(matchingSlice.endSec)}`}
              mono
            />
            <Row
              label="Duration"
              value={formatSeconds(matchingSlice.endSec - matchingSlice.startSec)}
              mono
            />
            {matchingSlice.gainDb !== undefined && (
              <Row label="Gain" value={formatDb(matchingSlice.gainDb)} mono />
            )}
          </dl>
        </div>
      );
    }
    return (
      <div>
        <ObjectHeader kind="Sample range" title={sample?.name ?? 'Sample'} />
        <dl>
          <Row
            label="Range"
            value={`${formatSeconds(selection.startSec)}–${formatSeconds(selection.endSec)}`}
            mono
          />
          <Row label="Duration" value={formatSeconds(selection.endSec - selection.startSec)} mono />
          {sample && (
            <Row
              label="Format"
              value={formatSampleFormat(sample.sampleRate, sample.channels)}
              mono
            />
          )}
        </dl>
      </div>
    );
  }

  if (selection.kind === 'spectrogram_region') {
    const sample = doc.samples.find((s) => s.id === selection.sampleId);
    return (
      <div>
        <ObjectHeader kind="Spectrogram region" title={sample?.name ?? 'Sample'} />
        <dl>
          <Row
            label="Time"
            value={`${formatSeconds(selection.startSec)}–${formatSeconds(selection.endSec)}`}
            mono
          />
          <Row
            label="Frequency"
            value={`${formatHz(selection.lowHz)}–${formatHz(selection.highHz)}`}
            mono
          />
        </dl>
      </div>
    );
  }

  if (selection.kind === 'ui_region') return <p className="aus-muted">UI area</p>;

  // selection.kind === 'item'
  const id = selection.targetId;

  const lane = doc.lanes.find((l) => l.id === id);
  if (lane) {
    return (
      <div>
        <ObjectHeader kind="Track" title={lane.name} />
        <dl data-agent-id="inspector-mix">
          <Row label="Type" value={laneKindLabel(lane)} />
          {lane.instrumentId && <Row label="Instrument" value={itemName(doc, lane.instrumentId)} />}
          <Row label="Gain" value={formatDb(lane.gainDb)} mono />
          <Row label="Pan" value={formatPan(lane.pan)} mono />
          {lane.mute && <div>● Muted</div>}
          {lane.hpfHz !== undefined && <Row label="High-pass" value={formatHz(lane.hpfHz)} mono />}
        </dl>
        {lane.inserts?.map((insert) => <div key={insert.slot}>
          <dl><Row label={`Insert ${insert.slot}`} value={`${insert.plugin.id}@${insert.plugin.version}`} /></dl>
          <PluginParameters pin={insert.plugin} values={insert.params} api={api} />
        </div>)}
      </div>
    );
  }

  const inst = doc.instruments.find((i) => i.id === id);
  if (inst) {
    const paramEntries = Object.entries(inst.params);
    return (
      <div>
        <ObjectHeader kind="Instrument" title={inst.name} />
        <dl>
          <Row label="Engine" value={formatEngineTitle(inst.engine)} />
          <Row label="Version" value={String(inst.version)} mono />
          {inst.source?.sampleId && (
            <Row label="Fitted from" value={itemName(doc, inst.source.sampleId)} />
          )}
          {inst.source?.fitError !== undefined && (
            <Row label="Fit" value={formatFitMatch(inst.source.fitError)} mono />
          )}
        </dl>
        {inst.plugin ? <PluginParameters pin={inst.plugin} values={inst.params} api={api} /> : paramEntries.length > 0 && (
          <dl className="mt-2 border-t pt-1.5 aus-border">
            {paramEntries.slice(0, 10).map(([k, v]) => (
              <Row
                key={k}
                label={formatParamLabel(k)}
                value={formatParamValue(k, v)}
                mono={typeof v !== 'string' && typeof v !== 'boolean'}
              />
            ))}
          </dl>
        )}
      </div>
    );
  }

  const sample = doc.samples.find((s) => s.id === id);
  if (sample) {
    return (
      <div>
        <ObjectHeader kind="Sample" title={sample.name} />
        <dl>
          <Row label="Duration" value={formatSeconds(sample.durationSec)} mono />
          <Row label="Format" value={formatSampleFormat(sample.sampleRate, sample.channels)} mono />
          {sample.rootNote !== undefined && (
            <Row label="Root note" value={formatMidiNote(sample.rootNote)} mono />
          )}
          {sample.trim && (
            <Row
              label="Trim"
              value={`${formatSeconds(sample.trim.startSec)}–${formatSeconds(sample.trim.endSec)}`}
              mono
            />
          )}
          {sample.loop && (
            <Row
              label="Loop"
              value={`${formatSeconds(sample.loop.startSec)}–${formatSeconds(sample.loop.endSec)}`}
              mono
            />
          )}
          <Row label="Slices" value={plural(sample.slices.length, 'slice')} mono />
          {sample.tags.length > 0 && (
            <Row label="Tags" value={sample.tags.map(reactionLabel).join(', ')} />
          )}
        </dl>
      </div>
    );
  }

  for (const smp of doc.samples) {
    const sliceIdx = smp.slices.findIndex((sl) => sl.id === id);
    if (sliceIdx >= 0) {
      const slice = smp.slices[sliceIdx];
      return (
        <div>
          <ObjectHeader kind="Slice" title={slice.name ?? `Slice ${sliceIdx + 1}`} />
          <dl>
            <Row label="Sample" value={smp.name} />
            <Row
              label="Range"
              value={`${formatSeconds(slice.startSec)}–${formatSeconds(slice.endSec)}`}
              mono
            />
            <Row label="Duration" value={formatSeconds(slice.endSec - slice.startSec)} mono />
            {slice.gainDb !== undefined && <Row label="Gain" value={formatDb(slice.gainDb)} mono />}
          </dl>
        </div>
      );
    }
  }

  const pattern = doc.patterns.find((p) => p.id === id);
  if (pattern) {
    return (
      <div>
        <ObjectHeader kind="Pattern" title={pattern.name} />
        <dl>
          {pattern.instrumentId && (
            <Row label="Instrument" value={itemName(doc, pattern.instrumentId)} />
          )}
          <Row label="Length" value={formatLength(doc, pattern.lengthBeats)} mono />
          <Row label="Notes" value={plural(pattern.notes.length, 'note')} mono />
        </dl>
      </div>
    );
  }

  const section = doc.sections.find((s) => s.id === id);
  if (section) {
    return (
      <div>
        <ObjectHeader kind="Section" title={section.name} />
        <dl>
          <Row
            label="Range"
            value={formatBarRange(doc, section.startBeat, section.endBeat, true)}
            mono
          />
          <Row label="Length" value={formatLength(doc, section.endBeat - section.startBeat)} mono />
        </dl>
      </div>
    );
  }

  return (
    <div>
      <p className="aus-muted">Item not found in this revision.</p>
    </div>
  );
}

export interface InspectorSectionProps {
  doc: ProjectDoc;
  selectionOverride?: Selection | null;
  api?: UiApi;
}

/**
 * Strictly read-only inspector for the selected domain object (CONTRACT §14.8).
 * Names in sans and values in mono with units via format.ts.
 * Renders zero inputs/selects/textareas/forms.
 */
export function InspectorSection({ doc, selectionOverride, api }: InspectorSectionProps): React.ReactElement {
  const storeSelection = useSelection((s) => s.selection);
  const selection = selectionOverride !== undefined ? selectionOverride : storeSelection;

  return (
    <section aria-label="Inspector" className="text-xs">
      {selection ? (
        renderInspectorBody(doc, selection, api)
      ) : (
        <div className="flex flex-col gap-3">
          <div>
            <ObjectHeader kind="Project" title={doc.title} />
            <dl>
              <Row label="Tempo" value={formatBpm(doc.tempo.bpm)} mono />
              <Row label="Time signature" value={`${doc.tempo.sig[0]}/${doc.tempo.sig[1]}`} mono />
              <Row label="Length" value={plural(doc.bars, 'bar')} mono />
              <Row label="Sample rate" value={formatSampleRate(doc.sampleRate)} mono />
              <Row label="Tracks" value={plural(doc.lanes.length, 'track')} mono />
            </dl>
          </div>
          <p className="aus-muted">
            Select a clip, note, track, instrument, sample, or slice to inspect values.
          </p>
        </div>
      )}
    </section>
  );
}
