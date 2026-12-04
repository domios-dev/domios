import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

function flagStr(flags, name) {
  const v = flags[name];
  if (Array.isArray(v)) return v[v.length - 1];
  return typeof v === 'string' ? v : undefined;
}

function flagBool(flags, name) {
  const v = flags[name];
  return v === true || v === 'true' || v === '1';
}

function buildQuery(entries) {
  const qs = new URLSearchParams();
  for (const [k, v] of entries) {
    if (v !== undefined && v !== null && v !== '') {
      qs.set(k, String(v));
    }
  }
  const s = qs.toString();
  return s ? `?${s}` : '';
}

export default {
  nouns: {
    analysis: {
      summary: 'Read sound analysis (numbers, spectrogram/waveform PNGs) and fit matching instruments',
      verbs: {
        show: {
          summary: 'Print the sound analysis text (or JSON) for a sample or slice',
          usage:
            'aus analysis show <smpId[:slcId]> [--detail summary|standard|full] [--range <s>..<s>] [--max-lines N] [--max-chars N] [--refresh] [--json]',
          flags: ['max_lines', 'max_chars'],
          examples: [
            'aus analysis show smp1',
            'aus analysis show smp1 --detail summary',
            'aus analysis show smp1:slc2 --range 0.1s..0.8s --max-lines 12',
            'aus analysis show smp1 --json',
          ],
          async run(args, api) {
            const project = api.requireProject();
            const target = args._[0];
            if (!target) {
              api.fail('Missing sample id: usage: aus analysis show <smpId[:slcId]>', 2);
            }
            const encodedId = encodeURIComponent(target);
            const refresh = flagBool(args.flags, 'refresh') ? '1' : undefined;
            const range = flagStr(args.flags, 'range');

            if (api.json) {
              const q = buildQuery([
                ['range', range],
                ['refresh', refresh],
              ]);
              const data = await api.get(`projects/${encodeURIComponent(project)}/samples/${encodedId}/analysis.json${q}`);
              api.print(data);
              return;
            }

            const q = buildQuery([
              ['detail', flagStr(args.flags, 'detail')],
              ['range', range],
              ['max_lines', flagStr(args.flags, 'max-lines') ?? flagStr(args.flags, 'max_lines')],
              ['max_chars', flagStr(args.flags, 'max-chars') ?? flagStr(args.flags, 'max_chars')],
              ['refresh', refresh],
            ]);
            const text = await api.getText(
              `projects/${encodeURIComponent(project)}/samples/${encodedId}/analysis.txt${q}`,
            );
            api.print(text, text.replace(/\n$/, ''));
          },
        },

        png: {
          summary: 'Render a spectrogram or waveform PNG for a sample',
          usage:
            'aus analysis png <smpId[:slcId]> --kind spectrogram|waveform [--range <s>..<s>] [--w N] [--h N] [--out <path>] [--json]',
          flags: ['width', 'height'],
          examples: [
            'aus analysis png smp1 --kind spectrogram --out spec.png',
            'aus analysis png smp1 --kind waveform --range 0.5..1.5 --w 1024 --h 160 --out wave.png',
          ],
          async run(args, api) {
            const project = api.requireProject();
            const target = args._[0];
            if (!target) {
              api.fail('Missing sample id: usage: aus analysis png <smpId> --kind spectrogram|waveform', 2);
            }
            const kind = flagStr(args.flags, 'kind') ?? 'spectrogram';
            if (kind !== 'spectrogram' && kind !== 'waveform') {
              api.fail(`Invalid --kind "${kind}"; expected spectrogram or waveform`, 2);
            }
            const range = flagStr(args.flags, 'range');
            const q = buildQuery([
              ['range', range],
              ['w', flagStr(args.flags, 'w') ?? flagStr(args.flags, 'width')],
              ['h', flagStr(args.flags, 'h') ?? flagStr(args.flags, 'height')],
            ]);
            const bytes = await api.getBytes(
              `projects/${encodeURIComponent(project)}/samples/${encodeURIComponent(target)}/${kind}.png${q}`,
            );

            const rawOut = flagStr(args.flags, 'out');
            const outPath = rawOut ? path.resolve(api.cwd || process.cwd(), rawOut) : undefined;
            if (outPath) {
              const dir = path.dirname(outPath);
              if (dir && dir !== '.') {
                await mkdir(dir, { recursive: true });
              }
              await writeFile(outPath, bytes);
            }

            const result = {
              sampleId: target,
              kind,
              ...(range ? { range } : {}),
              bytes: bytes.byteLength,
              ...(outPath ? { out: outPath } : {}),
            };
            const human = outPath
              ? `wrote ${kind} PNG for ${target} (${bytes.byteLength} bytes) to ${outPath}`
              : `rendered ${kind} PNG for ${target} (${bytes.byteLength} bytes)`;
            api.print(result, human);
          },
        },

        fit: {
          summary: 'Fit a matching instrument patch from a sample analysis',
          usage:
            'aus analysis fit <smpId[:slcId]> [--range <s>..<s>] [--engine auto|additive|wavetable|fm|subtractive|sampler] [--name "<name>"] [--dry-run] [--expect-rev N] [--json]',
          examples: [
            'aus analysis fit smp1 --engine auto --name "Matched tone"',
            'aus analysis fit smp1 --range 1.0..1.8 --engine additive --name "Bell fit"',
          ],
          async run(args, api) {
            const project = api.requireProject();
            const target = args._[0];
            if (!target) {
              api.fail('Missing sample id: usage: aus analysis fit <smpId> [--range <s>..<s>] [--engine auto] [--name "..."]', 2);
            }
            const engine = flagStr(args.flags, 'engine') ?? 'auto';
            const allowedEngines = new Set(['auto', 'additive', 'wavetable', 'fm', 'subtractive', 'sampler']);
            if (!allowedEngines.has(engine)) {
              api.fail(
                `Invalid --engine "${engine}"; expected auto, additive, wavetable, fm, subtractive, or sampler`,
                2,
              );
            }

            const name = flagStr(args.flags, 'name');
            const range = flagStr(args.flags, 'range');
            const dryRun = flagBool(args.flags, 'dry-run');
            const expectRevRaw = flagStr(args.flags, 'expect-rev');
            const expectedRevision = expectRevRaw !== undefined ? Number(expectRevRaw) : undefined;
            if (expectRevRaw !== undefined && !Number.isInteger(expectedRevision)) {
              api.fail(`Invalid --expect-rev "${expectRevRaw}"; expected an integer`, 2);
            }

            const res = await api.post(`projects/${encodeURIComponent(project)}/analysis/fit`, {
              sampleId: target,
              ...(api.actor ? { actor: api.actor } : {}),
              ...(range ? { range } : {}),
              engine,
              ...(name ? { name } : {}),
              ...(dryRun ? { dryRun: true } : {}),
              ...(expectedRevision !== undefined ? { expectedRevision } : {}),
            });

            // Optionally fetch C's patch text when the synth route is available
            let patchText = null;
            if (!dryRun && res && res.instrumentId) {
              try {
                patchText = await api.getText(
                  `projects/${encodeURIComponent(project)}/instruments/${encodeURIComponent(res.instrumentId)}/patch.txt`,
                );
              } catch {
                patchText = null;
              }
            }

            const payload = patchText ? { ...res, patchText } : res;
            const lines = [];
            const idPart = res.instrumentId ?? '+';
            const errPart =
              res.verified && res.fitError !== null && res.fitError !== undefined
                ? `fit_error=${Number(res.fitError).toFixed(4)}`
                : 'fit not verified (synth engine unavailable)';
            lines.push(`${dryRun ? 'dry-run ' : ''}fitted ${idPart} "${res.name}" engine=${res.engine} (${errPart})`);
            if (patchText) {
              lines.push(patchText.trimEnd());
            }

            api.print(payload, lines.join('\n'));
          },
        },
      },
    },
  },
};
