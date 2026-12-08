// Plain ESM CLI module for the agent perception domain (`aus describe`, `aus look`).
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

async function writeAtomicLocal(filePath, bytes) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await fs.writeFile(tmp, bytes);
  await fs.rename(tmp, filePath);
}

function resolveOutPath(outFlag, api) {
  if (!outFlag) return undefined;
  return path.resolve(api.cwd || process.cwd(), outFlag);
}

function resolveSampleOutPaths(outAbs) {
  if (/\.spectrogram\.png$/i.test(outAbs)) {
    return {
      specOut: outAbs,
      waveOut: outAbs.replace(/\.spectrogram\.png$/i, '.waveform.png'),
    };
  }
  if (/\.png$/i.test(outAbs)) {
    return {
      specOut: outAbs,
      waveOut: outAbs.replace(/\.png$/i, '.waveform.png'),
    };
  }
  return {
    specOut: `${outAbs}.spectrogram.png`,
    waveOut: `${outAbs}.waveform.png`,
  };
}

function flagString(flags, key) {
  const v = flags[key];
  if (typeof v === 'string') return v;
  if (Array.isArray(v) && v.length > 0) return String(v[v.length - 1]);
  return undefined;
}

function parseDimFlag(flags, keys, api) {
  for (const key of keys) {
    const raw = flagString(flags, key);
    if (raw !== undefined) {
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 32 || n > 4096) {
        api.fail(`Flag --${key} must be an integer between 32 and 4096.`, 2);
      }
      return n;
    }
  }
  return undefined;
}

export default {
  nouns: {
    describe: {
      summary: 'Print the compact @aus-sheet 1 track sheet (structure, key, chords, grid, energy, findings).',
      verbs: {
        default: {
          summary: 'Describe the active project in @aus-sheet 1 read-only text form.',
          usage: 'aus describe [--bars a..b] [--lane <id>] [--detail summary|standard|full] [--rev N] [--max-lines N] [--max-chars N] [--project <slug>] [--json]',
          examples: [
            'aus describe',
            'aus describe --detail full --bars 1..5',
            'aus describe --detail summary --max-lines 20',
            'aus describe --rev 12 --json',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const qs = new URLSearchParams();
            const detail = flagString(args.flags, 'detail');
            const bars = flagString(args.flags, 'bars');
            const lane = flagString(args.flags, 'lane');
            const rev = flagString(args.flags, 'rev');
            const maxLines = flagString(args.flags, 'max-lines');
            const maxChars = flagString(args.flags, 'max-chars');

            if (detail) qs.set('detail', detail);
            if (bars) qs.set('bars', bars);
            if (lane) qs.set('lane', lane);
            if (rev) qs.set('rev', rev);
            if (maxLines) qs.set('max_lines', maxLines);
            if (maxChars) qs.set('max_chars', maxChars);
            const q = qs.toString() ? `?${qs.toString()}` : '';

            if (api.json) {
              const data = await api.get(`projects/${encodeURIComponent(slug)}/describe.json${q}`);
              api.print(data);
              return;
            }
            const text = await api.getText(`projects/${encodeURIComponent(slug)}/describe.txt${q}`);
            api.print({ text }, () => text.trimEnd());
          },
        },
      },
    },

    look: {
      summary: 'Render deterministic labelled PNG images of arrangement, pattern, mix, or sample.',
      verbs: {
        curves: {
          summary: 'Plot the effective pitch of each native voice.',
          usage: 'aus look curves --bars <a..b> [--lanes <ids>] [--w 960] [--h 420] [--out <path>] [--project <slug>] [--json]',
          flags: ['width', 'height'],
          examples: ['aus look curves --bars 1..5 --lanes lane1 --out ./curves.png'],
          async run(args, api) {
            const slug = api.requireProject();
            const bars = flagString(args.flags, 'bars');
            if (!bars) api.fail('Flag --bars is required.', 2);
            const body = { bars };
            const lanes = flagString(args.flags, 'lanes');
            if (lanes) body.lanes = lanes;
            const w = parseDimFlag(args.flags, ['w', 'width'], api), h = parseDimFlag(args.flags, ['h', 'height'], api);
            if (w !== undefined) body.width = w;
            if (h !== undefined) body.height = h;
            const outAbs = resolveOutPath(flagString(args.flags, 'out'), api);
            if (outAbs) body.inline = true;
            const res = await api.post(`projects/${encodeURIComponent(slug)}/look/curves`, body);
            let payload = res;
            if (outAbs) {
              const { pngBase64, ...rest } = res;
              await writeAtomicLocal(outAbs, Buffer.from(pngBase64, 'base64'));
              payload = { ...rest, path: outAbs, absolutePath: outAbs, out: outAbs };
            }
            api.print(payload, () => `wrote ${payload.absolutePath || payload.path} (${payload.width}x${payload.height}, ${payload.bytes} bytes, rev ${payload.revision})`);
          },
        },
        arrangement: {
          summary: 'Write a labelled arrangement PNG (lanes, clips, sections, question pins, bar numbers).',
          usage: 'aus look arrangement [--bars a..b] [--w 960] [--h 360] [--out <path>] [--project <slug>] [--json]',
          flags: ['width', 'height'],
          examples: [
            'aus look arrangement',
            'aus look arrangement --bars 1..9 --out ./arrangement.png',
            'aus look arrangement --bars 1..9 --w 1200 --h 400 --json',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const body = {};
            const bars = flagString(args.flags, 'bars');
            if (bars) body.bars = bars;
            const w = parseDimFlag(args.flags, ['w', 'width'], api);
            const h = parseDimFlag(args.flags, ['h', 'height'], api);
            if (w !== undefined) body.width = w;
            if (h !== undefined) body.height = h;
            const outAbs = resolveOutPath(flagString(args.flags, 'out'), api);
            if (outAbs) body.inline = true;

            const res = await api.post(`projects/${encodeURIComponent(slug)}/look/arrangement`, body);
            let payload = res;
            if (outAbs) {
              const { pngBase64, ...rest } = res;
              await writeAtomicLocal(outAbs, Buffer.from(pngBase64, 'base64'));
              payload = { ...rest, path: outAbs, absolutePath: outAbs, out: outAbs };
            }
            const shownPath = payload.absolutePath || payload.path;
            api.print(
              payload,
              () => `wrote ${shownPath} (${payload.width}x${payload.height}, ${payload.bytes} bytes, rev ${payload.revision})`,
            );
          },
        },

        pattern: {
          summary: 'Write a labelled piano-roll PNG for a pattern (note names on left, velocity as brightness).',
          usage: 'aus look pattern <patId> [--w 800] [--h 320] [--out <path>] [--project <slug>] [--json]',
          flags: ['width', 'height'],
          examples: [
            'aus look pattern pat1',
            'aus look pattern pat1 --out ./pat1.png',
            'aus look pattern pat2 --w 1000 --h 400 --json',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const patId = args._[0];
            if (!patId) api.fail('Missing pattern id; usage: aus look pattern <patId>.', 2);
            const body = {};
            const w = parseDimFlag(args.flags, ['w', 'width'], api);
            const h = parseDimFlag(args.flags, ['h', 'height'], api);
            if (w !== undefined) body.width = w;
            if (h !== undefined) body.height = h;
            const outAbs = resolveOutPath(flagString(args.flags, 'out'), api);
            if (outAbs) body.inline = true;

            const res = await api.post(
              `projects/${encodeURIComponent(slug)}/look/pattern/${encodeURIComponent(patId)}`,
              body,
            );
            let payload = res;
            if (outAbs) {
              const { pngBase64, ...rest } = res;
              await writeAtomicLocal(outAbs, Buffer.from(pngBase64, 'base64'));
              payload = { ...rest, path: outAbs, absolutePath: outAbs, out: outAbs };
            }
            const shownPath = payload.absolutePath || payload.path;
            api.print(
              payload,
              () => `wrote ${shownPath} (${payload.width}x${payload.height}, ${payload.bytes} bytes, rev ${payload.revision})`,
            );
          },
        },

        mix: {
          summary: 'Write a combined spectrogram + waveform PNG of the rendered mix or a named stem with bar grid and section names.',
          usage: 'aus look mix [--rev N] [--stem <name>] [--bars a..b] [--w 960] [--h 420] [--out <path>] [--project <slug>] [--json]',
          flags: ['width', 'height'],
          examples: [
            'aus look mix',
            'aus look mix --bars 1..9 --out ./mix.png',
            'aus look mix --stem bass --bars 1..5 --w 1000 --h 420',
            'aus look mix --rev 5 --json',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const body = {};
            const rev = flagString(args.flags, 'rev');
            const stem = flagString(args.flags, 'stem');
            const bars = flagString(args.flags, 'bars');
            if (rev !== undefined) {
              const n = Number(rev);
              if (!Number.isInteger(n) || n < 0) api.fail('Flag --rev must be a non-negative integer.', 2);
              body.rev = n;
            }
            if (stem) body.stem = stem;
            if (bars) body.bars = bars;
            const w = parseDimFlag(args.flags, ['w', 'width'], api);
            const h = parseDimFlag(args.flags, ['h', 'height'], api);
            if (w !== undefined) body.width = w;
            if (h !== undefined) body.height = h;
            const outAbs = resolveOutPath(flagString(args.flags, 'out'), api);
            if (outAbs) body.inline = true;

            const res = await api.post(`projects/${encodeURIComponent(slug)}/look/mix`, body);
            let payload = res;
            if (outAbs) {
              const { pngBase64, ...rest } = res;
              await writeAtomicLocal(outAbs, Buffer.from(pngBase64, 'base64'));
              payload = { ...rest, path: outAbs, absolutePath: outAbs, out: outAbs };
            }
            const shownPath = payload.absolutePath || payload.path;
            api.print(
              payload,
              () =>
                `wrote ${shownPath} (${payload.width}x${payload.height}, ${payload.bytes} bytes, render rev ${payload.renderRevision}${payload.stem ? `, stem=${payload.stem}` : ''})`,
            );
          },
        },

        sample: {
          summary: 'Write deterministic spectrogram and waveform PNGs for a sample or slice.',
          usage: 'aus look sample <smpId> [--slice <slcId>] [--w 800] [--h 256] [--out <path>] [--project <slug>] [--json]',
          flags: ['width', 'height'],
          examples: [
            'aus look sample smp1',
            'aus look sample smp1 --out ./smp1',
            'aus look sample smp1 --slice slc2 --w 640 --h 200 --json',
          ],
          async run(args, api) {
            const slug = api.requireProject();
            const smpId = args._[0];
            if (!smpId) api.fail('Missing sample id; usage: aus look sample <smpId>.', 2);
            const body = {};
            const sliceId = flagString(args.flags, 'slice');
            if (sliceId) body.sliceId = sliceId;
            const w = parseDimFlag(args.flags, ['w', 'width'], api);
            const h = parseDimFlag(args.flags, ['h', 'height'], api);
            if (w !== undefined) body.width = w;
            if (h !== undefined) body.height = h;
            const outAbs = resolveOutPath(flagString(args.flags, 'out'), api);
            if (outAbs) body.inline = true;

            const res = await api.post(
              `projects/${encodeURIComponent(slug)}/look/sample/${encodeURIComponent(smpId)}`,
              body,
            );
            let payload = res;
            if (outAbs) {
              const { specOut, waveOut } = resolveSampleOutPaths(outAbs);
              const { pngBase64: specB64, ...specRest } = res.spectrogram;
              const { pngBase64: waveB64, ...waveRest } = res.waveform;
              await Promise.all([
                writeAtomicLocal(specOut, Buffer.from(specB64, 'base64')),
                writeAtomicLocal(waveOut, Buffer.from(waveB64, 'base64')),
              ]);
              payload = {
                ...res,
                spectrogram: { ...specRest, path: specOut, absolutePath: specOut, out: specOut },
                waveform: { ...waveRest, path: waveOut, absolutePath: waveOut, out: waveOut },
              };
            }
            const specShown = payload.spectrogram.absolutePath || payload.spectrogram.path;
            const waveShown = payload.waveform.absolutePath || payload.waveform.path;
            api.print(payload, () => [
              `wrote ${specShown} (${payload.spectrogram.width}x${payload.spectrogram.height}, ${payload.spectrogram.bytes} bytes, rev ${payload.revision})`,
              `wrote ${waveShown} (${payload.waveform.width}x${payload.waveform.height}, ${payload.waveform.bytes} bytes, rev ${payload.revision})`,
            ].join('\n'));
          },
        },
      },
    },
  },
};
