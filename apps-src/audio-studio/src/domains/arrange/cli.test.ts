import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CliApi, Op, OpsResult, StudioEvent } from '../../shared/contract';
import { parseCliArgs } from '../../cli/args.mjs';
import arrangeCli from './cli.mjs';
import arrangeModule from './server';
import { createFixtureDoc, createTestHarness, OpRefusalError, type TestHarness } from './test-helpers';

function createStubCliApi(
  harness: TestHarness,
  opts: { json?: boolean; project?: string } = {},
): { api: CliApi; printed: Array<{ value: unknown; human?: string }> } {
  const printed: Array<{ value: unknown; human?: string }> = [];
  const project = opts.project ?? 'demo';

  const request = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
    const res = await harness.app.request(`/api/${path}`, {
      method,
      ...(body !== undefined
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
        : {}),
    });
    const ct = res.headers.get('content-type') ?? '';
    const parsed = ct.includes('application/json') ? await res.json() : await res.text();
    if (!res.ok) {
      throw new OpRefusalError(res.status, parsed, typeof parsed === 'string' ? parsed : JSON.stringify(parsed));
    }
    return parsed;
  };

  const api: CliApi = {
    project,
    requireProject() {
      if (!project) throw new Error('no project selected');
      return project;
    },
    json: Boolean(opts.json),
    async get<T>(path: string) {
      return (await request('GET', path)) as T;
    },
    async getText(path: string) {
      return String(await request('GET', path));
    },
    async getBytes() {
      return new Uint8Array();
    },
    async post<T>(path: string, body?: unknown) {
      return (await request('POST', path, body)) as T;
    },
    async postBytes() {
      return new Uint8Array();
    },
    async ops(ops: Op[], opOpts?: { dryRun?: boolean }): Promise<OpsResult> {
      const doc = await harness.ctx.store.get(project);
      return harness.ctx.store.applyOps(project, {
        expectedRevision: doc.revision,
        actor: { kind: 'agent', label: 'cli-test' },
        ops,
        dryRun: opOpts?.dryRun,
      });
    },
    events(onEvent: (e: StudioEvent) => void) {
      let resolveDone!: () => void;
      const done = new Promise<void>((r) => {
        resolveDone = r;
      });
      const unsub = harness.events.on('ask_created', onEvent);
      return {
        stop() {
          unsub();
          resolveDone();
        },
        done,
      };
    },
    print(value: unknown, human?: string | (() => string)) {
      const rendered = typeof human === 'function' ? human() : human;
      printed.push({ value, human: rendered });
    },
    fail(message: string, exitCode?: 1 | 2 | 3): never {
      const err = new Error(message) as Error & { exitCode?: number };
      err.exitCode = exitCode ?? 1;
      throw err;
    },
  };

  return { api, printed };
}

describe('arrange CLI nouns (arrange, lane, clip, section, comment)', () => {
  let harness: TestHarness | null = null;

  afterEach(() => {
    harness?.cleanup();
    harness = null;
    vi.restoreAllMocks();
  });

  it('documents deletion-on-omission in bold in aus arrange apply --help', () => {
    const applyVerb = arrangeCli.nouns.arrange.verbs.apply;
    expect(applyVerb.usage).toContain('**');
    expect(applyVerb.usage).toMatch(/DELETED/);
    expect(applyVerb.usage).toMatch(/patch apply/i);
    expect(applyVerb.summary).toContain('**');
  });

  it('runs aus arrange overview, full --max-lines 30, show, and apply --dry-run', async () => {
    const doc = createFixtureDoc({ sections: [] });
    harness = createTestHarness(doc, arrangeModule);

    const { api, printed } = createStubCliApi(harness);

    // aus arrange --detail overview
    await arrangeCli.nouns.arrange.verbs.default.run({ _: [], flags: { detail: 'overview' } }, api);
    expect(printed.at(-1)?.human).toContain('@aus-arr 1');
    expect(printed.at(-1)?.human).toContain('detail=overview');
    expect(printed.at(-1)?.human).toContain('|AAAAAAAAAAAAAAAA|');

    // aus arrange show lane1
    await arrangeCli.nouns.arrange.verbs.show.run({ _: ['lane1'], flags: {} }, api);
    expect(printed.at(-1)?.human).toContain('lane lane1 "Bass"');
    expect(printed.at(-1)?.human).toContain('clip clip1');

    // aus arrange apply <file> --dry-run
    const editPath = join(harness.workspaceDir, 'edit.txt');
    writeFileSync(
      editPath,
      [
        '@aus-arr 1',
        '@project demo rev 42 bpm 120 sig 4/4 bars 16 sr 48000',
        'lane lane1 "Bass" instrument inst=ins2 gain=-3dB',
        '  clip clip1 pat=pat1 @1:1 len=16bar loop',
        'lane lane2 "Drums" audio',
        '  clip clip2 smp=smp3 @3:1 len=8bar loop',
        'pattern pat1 "Bass riff" inst=ins2 len=2bar notes=4 range=E1..A1',
      ].join('\n'),
      'utf8',
    );
    await arrangeCli.nouns.arrange.verbs.apply.run({ _: [editPath], flags: { 'dry-run': true } }, api);
    expect(printed.at(-1)?.human).toBe('dry-run at rev 42: 1 op\n  clip.set clip2 @5:1→@3:1 len 12bar→8bar');
  });

  it('runs lane, clip, section, and comment verbs end-to-end', async () => {
    harness = createTestHarness(createFixtureDoc(), arrangeModule);
    const { api, printed } = createStubCliApi(harness);

    await arrangeCli.nouns.lane.verbs.add.run({ _: ['Lead Vox'], flags: { kind: 'audio' } }, api);
    await arrangeCli.nouns.lane.verbs.ls.run({ _: [], flags: {} }, api);
    expect(printed.at(-1)?.human).toContain('stem=lead-vox');

    await arrangeCli.nouns.clip.verbs.add.run(
      { _: [], flags: { lane: 'lane3', smp: 'smp3', at: '@1:1', len: '4bar' } },
      api,
    );
    await arrangeCli.nouns.clip.verbs.ls.run({ _: [], flags: { lane: 'lane3' } }, api);
    expect(printed.at(-1)?.human).toContain('clip3 lane3 smp=smp3 @1:1 len=4bar');

    await arrangeCli.nouns.section.verbs.add.run(
      { _: ['Bridge'], flags: { range: '@9:1..@13:1' } },
      api,
    );
    await arrangeCli.nouns.section.verbs.ls.run({ _: [], flags: {} }, api);
    expect(printed.at(-1)?.human).toContain('Bridge');

    await arrangeCli.nouns.ask.verbs.ls.run({ _: [], flags: { status: 'open' } }, api);
    expect(printed.at(-1)?.human).toContain('cmt1');

    await arrangeCli.nouns.ask.verbs.reply.run({ _: ['cmt1'], flags: { text: 'On it' } }, api);
    await arrangeCli.nouns.ask.verbs.resolve.run({ _: ['cmt1'], flags: {} }, api);
    await arrangeCli.nouns.ask.verbs.show.run({ _: ['cmt1'], flags: {} }, api);
    expect(printed.at(-1)?.human).toContain('[resolved]');
    expect(printed.at(-1)?.human).toContain('On it');
  });

  it('supports aus lane set --eq, --hpf, --comp, and off flags with --json and --dry-run', async () => {
    harness = createTestHarness(createFixtureDoc(), arrangeModule);
    const { api, printed } = createStubCliApi(harness, { json: true });

    // Dry-run does not mutate doc
    await arrangeCli.nouns.lane.verbs.set.run(
      { _: ['lane1'], flags: { eq: '0/-3/+2', hpf: '80', comp: '-24:3:10:120', 'dry-run': true } },
      api,
    );
    const dryRes = printed.at(-1)!.value as OpsResult;
    expect(dryRes.dryRun).toBe(true);
    expect((await harness.ctx.store.get('demo')).lanes[0].hpfHz).toBeUndefined();

    // Real apply sets eq, hpfHz, comp
    await arrangeCli.nouns.lane.verbs.set.run(
      { _: ['lane1'], flags: { eq: '0/-3/+2', hpf: '80', comp: '-24:3:8:150' } },
      api,
    );
    const afterSet = await harness.ctx.store.get('demo');
    expect(afterSet.lanes[0].eq).toEqual({ lowDb: 0, midDb: -3, highDb: 2 });
    expect(afterSet.lanes[0].hpfHz).toBe(80);
    expect(afterSet.lanes[0].comp).toEqual({ thresholdDb: -24, ratio: 3, attackMs: 8, releaseMs: 150 });

    // Clear with off
    await arrangeCli.nouns.lane.verbs.set.run(
      { _: ['lane1'], flags: { eq: 'off', hpf: 'off', comp: 'off' } },
      api,
    );
    const afterClear = await harness.ctx.store.get('demo');
    expect(afterClear.lanes[0].eq).toBeUndefined();
    expect(afterClear.lanes[0].hpfHz).toBeUndefined();
    expect(afterClear.lanes[0].comp).toBeUndefined();
  });

  it('applies lane set --solo false and reports a repeated no-op clearly', async () => {
    harness = createTestHarness(createFixtureDoc(), arrangeModule);
    const { api, printed } = createStubCliApi(harness);
    await harness.ctx.store.applyOps('demo', {
      expectedRevision: (await harness.ctx.store.get('demo')).revision,
      actor: { kind: 'agent' },
      ops: [{ op: 'lane.set', id: 'lane1', solo: true }],
    });

    const parsed = parseCliArgs(['lane', 'set', 'lane1', '--solo', 'false']);
    await arrangeCli.nouns.lane.verbs.set.run({ _: parsed._.slice(2), flags: parsed.flags }, api);
    expect((await harness.ctx.store.get('demo')).lanes[0].solo).toBe(false);
    expect(printed.at(-1)?.human).toContain('updated lane1');

    await arrangeCli.nouns.lane.verbs.set.run({ _: ['lane1'], flags: { solo: 'false' } }, api);
    expect(printed.at(-1)?.human).toContain('no change to lane1');
  });
});

describe('lane aux send flags', () => {
  let harness: TestHarness | null = null;
  afterEach(() => { harness?.cleanup(); harness = null; });
  it('accumulates repeated --send values when setting both aux sends', async () => {
    harness = createTestHarness(createFixtureDoc(), arrangeModule);
    const { api } = createStubCliApi(harness);
    const parsed=parseCliArgs(['lane','set','lane1','--send','delay:0.18','--send','reverb:0.1']);
    await arrangeCli.nouns.lane.verbs.set.run({ _: parsed._.slice(2), flags: parsed.flags }, api);
    expect((await harness.ctx.store.get('demo')).lanes[0].sends).toEqual({delay:0.18,reverb:0.1});
  });
});
