import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { ExportJob } from '../../shared/schema';
import {
  ALL_EXPORT_PRESET_SPECS,
  EXPORT_PRESET_CATALOG,
  PRIMARY_EXPORT_PRESET_SPECS,
  SHARE_BUDGET_BYTES,
  SHARE_TARGET_BYTES,
  buildBatchExportRequests,
  buildRelativeExportEndpoint,
  evaluateSizeBudget,
  formatBytes,
  formatBytesMb,
  formatEta,
  formatEtaLeft,
  formatEtaSeconds,
  formatExportErrorSentence,
  getEncodingStageInfo,
  getExportPresetLabel,
  isExportSelectionActive,
  isOverShareBudget,
  isPresetUnder25MbBudget,
  mergeRenderProgressIntoJobs,
  normalizePresetKey,
  resolveDefaultMasterContainerTags,
  resolveExportPresetMeta,
  validateExportPayload,
  validateMasterContainerTags,
} from './export-helpers';
import { ExportDialog, submitRelativeExport } from './ExportDialog';

describe('export helpers: ETA formatting', () => {
  it('handles null, undefined, NaN, negative, zero, and sub-second values cleanly', () => {
    expect(formatEta(null)).toBe('--');
    expect(formatEta(undefined)).toBe('--');
    expect(formatEta(Number.NaN)).toBe('--');
    expect(formatEta(Number.POSITIVE_INFINITY)).toBe('--');
    expect(formatEta(-3)).toBe('--');
    expect(formatEta(0)).toBe('0s');
    expect(formatEta(0.4)).toBe('< 1s');
    expect(formatEtaSeconds(14.2)).toBe('15s');
  });

  it('formats seconds, minutes, hours, and minute-boundary rollovers accurately', () => {
    expect(formatEta(14.2)).toBe('15s');
    expect(formatEta(59)).toBe('59s');
    // 59.4 rounds up to 60s -> must roll over to 1m 00s, never "60s"
    expect(formatEta(59.4)).toBe('1m 00s');
    expect(formatEta(60)).toBe('1m 00s');
    expect(formatEta(125)).toBe('2m 05s');
    expect(formatEta(3665)).toBe('1h 01m');

    expect(formatEtaLeft(null)).toBeNull();
    expect(formatEtaLeft(0)).toBeNull();
    expect(formatEtaLeft(32)).toBe('0:32 left');
    expect(formatEtaLeft(125)).toBe('2:05 left');
    expect(formatEtaLeft(3665)).toBe('1:01:05 left');
  });
});

describe('export helpers: < 25 MB byte-size budget checks & Instagram Feed (4:5)', () => {
  it('marks 16:9 share, 9:16 vertical, and Instagram 4:5 feed cuts under 25 MB as compliant and detects near-cap', () => {
    const cleanShare = evaluateSizeBudget(18.5 * 1024 * 1024, 'hero_16x9_share');
    expect(cleanShare.requiresCap).toBe(true);
    expect(cleanShare.compliant).toBe(true);
    expect(cleanShare.exceedsBudget).toBe(false);
    expect(cleanShare.nearBudget).toBe(false);
    expect(cleanShare.badgeLabel).toBe('Under 25 MB');
    expect(cleanShare.formattedSize).toBe('18.50 MB');

    const cleanInstagram = evaluateSizeBudget(
      21.25 * 1024 * 1024,
      'instagram_4x5_feed',
    );
    expect(cleanInstagram.requiresCap).toBe(true);
    expect(cleanInstagram.compliant).toBe(true);
    expect(cleanInstagram.exceedsBudget).toBe(false);
    expect(cleanInstagram.badgeLabel).toBe('Under 25 MB');
    expect(isPresetUnder25MbBudget('instagram_4x5_feed')).toBe(true);
    expect(isOverShareBudget(21.25 * 1024 * 1024, 'instagram_4x5_feed')).toBe(
      false,
    );

    const nearCapVertical = evaluateSizeBudget(
      SHARE_TARGET_BYTES + 200_000,
      'short_9x16_cut',
    );
    expect(nearCapVertical.compliant).toBe(true);
    expect(nearCapVertical.exceedsBudget).toBe(false);
    expect(nearCapVertical.nearBudget).toBe(true);
    expect(nearCapVertical.badgeLabel).toBe('Under 25 MB (Near Cap)');
  });

  it('visibly flags share, 9:16, and Instagram 4:5 cuts that meet or exceed the 25 MB budget', () => {
    const exactBoundary = evaluateSizeBudget(
      SHARE_BUDGET_BYTES,
      'hero_16x9_share',
    );
    expect(exactBoundary.compliant).toBe(false);
    expect(exactBoundary.exceedsBudget).toBe(true);
    expect(exactBoundary.overageBytes).toBe(0);
    expect(exactBoundary.badgeLabel).toContain('Exceeds 25 MB');

    const overVertical = evaluateSizeBudget(
      27.5 * 1024 * 1024,
      'short_9x16_cut',
    );
    expect(overVertical.compliant).toBe(false);
    expect(overVertical.exceedsBudget).toBe(true);
    expect(overVertical.overageBytes).toBe(Math.round(2.5 * 1024 * 1024));
    expect(overVertical.badgeLabel).toBe('Exceeds 25 MB (+2.50 MB)');

    const overInstagram = evaluateSizeBudget(
      26.25 * 1024 * 1024,
      'instagram_4x5_feed',
    );
    expect(overInstagram.compliant).toBe(false);
    expect(overInstagram.exceedsBudget).toBe(true);
    expect(overInstagram.badgeLabel).toBe('Exceeds 25 MB (+1.25 MB)');
    expect(isOverShareBudget(26.25 * 1024 * 1024, 'instagram_4x5_feed')).toBe(
      true,
    );
  });

  it('leaves 16:9 Master and SRT sidecars uncapped while checking GIF budgets', () => {
    const largeMaster = evaluateSizeBudget(
      142 * 1024 * 1024,
      'hero_16x9_master',
    );
    expect(largeMaster.requiresCap).toBe(false);
    expect(largeMaster.compliant).toBe(true);
    expect(largeMaster.exceedsBudget).toBe(false);
    expect(largeMaster.badgeLabel).toBe('Master Quality');

    const srtSidecar = evaluateSizeBudget(
      4200,
      'instagram_4x5_feed',
      'captions_srt',
    );
    expect(srtSidecar.compliant).toBe(true);
    expect(srtSidecar.exceedsBudget).toBe(false);
    expect(srtSidecar.badgeLabel).toBe('Subtitles');

    const phGif = evaluateSizeBudget(
      2.1 * 1024 * 1024,
      'silent_gif_loop',
      'gif',
    );
    expect(phGif.compliant).toBe(true);
    expect(phGif.badgeLabel).toBe('< 3 MB PH Ready');

    const overGif = evaluateSizeBudget(
      11 * 1024 * 1024,
      'silent_gif_loop',
      'gif',
    );
    expect(overGif.compliant).toBe(false);
    expect(overGif.exceedsBudget).toBe(true);

    expect(formatBytesMb(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
  });

  it('resolves Instagram Feed (4:5) preset metadata, aliases, and render_progress merges', () => {
    expect(normalizePresetKey('4x5-feed')).toBe('instagram_4x5_feed');
    expect(normalizePresetKey('feed_4x5')).toBe('instagram_4x5_feed');
    expect(normalizePresetKey('instagram_4x5_feed')).toBe('instagram_4x5_feed');
    expect(normalizePresetKey('unknown-preset')).toBeNull();

    const meta = resolveExportPresetMeta('4x5-feed');
    expect(meta?.id).toBe('instagram_4x5_feed');
    expect(meta?.title).toBe('Instagram Feed (4:5)');
    expect(meta?.resolution).toBe('1080×1350');
    expect(meta?.aspectRatio).toBe('4:5');
    expect(meta?.captionsSummary).toBe('Captions burned in + .srt');
    expect(meta?.budgetLabel).toBe('Up to 25 MB');
    expect(getExportPresetLabel('instagram_4x5_feed')).toBe(
      'Instagram Feed (4:5) (1080×1350)',
    );
    expect(EXPORT_PRESET_CATALOG.some((p) => p.id === 'instagram_4x5_feed')).toBe(
      true,
    );

    const afterUpdate = mergeRenderProgressIntoJobs(
      [],
      {
        projectSlug: 'launch-film',
        jobId: 'exp_101',
        preset: 'instagram_4x5_feed',
        status: 'encoding',
        phase: 'FFmpeg pass 2',
        frame: 450,
        totalFrames: 900,
        progress: 0.5,
        etaSec: 18.4,
        outputPath: 'renders/instagram-4x5.mp4',
        outputBytes: 19 * 1024 * 1024,
        srtPath: 'renders/instagram-4x5.srt',
      },
      '2026-12-01T12:00:00.000Z',
    );
    expect(afterUpdate).toHaveLength(1);
    expect(afterUpdate[0].preset).toBe('instagram_4x5_feed');
    expect(afterUpdate[0].progressPct).toBe(50);
    expect(afterUpdate[0].etaSeconds).toBe(18.4);
    expect(afterUpdate[0].outputs).toHaveLength(2);
    expect(afterUpdate[0].outputs[0].under25Mb).toBe(true);
    expect(afterUpdate[0].outputs[0].url).toBe(
      './api/projects/launch-film/renders/instagram-4x5.mp4',
    );
  });
});

describe('export helpers: preset payload validation, batch expansion & relative URLs', () => {
  it('validates 16:9 Master payload with container metadata tags, Instagram 4:5 payload, and rejects malformed tags', () => {
    const validMaster = validateExportPayload({
      selection: 'hero_16x9_master',
      startSec: 0,
      endSec: 60,
      fps: 30,
      theme: 'dark',
      concurrency: 2,
      includePoster: true,
      includeContactSheet: false,
      containerTags: {
        title: 'Sample Launch Film',
        creator: 'Studio Team',
        year: '2026',
        copyright: 'Copyright 2026 Studio Team',
      },
    });
    expect(validMaster.valid).toBe(true);
    expect(validMaster.errors).toEqual([]);
    expect(validMaster.requests).toHaveLength(1);
    expect(validMaster.requests[0].preset).toBe('hero_16x9_master');
    expect(validMaster.containerTags?.title).toBe('Sample Launch Film');

    const emptyDefaultsMaster = validateMasterContainerTags({
      title: 'Project Title',
      creator: '',
      year: '2026',
      copyright: '',
    });
    expect(emptyDefaultsMaster.valid).toBe(true);
    expect(emptyDefaultsMaster.parsed).toEqual({
      title: 'Project Title',
      creator: '',
      year: '2026',
      copyright: '',
    });

    const validInstagram = validateExportPayload({
      selection: 'instagram_4x5_feed',
      startSec: 0,
      endSec: 30,
      fps: 30,
      theme: 'dark',
      concurrency: 2,
      includePoster: false,
      includeContactSheet: false,
    });
    expect(validInstagram.valid).toBe(true);
    expect(validInstagram.requests).toHaveLength(1);
    expect(validInstagram.requests[0].preset).toBe('instagram_4x5_feed');

    const badTags = validateMasterContainerTags({
      title: '   ',
      creator: '',
      year: '26',
      copyright: '',
    });
    expect(badTags.valid).toBe(false);
    expect(badTags.errors.length).toBeGreaterThanOrEqual(1);
    expect(badTags.errors[0]).toContain('4-digit year');
  });

  it('resolves brand-free default Master container metadata from project title and studioConfig', () => {
    const emptyDefaults = resolveDefaultMasterContainerTags({
      projectTitle: 'Episode One',
      currentYear: '2026',
    });
    expect(emptyDefaults).toEqual({
      title: 'Episode One',
      creator: '',
      year: '2026',
      copyright: '',
    });

    const configured = resolveDefaultMasterContainerTags({
      projectTitle: '',
      studioConfigDefaults: {
        defaultCreator: 'Creator Co',
        defaultCopyright: 'Copyright 2026 Creator Co',
      },
      currentYear: '2026',
    });
    expect(configured).toEqual({
      title: '',
      creator: 'Creator Co',
      year: '2026',
      copyright: 'Copyright 2026 Creator Co',
    });

    const strippedLegacy = resolveDefaultMasterContainerTags({
      projectTitle: 'Short Film',
      defaultContainerTags: {
        title: 'domios-demo',
        creator: 'Domios Studio',
        year: '2026',
        copyright: 'Copyright 2026 Domios',
      },
      currentYear: '2026',
    });
    expect(strippedLegacy).toEqual({
      title: 'Short Film',
      creator: '',
      year: '2026',
      copyright: '',
    });
  });

  it('expands All Delivery Formats (Batch) into Master, Share, 9:16 Vertical, and Poster Frame', () => {
    const batch = validateExportPayload({
      selection: 'all_delivery_batch',
      startSec: 0,
      endSec: 45,
      fps: 30,
      theme: 'light',
      concurrency: 3,
      includePoster: true,
      includeContactSheet: true,
      containerTags: {
        title: 'Launch Trailer',
        creator: 'Studio Team',
        year: '2026',
        copyright: 'Copyright 2026 Studio Team',
      },
    });

    expect(batch.valid).toBe(true);
    expect(batch.requests.map((r) => r.preset)).toEqual([
      'hero_16x9_master',
      'hero_16x9_share',
      'short_9x16_cut',
      'poster_png',
    ]);
    expect(batch.requests[0].includePoster).toBe(true);
    expect(batch.requests[0].includeContactSheet).toBe(true);
    expect(batch.requests[1].theme).toBe('light');

    const directBatch = buildBatchExportRequests({
      startSec: 0,
      endSec: 30,
      fps: 30,
      theme: 'dark',
      includePoster: false,
      includeContactSheet: false,
      concurrency: 2,
    });
    expect(directBatch).toHaveLength(4);
  });

  it('rejects invalid time ranges and out-of-range worker concurrency', () => {
    const invalid = validateExportPayload({
      selection: 'hero_16x9_share',
      startSec: 25,
      endSec: 10,
      fps: 30,
      theme: 'dark',
      concurrency: 8,
      includePoster: false,
      includeContactSheet: false,
    });
    expect(invalid.valid).toBe(false);
    expect(invalid.requests).toEqual([]);
    expect(invalid.errors.some((e) => e.includes('End time'))).toBe(true);
    expect(invalid.errors.some((e) => e.includes('Concurrency'))).toBe(true);
  });

  it('builds strictly relative ./api/projects/:slug/exports URLs and distinguishes capture vs mux stages', async () => {
    const url = buildRelativeExportEndpoint('launch-film');
    expect(url).toBe('./api/projects/launch-film/exports');
    expect(url.startsWith('./api/')).toBe(true);
    expect(url).not.toMatch(/^\/api\//);
    expect(url).not.toMatch(/127\.0\.0\.1|localhost/);

    expect(getEncodingStageInfo('queued').label).toBe('Waiting');
    expect(getEncodingStageInfo('capturing').label).toBe('Capturing frames');
    expect(getEncodingStageInfo('encoding').label).toBe('Encoding');
    expect(getEncodingStageInfo('muxing').label).toBe('Packaging');
    expect(getEncodingStageInfo('completed').label).toBe('Done');
    expect(getEncodingStageInfo('failed').label).toBe('Failed');
    expect(getEncodingStageInfo('cancelled').label).toBe('Cancelled');
    for (const status of [
      'queued',
      'capturing',
      'encoding',
      'muxing',
      'completed',
      'failed',
      'cancelled',
    ] as const) {
      expect(getEncodingStageInfo(status).label).not.toMatch(/ffmpeg/i);
    }
    expect(getEncodingStageInfo('capturing').stepIndex).toBeLessThan(
      getEncodingStageInfo('muxing').stepIndex,
    );

    // Verify submitRelativeExport posts directly to ./api/projects/:slug/exports (no 404 probe)
    const mockFetch = vi.fn<typeof fetch>().mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true }), { status: 202 }),
    );

    const res = await submitRelativeExport(
      'launch-film',
      {
        preset: 'instagram_4x5_feed',
        includeContactSheet: false,
        includePoster: false,
        concurrency: 2,
      },
      undefined,
      mockFetch,
    );
    expect(res.status).toBe(202);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenNthCalledWith(
      1,
      './api/projects/launch-film/exports',
      expect.objectContaining({ method: 'POST' }),
    );
  });
});

describe('export helpers: R6 error mapper, R3 active preset check & R8 copy', () => {
  it('maps disk-full, missing-ffmpeg, and unknown errors to calm user sentences', () => {
    expect(
      formatExportErrorSentence({
        error: 'ENOSPC: no space left on device, write',
      }),
    ).toBe("Couldn't finish this export because the disk is full.");
    expect(
      formatExportErrorSentence({
        error: 'FFmpeg exited with code 1',
        logs: ['av_interleaved_write_frame(): No space left on device'],
      }),
    ).toBe("Couldn't finish this export because the disk is full.");
    expect(formatExportErrorSentence('write ENOSPC')).toBe(
      "Couldn't finish this export because the disk is full.",
    );

    expect(formatExportErrorSentence({ error: 'spawn ffmpeg ENOENT' })).toBe(
      "Couldn't start the export because the video encoder is missing.",
    );
    expect(
      formatExportErrorSentence({
        error: 'Export failed',
        logs: ['Cannot find ffmpeg in PATH'],
      }),
    ).toBe("Couldn't start the export because the video encoder is missing.");
    expect(formatExportErrorSentence('ffmpeg: not found')).toBe(
      "Couldn't start the export because the video encoder is missing.",
    );

    expect(
      formatExportErrorSentence({
        error: 'FFmpeg exited with code 1: libx264 init failed',
      }),
    ).toBe("Couldn't finish this export.");
    expect(formatExportErrorSentence(null)).toBe(
      "Couldn't finish this export.",
    );
    expect(formatExportErrorSentence(undefined)).toBe(
      "Couldn't finish this export.",
    );
    expect(formatExportErrorSentence({})).toBe("Couldn't finish this export.");
  });

  it('tracks active rendering state per selected preset so other presets stay enabled', () => {
    const activeShareJob: ExportJob = {
      jobId: 'exp_1',
      projectSlug: 'launch-film',
      preset: 'hero_16x9_share',
      status: 'encoding',
      phase: 'encoding',
      progressPct: 45,
      etaSeconds: 20,
      logs: [],
      outputs: [],
      createdAt: '2026-12-01T11:50:00.000Z',
      updatedAt: '2026-12-01T11:51:00.000Z',
    };

    expect(isExportSelectionActive('hero_16x9_share', [activeShareJob])).toBe(
      true,
    );
    expect(isExportSelectionActive('hero_16x9_master', [activeShareJob])).toBe(
      false,
    );
    expect(isExportSelectionActive('short_9x16_cut', [activeShareJob])).toBe(
      false,
    );
    expect(
      isExportSelectionActive('instagram_4x5_feed', [activeShareJob]),
    ).toBe(false);
    expect(
      isExportSelectionActive('all_delivery_batch', [activeShareJob]),
    ).toBe(true);

    const completedJob: ExportJob = { ...activeShareJob, status: 'completed' };
    expect(isExportSelectionActive('hero_16x9_share', [completedJob])).toBe(
      false,
    );
  });

  it('uses user-friendly preset copy without developer jargon', () => {
    const master = PRIMARY_EXPORT_PRESET_SPECS.find(
      (s) => s.id === 'hero_16x9_master',
    );
    const share = PRIMARY_EXPORT_PRESET_SPECS.find(
      (s) => s.id === 'hero_16x9_share',
    );
    const vertical = PRIMARY_EXPORT_PRESET_SPECS.find(
      (s) => s.id === 'short_9x16_cut',
    );
    const instagram = PRIMARY_EXPORT_PRESET_SPECS.find(
      (s) => s.id === 'instagram_4x5_feed',
    );
    const batch = PRIMARY_EXPORT_PRESET_SPECS.find(
      (s) => s.id === 'all_delivery_batch',
    );

    expect(master?.captionsSummary).toContain('Captions as a separate track');
    expect(share?.captionsSummary).toContain('Captions burned in');
    expect(vertical?.captionsSummary).toContain('Captions burned in');
    expect(instagram?.title).toBe('Instagram Feed (4:5)');
    expect(instagram?.resolution).toBe('1080×1350');
    expect(instagram?.captionsSummary).toBe('Captions burned in + .srt');
    expect(instagram?.budgetLabel).toBe('Up to 25 MB');
    expect(share?.budgetLabel).toBe('Up to 25 MB');
    expect(vertical?.budgetLabel).toBe('Up to 25 MB');
    expect(batch?.budgetLabel).toBe('Up to 25 MB');

    for (const spec of ALL_EXPORT_PRESET_SPECS) {
      expect(spec.captionsSummary).not.toMatch(/mov_text/i);
      expect(spec.budgetLabel).not.toContain('< 25 MB Cap');
      expect(spec.budgetLabel).not.toContain('Share/9:16 < 25 MB');
    }
  });
});

describe('component render parity: ExportDialog (dark & light themes)', () => {
  it('renders ExportDialog with Instagram Feed (4:5), clean footer, Stop export, disabled Exporting… for active preset, and R6 error causes', () => {
    const job: ExportJob = {
      jobId: 'exp_share_42',
      projectSlug: 'launch-film',
      preset: 'hero_16x9_share',
      status: 'capturing',
      phase: 'Playwright render(t) 4 workers',
      progressPct: 48,
      etaSeconds: 32,
      frame: 432,
      totalFrames: 900,
      fps: 14.5,
      logs: ['[capture] frame 432/900 rendered cleanly'],
      outputs: [
        {
          kind: 'video',
          filename: 'hero-share.mp4',
          relPath: 'renders/hero-share.mp4',
          sizeBytes: 26 * 1024 * 1024,
          mimeType: 'video/mp4',
        },
      ],
      createdAt: '2026-12-01T11:50:00.000Z',
      updatedAt: '2026-12-01T11:55:00.000Z',
    };

    const htmlDark = renderToStaticMarkup(
      React.createElement(ExportDialog, {
        open: true,
        projectSlug: 'launch-film',
        projectDurationSec: 60,
        defaultTheme: 'dark',
        jobs: [job],
        activeJobId: 'exp_share_42',
        onClose: () => {},
        onStartExport: () => {},
        onCancelExport: () => {},
      }),
    );

    expect(htmlDark).toContain('data-theme="dark"');
    expect(htmlDark).toContain('vs-export-sheet');
    expect(htmlDark).not.toContain('vs-exp-btn');
    expect(htmlDark).not.toContain('vs-exp-badge');
    expect(htmlDark).toContain('16:9 Master');
    expect(htmlDark).toContain('16:9 Share Cut');
    expect(htmlDark).toContain('9:16 Vertical Cut');
    expect(htmlDark).toContain('Instagram Feed (4:5)');
    expect(htmlDark).toContain('1080×1350');
    expect(htmlDark).toContain('data-preset-option="instagram_4x5_feed"');
    expect(htmlDark).toContain('All Delivery Formats (Batch)');
    // R3: No POST endpoint or footer Cancel; active job uses "Stop export"; primary disabled as "Exporting…"
    expect(htmlDark).not.toContain('POST ./api/');
    expect(htmlDark).not.toContain('vs-export-endpoint');
    expect(htmlDark).not.toContain('>Cancel</button>');
    expect(htmlDark).toContain('Stop export');
    expect(htmlDark).toContain('vs-btn vs-btn-ghost vs-btn-danger');
    expect(htmlDark).toContain('disabled=""');
    expect(htmlDark).toContain('Exporting…');
    // R8: User-word preset copy & Parallel renders option
    expect(htmlDark).toContain('Captions as a separate track');
    expect(htmlDark).toContain('Captions burned in');
    expect(htmlDark).toContain('Up to 25 MB');
    expect(htmlDark).toContain('Parallel renders');
    expect(htmlDark).not.toContain('mov_text');
    expect(htmlDark).not.toContain('2 pages');
    expect(htmlDark).not.toContain('>Workers<');

    expect(htmlDark).toContain('Capturing frames');
    expect(htmlDark).toContain('432 / 900 frames · 0:32 left');
    expect(htmlDark).toContain('Exceeds 25 MB (+1.00 MB)');
    expect(htmlDark).toContain('[capture] frame 432/900 rendered cleanly');

    // R6: Failed job with unknown error
    const failedJob: ExportJob = {
      ...job,
      jobId: 'exp_fail_99',
      status: 'failed',
      phase: 'encoding',
      progressPct: 62,
      etaSeconds: 0,
      error: 'FFmpeg exited with code 1: libx264 init failed',
      logs: ['[ffmpeg] error opening encoder'],
      outputs: [],
    };

    const htmlFailed = renderToStaticMarkup(
      React.createElement(ExportDialog, {
        open: true,
        projectSlug: 'launch-film',
        projectDurationSec: 60,
        defaultTheme: 'dark',
        jobs: [failedJob],
        activeJobId: 'exp_fail_99',
        onClose: () => {},
        onStartExport: () => {},
      }),
    );

    expect(htmlFailed).not.toContain('role="progressbar"');
    expect(htmlFailed).toContain('Couldn&#x27;t finish this export.');
    expect(htmlFailed).toContain('Try again');
    expect(htmlFailed).toContain('<details');
    expect(htmlFailed).toContain('<summary>Details</summary>');
    expect(htmlFailed).toContain(
      'FFmpeg exited with code 1: libx264 init failed',
    );
    expect(htmlFailed).toContain('[ffmpeg] error opening encoder');

    // R6: Failed job with missing ffmpeg
    const missingFfmpegJob: ExportJob = {
      ...failedJob,
      jobId: 'exp_no_ffmpeg',
      error: 'spawn ffmpeg ENOENT',
      logs: ['Error: spawn ffmpeg ENOENT'],
    };

    const htmlMissingFfmpeg = renderToStaticMarkup(
      React.createElement(ExportDialog, {
        open: true,
        projectSlug: 'launch-film',
        projectDurationSec: 60,
        defaultTheme: 'dark',
        jobs: [missingFfmpegJob],
        activeJobId: 'exp_no_ffmpeg',
        onClose: () => {},
        onStartExport: () => {},
      }),
    );
    expect(htmlMissingFfmpeg).toContain(
      'Couldn&#x27;t start the export because the video encoder is missing.',
    );

    const htmlClosed = renderToStaticMarkup(
      React.createElement(ExportDialog, {
        open: false,
        projectSlug: 'launch-film',
        projectDurationSec: 60,
        jobs: [],
        onClose: () => {},
        onStartExport: () => {},
      }),
    );
    expect(htmlClosed).toBe('');
  });

  it('disables Export all under Music lock or HOLD and omits brand defaults from Master metadata', () => {
    const htmlLocked = renderToStaticMarkup(
      React.createElement(ExportDialog, {
        open: true,
        projectSlug: 'sample-project',
        projectTitle: 'Episode One',
        projectDurationSec: 45,
        defaultTheme: 'dark',
        jobs: [],
        musicLockMismatch: {
          message: 'Audio track changed.',
          expectedTrack: 'theme.wav',
          actualAsset: 'alt.wav',
        },
        onClose: () => {},
        onStartExport: () => {},
      }),
    );
    expect(htmlLocked).toContain('data-testid="export-all-btn"');
    expect(htmlLocked).toContain('aria-disabled="true"');
    expect(htmlLocked).not.toContain('Domios Studio');
    expect(htmlLocked).not.toContain('Copyright 2026 Domios');
    expect(htmlLocked).not.toContain('domios-demo');

    const htmlHeld = renderToStaticMarkup(
      React.createElement(ExportDialog, {
        open: true,
        projectSlug: 'sample-project',
        projectTitle: 'Episode One',
        projectDurationSec: 45,
        defaultTheme: 'dark',
        jobs: [],
        heldSlots: [{ clipId: 'c1', shotId: 'SH01', reason: 'Pending review' }],
        onClose: () => {},
        onStartExport: () => {},
      }),
    );
    expect(htmlHeld).toContain('Shot on HOLD');
    expect(htmlHeld).toContain('data-testid="export-all-btn"');
    expect(htmlHeld).toContain('aria-disabled="true"');
  });
});
