import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { serve } from '@hono/node-server';
import { afterEach, describe, expect, it } from 'vitest';
import { createServerApp } from '../../server/app';
import { encodeWav } from '../domains/library/core/wav';
import { decodeWav } from '../domains/render/core/wav';
import { parseCliArgs } from './args.mjs';
import { createCliApi } from './http.mjs';
import { runCli, validateFlags } from './main.mjs';
import { loadCliRegistry } from './registry.mjs';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aus-cli-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

function createCaptureStream() {
  let text = '';
  const stream = new Writable({
    write(chunk, _enc, cb) {
      text += chunk.toString();
      cb();
    },
  });
  return {
    stream,
    get text() {
      return text;
    },
  };
}

async function startTestBackend(workspaceDir: string) {
  const bundle = await createServerApp({ workspaceDir });
  let port = 0;
  const server = serve({ fetch: bundle.app.fetch, hostname: '127.0.0.1', port: 0 }, (info: AddressInfo) => {
    port = info.port;
  });
  await new Promise<void>((resolve) => {
    if (port > 0) resolve();
    else server.once('listening', () => resolve());
  });
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    bundle,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function makeFourClickWav(sampleRate = 48000): { bytes: Uint8Array; clicks: number[] } {
  const clicks = [0, 0.5, 1.0, 1.5];
  const frames = sampleRate * 2;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  const decayFrames = Math.round(sampleRate * 0.025);
  for (const t of clicks) {
    const start = Math.round(t * sampleRate);
    for (let k = 0; k < decayFrames && start + k < frames; k += 1) {
      const env = Math.exp(-k / (sampleRate * 0.004));
      const sig =
        0.9 *
        env *
        (0.5 * Math.sin((2 * Math.PI * 180 * k) / sampleRate + 0.5) +
          0.3 * Math.sin((2 * Math.PI * 1400 * k) / sampleRate + 1.1) +
          0.2 * Math.cos((2 * Math.PI * 4200 * k) / sampleRate));
      left[start + k] += sig;
      right[start + k] += sig;
    }
  }
  return { bytes: encodeWav({ sampleRate, channels: [left, right] }, '24'), clicks };
}

describe('CLI registry', () => {
  it('loads only the domain needed for a known command', async () => {
    const nouns = await loadCliRegistry({ noun: 'clip' });
    expect(nouns.has('clip')).toBe(true);
    expect(nouns.has('note')).toBe(false);
    expect(nouns.has('project')).toBe(true);
  });
  it('accepts explicit true and false values for boolean flags', () => {
    expect(parseCliArgs(['lane', 'set', 'lane1', '--solo', 'false'])).toEqual({
      _: ['lane', 'set', 'lane1'],
      flags: { solo: false },
    });
    expect(parseCliArgs(['lane', 'set', 'lane1', '--mute', 'true'])).toEqual({
      _: ['lane', 'set', 'lane1'],
      flags: { mute: true },
    });
    expect(parseCliArgs(['lane', 'set', 'lane1', '--solo'])).toEqual({
      _: ['lane', 'set', 'lane1'],
      flags: { solo: true },
    });
  });

  it('fails a mutating command with one stderr line after retry exhaustion and no unsettled top-level await noise', () => {
    const child = spawnSync(process.execPath, [path.resolve(import.meta.dirname, '../../bin/aus.mjs'), 'note', 'add', 'pat1', 'C4@1:1/1b', '--project', 'demo'], {
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, AUS_URL: 'http://127.0.0.1:1', AUS_RETRY_BUDGET_MS: '30' },
    });
    expect(child.status).toBe(3);
    expect(child.stderr.trim().split(/\r?\n/)).toHaveLength(1);
    expect(child.stderr).not.toContain('Detected unsettled top-level await');
  });

  it('warns when render output is silent but the project has clips and empty referenced patterns', async () => {
    const stderr = createCaptureStream();
    const api = createCliApi({
      baseUrl: 'http://audio.test',
      project: 'demo',
      stderr: stderr.stream as unknown as typeof process.stderr,
      fetchImpl: async (url) => {
        if (String(url).endsWith('/render')) {
          return new Response(JSON.stringify({ loudnessLufs: -120 }), { status: 200 });
        }
        return new Response(JSON.stringify({
          lanes: [{ id: 'lane1', mute: false }],
          patterns: [{ id: 'pat1', notes: [] }],
          clips: [{ id: 'clip78', laneId: 'lane1', source: { kind: 'pattern', patternId: 'pat1' } }],
        }), { status: 200 });
      },
    });
    await api.post('projects/demo/render', { wait: true });
    expect(stderr.text).toContain('warning: render below -70 LUFS; reason=empty patterns in clips clip78 pat1');
  });

  it('loads core + library nouns and fails on duplicate noun names', async () => {
    const nouns = await loadCliRegistry();
    expect(nouns.has('status')).toBe(true);
    expect(nouns.has('doctor')).toBe(true);
    expect(nouns.has('sample')).toBe(true);
    expect(nouns.has('slice')).toBe(true);
    expect(nouns.has('open')).toBe(true);

    await expect(
      loadCliRegistry({
        extraModules: [{ nouns: { sample: { summary: 'dup', verbs: {} } } }],
      }),
    ).rejects.toThrow(/Duplicate CLI noun "sample"/);
  });
});

describe('CLI end-to-end against in-process backend', () => {
  it('discovers via AUS_URL, handles doctor, sample import/reuse, slice auto, 409 error, undo, and unreachable exit 3', async () => {
    const dir = await makeTempDir();
    const backend = await startTestBackend(dir);

    const exec = async (argv: string[], extraEnv: Record<string, string> = {}) => {
      const out = createCaptureStream();
      const err = createCaptureStream();
      const code = await runCli(argv, {
        env: { ...process.env, AUS_URL: backend.baseUrl, ...extraEnv },
        cwd: dir,
        stdout: out.stream,
        stderr: err.stream,
      });
      return { code, stdout: out.text, stderr: err.text };
    };

    try {
      // 1. aus doctor --json
      const docRes = await exec(['doctor', '--json']);
      expect(docRes.code).toBe(0);
      const doctorJson = JSON.parse(docRes.stdout);
      expect(doctorJson.ok).toBe(true);
      expect(doctorJson.backend.ok).toBe(true);
      expect(doctorJson.backend.source).toBe('AUS_URL');
      expect(doctorJson.config.valid).toBe(true);

      // 2. Create project & auto-select as the only project
      const newRes = await exec(['project', 'new', 'demo', '--title', 'Demo Loop', '--json']);
      expect(newRes.code).toBe(0);
      expect(JSON.parse(newRes.stdout).slug).toBe('demo');

      // 3. Import generated 48kHz stereo 24-bit WAV via aus sample add
      const { bytes: wavBytes, clicks } = makeFourClickWav(48000);
      const expectedSha = crypto.createHash('sha256').update(wavBytes).digest('hex');
      const wavPath = path.join(dir, 'clicks.wav');
      await fs.writeFile(wavPath, wavBytes);

      const add1 = await exec(['sample', 'add', wavPath, '--json']);
      expect(add1.code).toBe(0);
      const add1Json = JSON.parse(add1.stdout);
      expect(add1Json.sample.id).toBe('smp1');
      expect(add1Json.sample.durationSec).toBeCloseTo(2.0, 5);
      expect(add1Json.sample.channels).toBe(2);
      expect(add1Json.sample.sampleRate).toBe(48000);
      expect(add1Json.sample.sha256).toBe(expectedSha);
      expect(add1Json.reusedMedia).toBe(false);

      // Re-importing same bytes reuses the same media file
      const add2 = await exec(['sample', 'add', wavPath, '--name', 'clicks-copy.wav', '--json']);
      expect(add2.code).toBe(0);
      const add2Json = JSON.parse(add2.stdout);
      expect(add2Json.sample.file).toBe(add1Json.sample.file);
      expect(add2Json.reusedMedia).toBe(true);

      // 4. aus slice auto smp1 creates 4 slices within 5 ms of clicks
      const sliceRes = await exec(['slice', 'auto', 'smp1', '--min-gap', '0.08', '--json']);
      expect(sliceRes.code).toBe(0);
      const sliceJson = JSON.parse(sliceRes.stdout);
      expect(sliceJson.slices).toHaveLength(4);
      for (let i = 0; i < clicks.length; i += 1) {
        expect(Math.abs(sliceJson.slices[i].startSec - clicks[i])).toBeLessThanOrEqual(0.005);
      }

      // 5. 409 revision_conflict exact message
      const conflictRes = await exec(['project', 'set', '--bpm', '130', '--expect-rev', '0']);
      expect(conflictRes.code).toBe(1);
      expect(conflictRes.stderr.trim()).toBe(`project changed (rev ${sliceJson.revision}), re-read with aus status`);

      // 6. aus status --json & aus log & aus undo
      const statusRes = await exec(['status', '--json']);
      expect(statusRes.code).toBe(0);
      expect(JSON.parse(statusRes.stdout).counts.slices).toBe(4);

      const undoRes = await exec(['undo', '--json']);
      expect(undoRes.code).toBe(0);
      expect(JSON.parse(undoRes.stdout).revision).toBe(sliceJson.revision + 1);

      // 7. --help works and prints examples
      const helpRes = await exec(['--help']);
      expect(helpRes.code).toBe(0);
      expect(helpRes.stdout).toContain('Examples:');
    } finally {
      await backend.close();
    }

    // 8. Backend down -> exit code 3 with retry note + one-sentence stderr
    const outDown = createCaptureStream();
    const errDown = createCaptureStream();
    const downCode = await runCli(['doctor', '--json'], {
      env: { ...process.env, AUS_URL: backend.baseUrl },
      cwd: dir,
      stdout: outDown.stream,
      stderr: errDown.stream,
      retryBudgetMs: 120,
      retryInitialDelayMs: 30,
    });
    expect(downCode).toBe(3);
    const errLines = errDown.text.trim().split('\n');
    expect(errLines).toHaveLength(1);
    expect(errLines[0]).toContain('backend is unreachable');
  });

  it('runs atomic note replacement, lane clip-range removal, clip listing, and section removal', async () => {
    const dir = await makeTempDir();
    const backend = await startTestBackend(dir);
    const exec = async (argv: string[]) => {
      const out = createCaptureStream();
      const err = createCaptureStream();
      const code = await runCli(argv, {
        env: { ...process.env, AUS_URL: backend.baseUrl }, cwd: dir,
        stdout: out.stream, stderr: err.stream,
      });
      return { code, stdout: out.text, stderr: err.text };
    };
    try {
      expect((await exec(['project', 'new', 'bulk'])).code).toBe(0);
      expect((await exec(['pattern', 'new', '--name', 'riff', '--len', '4bar'])).code).toBe(0);
      expect((await exec(['note', 'add', 'pat1', 'C4@1:1/1b'])).code).toBe(0);
      const notesPath = path.join(dir, 'notes.txt');
      await fs.writeFile(notesPath, 'G#3@1:1/1b v0.9\nB3@1:2/1b v0.8\n', 'utf8');
      const beforeReplace = JSON.parse((await exec(['status', '--json'])).stdout).revision;
      const replace = await exec(['note', 'replace', 'pat1', '--from-file', notesPath, '--json']);
      expect(replace.code, replace.stderr).toBe(0);
      const pattern = JSON.parse((await exec(['pattern', 'show', 'pat1', '--json'])).stdout);
      expect(pattern.notes.map((note: { pitch: number }) => note.pitch)).toEqual([56, 59]);
      expect(JSON.parse((await exec(['status', '--json'])).stdout).revision).toBe(beforeReplace + 1);

      const clear = await exec(['note', 'clear', 'pat1', '--json']);
      expect(clear.code, clear.stderr).toBe(0);
      expect(JSON.parse((await exec(['pattern', 'show', 'pat1', '--json'])).stdout).notes).toEqual([]);

      expect((await exec(['lane', 'add', 'Keys', '--kind', 'instrument'])).code).toBe(0);
      expect((await exec(['clip', 'add', '--lane', 'lane1', '--pat', 'pat1', '--at', '1:1', '--len', '2bar'])).code).toBe(0);
      expect((await exec(['clip', 'add', '--lane', 'lane1', '--pat', 'pat1', '--at', '3:1', '--len', '2bar'])).code).toBe(0);
      const rangeRm = await exec(['clip', 'rm', '--lane', 'lane1', '--range', '1:1..3:1']);
      expect(rangeRm.code, rangeRm.stderr).toBe(0);
      const clips = JSON.parse((await exec(['clip', 'ls', '--lane', 'lane1', '--json'])).stdout);
      expect(clips.map((clip: { startBeat: number }) => clip.startBeat)).toEqual([8]);
      expect((await exec(['section', 'add', 'Intro', '--range', '1:1..2:1'])).code).toBe(0);
      const sectionRm = await exec(['section', 'rm', '--all']);
      expect(sectionRm.code, sectionRm.stderr).toBe(0);
      expect(JSON.parse((await exec(['section', 'ls', '--json'])).stdout)).toEqual([]);
    } finally {
      await backend.close();
    }
  });

  it('aus open --project demo --json builds and runs exact domios app post <id> --handle open_project command', async () => {
    const dir = await makeTempDir();
    const binDir = path.join(dir, 'stub-bin');
    await fs.mkdir(binDir, { recursive: true });
    const logFile = path.join(dir, 'domios-invocations.jsonl');
    const stubScript = path.join(binDir, 'domios-stub.mjs');

    await fs.writeFile(
      stubScript,
      `import fs from 'node:fs';
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + '\\n');
if (args[0] === 'app' && args[1] === 'list') {
  console.log(JSON.stringify([{ app_id: 'app_audio_42', slug: 'audio-studio', serve_url: 'http://127.0.0.1:9999' }]));
} else if (args[0] === 'app' && args[1] === 'post') {
  console.log(JSON.stringify({ ok: true }));
}
`,
      'utf8',
    );

    if (process.platform === 'win32') {
      const cmdWrapper = path.join(binDir, 'domios.cmd');
      await fs.writeFile(cmdWrapper, `@echo off\r\n"${process.execPath}" "${stubScript}" %*\r\n`, 'utf8');
    } else {
      const shWrapper = path.join(binDir, 'domios');
      await fs.writeFile(shWrapper, `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`, 'utf8');
      await fs.chmod(shWrapper, 0o755);
    }

    const out = createCaptureStream();
    const err = createCaptureStream();
    const envWithStub = {
      ...process.env,
      PATH: `${binDir}${path.delimiter}${process.env.PATH || process.env.Path || ''}`,
      Path: `${binDir}${path.delimiter}${process.env.PATH || process.env.Path || ''}`,
    };

    const code = await runCli(['open', '--project', 'demo', '--target', 'smp1', '--json'], {
      env: envWithStub,
      cwd: dir,
      stdout: out.stream,
      stderr: err.stream,
    });
    expect(err.text).toBe('');
    expect(code).toBe(0);

    const parsed = JSON.parse(out.text);
    expect(parsed.ok).toBe(true);
    expect(parsed.appId).toBe('app_audio_42');
    expect(parsed.handle).toBe('open_project');
    expect(parsed.payload).toEqual({ project: 'demo', target: 'smp1' });
    expect(parsed.command).toEqual([
      'domios',
      'app',
      'post',
      'app_audio_42',
      '--handle',
      'open_project',
      '{"project":"demo","target":"smp1"}',
    ]);

    const calls = (await fs.readFile(logFile, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(calls[0]).toEqual(['app', 'list', '--json']);
    expect(calls[1].slice(0, 5)).toEqual(['app', 'post', 'app_audio_42', '--handle', 'open_project']);
  });

  it('rejects unknown flags with exit 2 and did-you-mean, accepts --at on note set, and validates all SKILL.md commands', async () => {
    const dir = await makeTempDir();
    const backend = await startTestBackend(dir);

    const exec = async (argv: string[]) => {
      const out = createCaptureStream();
      const err = createCaptureStream();
      const code = await runCli(argv, {
        env: { ...process.env, AUS_URL: backend.baseUrl },
        cwd: dir,
        stdout: out.stream,
        stderr: err.stream,
      });
      return { code, stdout: out.text, stderr: err.text };
    };

    try {
      // Unknown flag with close typo fails fast with exit 2 and did-you-mean
      const typo = await exec(['note', 'set', 'pat1', 'n1', '--positon', '2:1']);
      expect(typo.code).toBe(2);
      expect(typo.stderr.trim()).toBe('unknown flag --positon for "aus note set"; did you mean --pos?');

      // Semantic suggestion on a verb that only accepts --pos (not --at)
      const customNouns = new Map([
        [
          'demo',
          {
            summary: 'demo',
            verbs: {
              set: {
                summary: 'set',
                usage: 'aus demo set <id> [--pos <bar:beat>] [--dur <d>]',
                async run() {},
              },
            },
          },
        ],
      ]);
      const semOut = createCaptureStream();
      const semErr = createCaptureStream();
      const semCode = await runCli(['demo', 'set', 'x1', '--at', '2:1'], {
        nouns: customNouns,
        stdout: semOut.stream,
        stderr: semErr.stream,
      });
      expect(semCode).toBe(2);
      expect(semErr.text.trim()).toBe('unknown flag --at for "aus demo set"; did you mean --pos?');

      // Unrelated unknown flag fails fast with --help hint
      const bogus = await exec(['project', 'set', '--zzzzzz', '123']);
      expect(bogus.code).toBe(2);
      expect(bogus.stderr.trim()).toBe(
        'unknown flag --zzzzzz for "aus project set"; run "aus project set --help" to see valid flags.',
      );

      // End-to-end: note set accepts --at as an alias of --pos and actually moves the note
      await exec(['project', 'new', 'demo', '--json']);
      await exec(['pattern', 'new', '--name', 'Mel', '--len', '4bar', '--json']);
      await exec(['note', 'add', 'pat1', 'C4@1:1/1b v0.8', '--json']);

      const moveRes = await exec(['note', 'set', 'pat1', 'n1', '--at', '2:2.5', '--dur', '1.5b', '--vel', '0.9', '--json']);
      expect(moveRes.code, moveRes.stderr).toBe(0);

      const showPat = await exec(['pattern', 'show', 'pat1', '--json']);
      expect(showPat.code).toBe(0);
      const pat = JSON.parse(showPat.stdout);
      expect(pat.notes[0].startBeat).toBeCloseTo(5.5, 5);
      expect(pat.notes[0].durBeats).toBeCloseTo(1.5, 5);
      expect(pat.notes[0].velocity).toBeCloseTo(0.9, 5);

      // End-to-end: slice rm accepts both <slcId> and <smpId> <slcId>
      const { bytes: wavBytes } = makeFourClickWav(48000);
      const wavPath = path.join(dir, 'clicks.wav');
      await fs.writeFile(wavPath, wavBytes);
      await exec(['sample', 'add', wavPath, '--json']);
      await exec(['slice', 'add', 'smp1', '0.0', '0.5', '--name', 's1', '--json']);
      await exec(['slice', 'add', 'smp1', '0.5', '1.0', '--name', 's2', '--json']);

      const rmSingle = await exec(['slice', 'rm', 'slc1', '--json']);
      expect(rmSingle.code, rmSingle.stderr).toBe(0);
      const rmPair = await exec(['slice', 'rm', 'smp1', 'slc2', '--json']);
      expect(rmPair.code, rmPair.stderr).toBe(0);

      const lsSlices = await exec(['slice', 'ls', 'smp1', '--json']);
      expect(JSON.parse(lsSlices.stdout).slices).toHaveLength(0);
    } finally {
      await backend.close();
    }

    // Verify every concrete `aus ...` command in SKILL.md passes central flag validation
    const skillMd = await fs.readFile(path.resolve(import.meta.dirname, '..', '..', 'SKILL.md'), 'utf8');
    const nouns = await loadCliRegistry();
    const snippets: string[] = [];
    let inFence = false;
    for (const line of skillMd.split(/\r?\n/)) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        for (const seg of trimmed.split(/\s*(?:\||&&|;)\s*/)) {
          const clean = seg.split(/\s+#\s+/)[0].replace(/\s*>\s*\S+.*$/, '').trim();
          if (/^aus\s+/.test(clean)) snippets.push(clean);
        }
      } else {
        for (const m of line.matchAll(/`([^`]+)`/g)) {
          const inner = m[1].trim();
          if (/^aus\s+/.test(inner)) snippets.push(inner);
        }
      }
    }

    let checked = 0;
    for (const snip of snippets) {
      // Tokenize respecting double quotes
      const rawTokens = snip.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
      const argv = rawTokens.slice(1).map((t) => t.replace(/^["']|["']$/g, ''));
      if (argv.length === 0 || argv[0].startsWith('-') || argv[0].startsWith('<') || argv[0].startsWith('[')) {
        continue;
      }
      // Remove optional bracketed flag templates like [--bars a..b] and expand prose alternations like --mute|--solo
      const concreteArgv = argv
        .filter((t) => !t.startsWith('[') && !t.endsWith(']') && !t.startsWith('<'))
        .flatMap((t) => (/^--[a-z0-9_-]+(?:\|--[a-z0-9_-]+)+$/i.test(t) ? t.split('|') : [t]));
      const parsed = parseCliArgs(concreteArgv);
      const [nounName, ...restPos] = parsed._;
      const nounDef = nouns.get(nounName);
      if (!nounDef) continue;
      const verbs = nounDef.verbs || {};
      let verbName: string | null = null;
      let verbDef: unknown = null;
      if (restPos.length > 0 && Object.prototype.hasOwnProperty.call(verbs, restPos[0]) && restPos[0] !== 'default') {
        const matched = restPos[0];
        verbName = matched;
        verbDef = (verbs as Record<string, unknown>)[matched];
      } else if (Object.prototype.hasOwnProperty.call(verbs, 'default')) {
        verbName = 'default';
        verbDef = verbs.default;
      }
      if (!verbDef) continue;
      expect(() => validateFlags(parsed.flags, nounName, verbName, verbDef), `SKILL.md command failed flag validation: ${snip}`).not.toThrow();
      checked += 1;
    }
    expect(checked).toBeGreaterThan(20);
  });

  it('retries transient connection errors with backoff without emitting misleading stderr on success', async () => {
    // 1. Unit test doFetch retry in createCliApi (2 ECONNREFUSED failures then 200 OK)
    let attempts = 0;
    const errStream = createCaptureStream();
    const api = createCliApi({
      baseUrl: 'http://127.0.0.1:1',
      project: 'demo',
      stderr: errStream.stream as unknown as typeof process.stderr,
      retryBudgetMs: 2000,
      retryInitialDelayMs: 20,
      retryMaxDelayMs: 50,
      fetchImpl: async () => {
        attempts += 1;
        if (attempts <= 2) {
          const e = new TypeError('fetch failed') as TypeError & { cause?: { code: string } };
          e.cause = { code: 'ECONNREFUSED' };
          throw e;
        }
        return new Response(JSON.stringify({ ok: true, attempts }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    const data = await api.get('health');
    expect(data).toEqual({ ok: true, attempts: 3 });
    expect(attempts).toBe(3);
    expect(errStream.text).toBe('');

    // 2. End-to-end discoverBackend retry: reserve a port, close it, then start real backend 120 ms later
    const dir = await makeTempDir();
    const probeServer = net.createServer();
    const reservedPort = await new Promise<number>((resolve, reject) => {
      probeServer.once('error', reject);
      probeServer.listen(0, '127.0.0.1', () => {
        const addr = probeServer.address() as AddressInfo;
        resolve(addr.port);
      });
    });
    await new Promise<void>((resolve) => probeServer.close(() => resolve()));

    let delayedServer: ReturnType<typeof serve> | null = null;
    const startTimer = setTimeout(async () => {
      const bundle = await createServerApp({ workspaceDir: dir });
      delayedServer = serve({ fetch: bundle.app.fetch, hostname: '127.0.0.1', port: reservedPort });
    }, 120);

    try {
      const out = createCaptureStream();
      const err = createCaptureStream();
      const code = await runCli(['doctor', '--json'], {
        env: { ...process.env, AUS_URL: `http://127.0.0.1:${reservedPort}` },
        cwd: dir,
        stdout: out.stream,
        stderr: err.stream,
        retryBudgetMs: 4000,
        retryInitialDelayMs: 40,
        retryMaxDelayMs: 120,
      });
      expect(code, err.text).toBe(0);
      expect(JSON.parse(out.text).ok).toBe(true);
      expect(err.text).toBe('');
    } finally {
      clearTimeout(startTimer);
      if (delayedServer) {
        await new Promise<void>((resolve) => delayedServer!.close(() => resolve()));
      }
    }
  });

  it('warns for WAM pitch expressions in direct and batch note edits', async () => {
    const dir = await makeTempDir();
    const backend = await startTestBackend(dir);
    try {
      await backend.bundle.store.create('wam-warning');
      const installed = await backend.bundle.app.request('http://localhost/api/plugins-bundled/dune-calc/install', { method: 'POST' });
      const { pin } = await installed.json();
      await backend.bundle.store.applyOps('wam-warning', { expectedRevision: 0, actor: { kind: 'agent' }, ops: [
        { op: 'instrument.add', engine: 'wam', name: 'WAM', plugin: pin },
        { op: 'lane.add', kind: 'instrument', name: 'WAM', instrumentId: 'ins1' },
        { op: 'pattern.add', name: 'Notes', lengthBeats: 4, instrumentId: 'ins1' },
        { op: 'clip.add', laneId: 'lane1', startBeat: 0, lengthBeats: 4, source: { kind: 'pattern', patternId: 'pat1' }, loop: false },
      ] });
      const env = { ...process.env, AUS_URL: backend.baseUrl, AUS_PROJECT: 'wam-warning' };
      const run = async (...argv: string[]) => {
        const out = createCaptureStream(), err = createCaptureStream();
        const code = await runCli(argv, { env, cwd: dir, stdout: out.stream, stderr: err.stream });
        return { code, err: err.text };
      };
      const add = await run('note', 'add', 'pat1', 'C4@1:1/1b', '--pitch-expression', '12*phase');
      expect(add.code, add.err).toBe(0);
      expect(add.err).toContain('pitch expressions are not supported on WAM instruments; note rendered at fixed pitch');
      const set = await run('note', 'set', 'pat1', 'n1', '--pitch-expression', '7*phase');
      expect(set.code, set.err).toBe(0);
      expect(set.err).toContain('pitch expressions are not supported on WAM');
      const cleared = await run('note', 'set', 'pat1', 'n1', '--clear-pitch-expression');
      expect(cleared.code, cleared.err).toBe(0);
      expect((await backend.bundle.store.get('wam-warning')).patterns[0].notes[0].pitchExpression).toBeUndefined();
      expect(cleared.err).not.toContain('pitch expressions are not supported on WAM');
      const file = path.join(dir, 'wam-batch.txt');
      await fs.writeFile(file, `note set pat1 n1 --pitch-expression '3*phase'\ninstrument update ins1 --param gain=0.7\n`);
      const batch = await run('batch', file);
      expect(batch.code, batch.err).toBe(0);
      expect(batch.err).toContain('pitch expressions are not supported on WAM');
      expect((await backend.bundle.store.get('wam-warning')).instruments[0].params.gain).toBe(0.7);
      const revision = (await backend.bundle.store.get('wam-warning')).revision;
      await fs.writeFile(file, `instrument play ins1 --notes C4:1 --out blocked.wav\n`);
      const blocked = await run('batch', file);
      expect(blocked.code).not.toBe(0);
      expect(blocked.err).toContain('non-atomic endpoint');
      expect((await backend.bundle.store.get('wam-warning')).revision).toBe(revision);
      await expect(fs.stat(path.join(dir, 'blocked.wav'))).rejects.toMatchObject({ code: 'ENOENT' });
      await backend.bundle.store.create('wam-dry');
      await fs.writeFile(file, `instrument new --engine wam --plugin dune-calc --name Lead\npattern new --name Notes --len 1bar --inst $last\nnote add $last "C4@1:1/1b" --pitch-expression '3*phase'\n`);
      const dryOut = createCaptureStream(), dryErr = createCaptureStream();
      const dryCode = await runCli(['batch', file, '--dry-run'], { env: { ...env, AUS_PROJECT: 'wam-dry' }, cwd: dir, stdout: dryOut.stream, stderr: dryErr.stream });
      expect(dryCode, dryErr.text).toBe(0);
      expect(dryErr.text).toContain('pitch expressions are not supported on WAM');
      expect((await backend.bundle.store.get('wam-dry')).revision).toBe(0);
    } finally { await backend.close(); backend.bundle.dispose(); }
  });

  it('writes a curve plot through the CLI for an expression endpoint', async () => {
    const dir = await makeTempDir();
    const backend = await startTestBackend(dir);
    try {
      await backend.bundle.store.create('curve-plot');
      await backend.bundle.store.applyOps('curve-plot', { expectedRevision: 0, actor: { kind: 'agent' }, ops: [
        { op: 'instrument.add', name: 'Sine', engine: 'subtractive' },
        { op: 'lane.add', kind: 'instrument', name: 'Lead', instrumentId: 'ins1' },
        { op: 'pattern.add', name: 'Long', lengthBeats: 8, instrumentId: 'ins1' },
        { op: 'note.add', patternId: 'pat1', pitch: 60, startBeat: 0, durBeats: 8, velocity: 1 },
        { op: 'clip.add', laneId: 'lane1', startBeat: 0, lengthBeats: 8, source: { kind: 'pattern', patternId: 'pat1' }, loop: false },
        { op: 'auto.set', target: 'lane1', param: 'pitch', points: [{ beat: 0, value: 0 }, { beat: 4, value: 0, curve: 'expression', expression: '12*phase' }] },
      ] });
      const out = createCaptureStream(), err = createCaptureStream(), file = path.join(dir, 'curves.png');
      const code = await runCli(['look', 'curves', '--bars', '1..3', '--lanes', 'lane1', '--out', file], { env: { ...process.env, AUS_URL: backend.baseUrl, AUS_PROJECT: 'curve-plot' }, cwd: dir, stdout: out.stream, stderr: err.stream });
      expect(code, err.text).toBe(0);
      expect((await fs.readFile(file)).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    } finally { await backend.close(); backend.bundle.dispose(); }
  });

  it('renders the function-composition examples in a scratch project', async () => {
    const dir = await makeTempDir();
    const backend = await startTestBackend(dir);
    try {
      await backend.bundle.store.create('functions-demo');
      const env = { ...process.env, AUS_URL: backend.baseUrl, AUS_PROJECT: 'functions-demo' };
      const commands = [
        ['project', 'set', '--bpm', '120', '--bars', '2'],
        ['instrument', 'new', '--preset', 'analog-unison-saw', '--name', 'Braam'],
        ['instrument', 'new', '--preset', 'sub-bass', '--name', 'Sine'],
        ['pattern', 'new', '--name', 'Braam', '--len', '2bar', '--inst', 'ins1'],
        ['note', 'add', 'pat1', 'D3@1:1/2bar', '--pitch-expression', '2*smoothstep(0.75,1,phase)'],
        ['note', 'add', 'pat1', 'F3@1:1/2bar', '--pitch-expression', '-1*smoothstep(0.75,1,phase)'],
        ['note', 'add', 'pat1', 'A3@1:1/2bar', '--pitch-expression', '2*smoothstep(0.75,1,phase)'],
        ['lane', 'add', 'Braam', '--kind', 'instrument', '--inst', 'ins1'],
        ['clip', 'add', '--lane', 'lane1', '--pat', 'pat1', '--at', '1:1', '--len', '2bar'],
        ['pattern', 'new', '--name', 'Kick', '--len', '1bar', '--inst', 'ins2'],
        ['note', 'add', 'pat2', 'D1@1:1/0.5b', 'D1@1:2/0.5b', 'D1@1:3/0.5b', 'D1@1:4/0.5b', '--pitch-expression', '18*exp(-14*t)'],
        ['lane', 'add', 'Kick', '--kind', 'instrument', '--inst', 'ins2'],
        ['clip', 'add', '--lane', 'lane2', '--pat', 'pat2', '--at', '1:1', '--len', '2bar', '--loop'],
        ['pattern', 'new', '--name', 'Sweep', '--len', '2bar', '--inst', 'ins2'],
        ['note', 'add', 'pat3', 'D4@1:1/2bar'],
        ['lane', 'add', 'Sweep', '--kind', 'instrument', '--inst', 'ins2'],
        ['clip', 'add', '--lane', 'lane3', '--pat', 'pat3', '--at', '1:1', '--len', '2bar'],
        ['auto', 'set', 'lane3', 'pitch', '1:1=0', '3:1=0', '--expression', '12*sin(pi*phase)'],
        ['pattern', 'new', '--name', 'Motor', '--len', '1bar', '--inst', 'ins1'],
        ['note', 'add', 'pat4', 'D2@1:1/0.25b', 'D2@1:2.5/0.25b', 'D2@1:4/0.25b'],
        ['lane', 'add', 'Motor', '--kind', 'instrument', '--inst', 'ins1'],
        ['clip', 'add', '--lane', 'lane4', '--pat', 'pat4', '--at', '1:1', '--len', '2bar', '--loop'],
        ['render'],
      ];
      for (const command of commands) {
        const out = createCaptureStream(), err = createCaptureStream();
        const code = await runCli(command, { env, cwd: dir, stdout: out.stream, stderr: err.stream });
        expect(code, `${command.join(' ')}: ${err.text}`).toBe(0);
      }
      const revision = (await backend.bundle.store.get('functions-demo')).revision;
      const wav = await fs.readFile(path.join(backend.bundle.ctx.config.renderRoot, 'functions-demo', String(revision), 'mix.wav'));
      expect(wav.length).toBeGreaterThan(100_000);
      expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
      const decoded = decodeWav(wav);
      const energy = decoded.channels[0].reduce((sum, sample) => sum + sample * sample, 0) / decoded.frames;
      expect(energy).toBeGreaterThan(1e-7);
    } finally { await backend.close(); backend.bundle.dispose(); }
  }, 30_000);

  it('passes --note on ops apply and arrange apply into changelog summary', async () => {
    const dir = await makeTempDir();
    const backend = await startTestBackend(dir);
    try {
      const env = { ...process.env, AUS_URL: backend.baseUrl, AUS_PROJECT: 'noted' };
      const exec = async (argv: string[]) => {
        const out = createCaptureStream();
        const err = createCaptureStream();
        const code = await runCli(argv, { env, cwd: dir, stdout: out.stream, stderr: err.stream });
        return { code, stdout: out.text, stderr: err.text };
      };

      expect((await exec(['project', 'new', 'noted', '--title', 'Noted'])).code).toBe(0);

      // 1. ops apply --note
      const batchPath = path.join(dir, 'batch.json');
      await fs.writeFile(batchPath, JSON.stringify([{ op: 'project.set', bpm: 124 }]), 'utf8');
      const opsRes = await exec(['ops', 'apply', batchPath, '--note', 'Bumped tempo slightly for energy', '--json']);
      expect(opsRes.code, opsRes.stderr).toBe(0);
      expect(JSON.parse(opsRes.stdout).summary).toBe('Bumped tempo slightly for energy');

      // 2. arrange apply --note
      const arrRes = await exec(['arrange']);
      expect(arrRes.code, arrRes.stderr).toBe(0);
      const editedArr = arrRes.stdout.replace('bars 16', 'bars 8');
      const arrPath = path.join(dir, 'arr.txt');
      await fs.writeFile(arrPath, editedArr, 'utf8');
      const applyRes = await exec(['arrange', 'apply', arrPath, '--note', 'Trimmed arrangement to 8 bars', '--json']);
      expect(applyRes.code, applyRes.stderr).toBe(0);

      // 3. log reflects both agent-supplied sentences
      const logRes = await exec(['log', '--json']);
      expect(logRes.code, logRes.stderr).toBe(0);
      const entries = JSON.parse(logRes.stdout).entries as Array<{ revision: number; summary: string }>;
      expect(entries[0].summary).toBe('Trimmed arrangement to 8 bars');
      expect(entries[1].summary).toBe('Bumped tempo slightly for energy');
    } finally {
      await backend.close();
    }
  });

  it('persists expression automation through the shared batch operation', async () => {
    const dir = await makeTempDir();
    const backend = await startTestBackend(dir);
    try {
      await backend.bundle.store.create('expression-batch');
      const env = { ...process.env, AUS_URL: backend.baseUrl, AUS_PROJECT: 'expression-batch' };
      const file = path.join(dir, 'commands.txt');
      await fs.writeFile(file, `lane add Lead --kind audio\nauto set lane1 pan 1:1=0 2:1=0 --expression ' sin(beat) * 0.5 '\npattern new --name riff --len 1bar\nnote add pat1 "C4@1:1/1b" --pitch-expression ' 12*exp(-14*t) '\n`);
      const out = createCaptureStream(); const err = createCaptureStream();
      const code = await runCli(['batch', file], { env, cwd: dir, stdout: out.stream, stderr: err.stream });
      expect(code, err.text).toBe(0);
      expect(err.text).not.toContain('pitch expressions are not supported on WAM');
      const doc = await backend.bundle.store.get('expression-batch');
      expect(doc.automation?.[0].points[1].expression).toBe(' sin(beat) * 0.5 ');
      expect(doc.patterns[0].notes[0].pitchExpression).toBe(' 12*exp(-14*t) ');
      const { readUndo } = await import('../../server/changelog');
      expect(JSON.stringify(await readUndo(path.join(dir, 'projects', 'expression-batch'), 1, 10))).toContain(' sin(beat) * 0.5 ');
    } finally { await backend.close(); backend.bundle.dispose(); }
  });

  it('applies scripted commands atomically with last-id references and dry-run', async () => {
    const dir = await makeTempDir();
    const backend = await startTestBackend(dir);
    try {
      await backend.bundle.store.create('batch-test');
      const env = { ...process.env, AUS_URL: backend.baseUrl, AUS_PROJECT: 'batch-test' };
      const file = path.join(dir, 'commands.txt');
      const run = async (...argv: string[]) => {
        const out = createCaptureStream(); const err = createCaptureStream();
        const code = await runCli(argv, { env, cwd: dir, stdout: out.stream, stderr: err.stream });
        return { code, out: out.text, err: err.text };
      };
      await fs.writeFile(file, '# a pattern\npattern new --name "Riff" --len 1bar\nnote add $last "C4@1:1/1b"\n');
      expect((await run('batch', file, '--dry-run')).code).toBe(0);
      expect((await backend.bundle.store.get('batch-test')).revision).toBe(0);
      const applied = await run('batch', file);
      expect(applied.code, applied.err).toBe(0);
      const doc = await backend.bundle.store.get('batch-test');
      expect(doc.revision).toBe(1);
      expect(doc.patterns[0].notes).toHaveLength(1);
      expect(await backend.bundle.store.log('batch-test')).toHaveLength(1);
      await fs.writeFile(file, 'lane add Lead --kind instrument\nlane set $last --gain -3\nclip add --lane lane1 --pat pat1 --at 1:1 --len 1bar\nclip set $last --gain -6\n');
      const arrange = await run('batch', file);
      expect(arrange.code, arrange.err).toBe(0);
      const arranged = await backend.bundle.store.get('batch-test');
      expect(arranged.revision).toBe(2);
      expect(arranged.lanes[0].gainDb).toBe(-3);
      expect(arranged.clips[0].gainDb).toBe(-6);
      await fs.writeFile(file, 'pattern new --name Bad\nnote clear missing\n');
      const bad = await run('batch', file);
      expect(bad.code).not.toBe(0);
      expect(bad.err).toContain('line 2');
      expect((await backend.bundle.store.get('batch-test')).revision).toBe(2);
      await fs.writeFile(path.join(dir, 'patch.txt'), '@aus-patch 1\n@instrument ins1 "Bass" engine=subtractive\nfilter.cutoff: 380Hz\n');
      await fs.writeFile(file, 'instrument new --engine subtractive --name Bass\npattern new --name Vocal --len 1bar --inst $last\npattern lyrics pat1 "one two"\ninstrument apply patch.txt\n');
      const combined = await run('batch', file);
      expect(combined.code, combined.err).toBe(0);
      const combinedDoc = await backend.bundle.store.get('batch-test');
      expect(combinedDoc.revision).toBe(3);
      expect(combinedDoc.patterns[0].lyrics).toBe('one two');
      expect(combinedDoc.patterns[1].instrumentId).toBe('ins1');
      expect(combinedDoc.instruments[0].params['filter.cutoff']).toBe(380);
      const beforeFailure = await fs.readFile(path.join(dir, 'projects', 'batch-test', 'head.json'));
      await fs.writeFile(file, 'pattern lyrics pat1 "should roll back"\ninstrument apply missing.patch\n');
      expect((await run('batch', file)).code).not.toBe(0);
      expect(await fs.readFile(path.join(dir, 'projects', 'batch-test', 'head.json'))).toEqual(beforeFailure);
      await fs.writeFile(path.join(dir, 'bad.patch'), '@aus-patch 1\n@instrument ins1 "Bass" engine=fm\n');
      await fs.writeFile(file, 'pattern lyrics pat1 "should roll back"\ninstrument apply bad.patch\n');
      expect((await run('batch', file)).code).not.toBe(0);
      expect(await fs.readFile(path.join(dir, 'projects', 'batch-test', 'head.json'))).toEqual(beforeFailure);
      await fs.writeFile(file, 'note clear missing\ninstrument apply patch.txt\n');
      const firstError = await run('batch', file);
      expect(firstError.err).toContain('line 1');
      expect((await backend.bundle.store.get('batch-test')).revision).toBe(3);
    } finally { await backend.close(); backend.bundle.dispose(); }
  });

  it('re-discovers rotated app port on retry and preserves underlying network error cause', async () => {
    const { discoverBackend } = await import('./discover.mjs');
    const { createCliApi } = await import('./http.mjs');

    // 1. Hot-upgrade port rotation: first listApps returns dead port 41001, retry returns live port 41002
    let listCalls = 0;
    const probedUrls: string[] = [];
    const disc = await discoverBackend(
      {},
      {
        retryBudgetMs: 2000,
        retryInitialDelayMs: 20,
        retryMaxDelayMs: 50,
        listApps: async () => {
          listCalls += 1;
          return listCalls === 1
            ? [{ slug: 'audio-studio', backend_runtime: { port: 41001 } }]
            : [{ slug: 'audio-studio', backend_runtime: { port: 41002 } }];
        },
        probeHealth: async (url: string) => {
          probedUrls.push(url);
          return url === 'http://127.0.0.1:41002' ? { ok: true } : null;
        },
      },
    );
    expect(listCalls).toBe(2);
    expect(disc.baseUrl).toBe('http://127.0.0.1:41002');
    expect(probedUrls).toEqual(['http://127.0.0.1:41001', 'http://127.0.0.1:41002']);

    // 2. http.mjs preserves underlying cause code in unreachable error
    const api = createCliApi({
      baseUrl: 'http://127.0.0.1:49999',
      retryBudgetMs: 0,
      fetchImpl: async () => {
        const err = new TypeError('fetch failed') as TypeError & { cause?: { code?: string } };
        err.cause = { code: 'ECONNRESET' };
        throw err;
      },
    });
    await expect(api.get('projects')).rejects.toThrow(
      'Audio Studio backend is unreachable at http://127.0.0.1:49999 (ECONNRESET).',
    );
  });
});

it('storage CLI reports bytes and dry-run lists candidates without deleting them', async () => {
  const ws = await makeTempDir();
  const backend = await startTestBackend(ws);
  try {
    await backend.bundle.store.create('disk-test');
    const root = path.join(ws, 'renders', 'disk-test');
    for (const rev of [1,2,3]) {
      await fs.mkdir(path.join(root, String(rev)), {recursive:true});
      await fs.writeFile(path.join(root, String(rev), 'mix.wav'), 'abc');
    }
    const output = createCaptureStream(), errors = createCaptureStream();
    const opts = {env:{...process.env, AUS_URL:backend.baseUrl}, stdout:output.stream, stderr:errors.stream};
    expect(await runCli(['storage', '--json'], opts), errors.text).toBe(0);
    expect(JSON.parse(output.text).projects[0]).toMatchObject({slug:'disk-test', renders:9});
    const dryOut = createCaptureStream();
    expect(await runCli(['storage', 'prune', '--dry-run', '--json'], {...opts, stdout:dryOut.stream}), errors.text).toBe(0);
    expect(JSON.parse(dryOut.text).projects[0].prunedRenderRevisions).toEqual([1]);
    await expect(fs.stat(path.join(root, '1', 'mix.wav'))).resolves.toBeDefined();
  } finally { backend.bundle.dispose(); await backend.close(); }
});

it('prints human legacy note history and an unknown actor in the CLI', async () => {
  const dir = await makeTempDir();
  const backend = await startTestBackend(dir);
  try {
    const store = backend.bundle.store;
    await store.create('legacy');
    const added = await store.applyOps('legacy', { expectedRevision: 0, actor: { kind: 'agent' }, ops: [
      { op: 'pattern.add', name: 'Bell motif', lengthBeats: 16 },
      { op: 'note.add', patternId: 'pat1', pitch: 64, startBeat: 8, durBeats: 1, velocity: 0.8 },
    ] });
    const { commitProjectTransaction } = await import('../../server/project-transaction');
    const doc = await store.get('legacy');
    for (const [offset, actor] of [{ kind: 'agent', label: 'arrange-apply' }, { kind: 'agent' }].entries()) {
      const revision = added.revision + offset + 1;
      await commitProjectTransaction(store.dir('legacy'), { ...doc, revision }, {
        entryId: `legacy${revision}`, revision, actor: actor as { kind: 'agent'; label?: string }, summary: 'note.set (~1)', at: '2026-12-02T10:00:00Z',
        ops: [{ op: 'note.set' }], diff: { added: [], updated: ['n1'], removed: [] }, touchedIds: ['n1'], patches: [], inversePatches: [], undoSteps: [],
      }, 200);
    }
    const out = createCaptureStream(), err = createCaptureStream();
    const code = await runCli(['log', '--project', 'legacy', '--limit', '2'], { env: { ...process.env, AUS_URL: backend.baseUrl }, cwd: dir, stdout: out.stream, stderr: err.stream });
    expect(code, err.text).toBe(0);
    expect(out.text.match(/Composer/g)).toHaveLength(2);
    expect(out.text.match(/Edited E4 in Bell motif \(now at bar 3\)/g)).toHaveLength(2);
    expect(out.text).not.toContain('note.set');
    expect(out.text).not.toContain('arrange-apply');
  } finally { backend.bundle.dispose(); await backend.close(); }
});
