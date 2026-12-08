import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { HttpError, SourceTransportSchema, atomicWriteJson, isPathInside, resolveContainedPath } from '../projects.mjs';
import { killChildProcess, registerChildProcess } from '../media.mjs';
import { redactSecrets } from '../config.mjs';

const MAX_LOCAL_OUTPUT_BYTES = 64 * 1024;
const MAX_COMPLETED_JOB_STATES = 100;

export function createLocalProcessTransport(GenerationTransport, { stripLocalPrefix, assertValidJobId, normalizeRemotePollResponse }) {
class LocalProcessTransport extends GenerationTransport {
  constructor(config = {}, options = {}) {
    super('local');
    const rawAddr = config.dropDir || config.address || options.dropDir || '';
    const resolvedDropDir = rawAddr ? path.resolve(stripLocalPrefix(rawAddr)) : null;
    const allowedRoots = Array.isArray(options.allowedRoots || config.allowedRoots)
      ? (options.allowedRoots || config.allowedRoots).map((r) => path.resolve(r))
      : [
          path.resolve(options.workspaceDir || config.workspaceDir || process.cwd()),
          path.resolve(os.tmpdir()),
        ];
    this.allowedRoots = allowedRoots;
    if (resolvedDropDir && !allowedRoots.some((root) => isPathInside(root, resolvedDropDir))) {
      throw new HttpError(
        403,
        'Local transport dropDir must be contained within configured workspace/library roots.',
        'path_outside_workspace',
      );
    }
    this.dropDir = resolvedDropDir;
    this.command = config.command || options.command || null;
    this.args = Array.isArray(config.args || options.args) ? [...(config.args || options.args)] : [];
    this.cwd = config.cwd || options.cwd || this.dropDir || process.cwd();
    this.nodeName = config.name || config.nodeName || undefined;
    this.label = config.label || config.name || (this.dropDir ? path.basename(this.dropDir) : 'local-worker');
    this.spawnImpl = options.spawnImpl || spawn;
    this.processes = new Map();
    this.jobStates = new Map();
  }

  pruneCompletedJobStates() {
    if (this.jobStates.size <= MAX_COMPLETED_JOB_STATES) return;
    for (const [id, st] of this.jobStates.entries()) {
      if (this.jobStates.size <= MAX_COMPLETED_JOB_STATES) break;
      if (st.status === 'done' || st.status === 'failed' || st.status === 'cancelled') {
        this.jobStates.delete(id);
      }
    }
  }

  getSourceTransport() {
    return SourceTransportSchema.parse({
      kind: 'local',
      label: this.label,
      ...(this.nodeName ? { nodeName: this.nodeName } : {}),
    });
  }

  async submit(job = {}) {
    const sourceTransport = this.getSourceTransport();
    const remoteJobId = assertValidJobId(
      job.jobId || job.id || `local_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    );
    const payload = job.body ?? job.payload ?? job;

    if (!this.dropDir && !this.command) {
      return {
        ok: false,
        status: 'waiting_for_node',
        reason: `Local transport '${this.label}' has neither dropDir nor command configured.`,
        sourceTransport,
      };
    }

    let requestPath = null;
    if (this.dropDir) {
      await fsp.mkdir(this.dropDir, { recursive: true });
      requestPath = await resolveContainedPath(this.dropDir, `${remoteJobId}.request.json`);
      await atomicWriteJson(requestPath, {
        jobId: remoteJobId,
        submittedAt: new Date().toISOString(),
        payload,
      });
    }

    const state = {
      jobId: remoteJobId,
      status: 'queued',
      progress: 0,
      requestPath,
      outputs: [],
      exitCode: null,
      stderr: '',
      stdout: '',
    };
    this.jobStates.set(remoteJobId, state);
    this.pruneCompletedJobStates();

    if (this.command) {
      const childArgs = this.args.map((arg) =>
        String(arg)
          .replace(/\{jobId\}/g, remoteJobId)
          .replace(/\{requestPath\}/g, requestPath || '')
          .replace(/\{dropDir\}/g, this.dropDir || ''),
      );
      const child = registerChildProcess(
        this.spawnImpl(this.command, childArgs, {
          cwd: this.cwd,
          env: {
            ...process.env,
            VS_GENERATION_JOB_ID: remoteJobId,
            ...(requestPath ? { VS_GENERATION_REQUEST_PATH: requestPath } : {}),
            ...(this.dropDir ? { VS_GENERATION_DROP_DIR: this.dropDir } : {}),
          },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        }),
      );
      state.status = 'running';
      this.processes.set(remoteJobId, child);

      child.stdout?.on('data', (chunk) => {
        if (state.stdout.length < MAX_LOCAL_OUTPUT_BYTES) {
          state.stdout = (state.stdout + chunk.toString('utf8')).slice(0, MAX_LOCAL_OUTPUT_BYTES);
        }
      });
      child.stderr?.on('data', (chunk) => {
        if (state.stderr.length < MAX_LOCAL_OUTPUT_BYTES) {
          state.stderr = (state.stderr + chunk.toString('utf8')).slice(0, MAX_LOCAL_OUTPUT_BYTES);
        }
      });
      child.once('error', (err) => {
        state.status = 'failed';
        state.reason = redactSecrets(err?.message || 'Local process spawn failed');
        this.processes.delete(remoteJobId);
        this.pruneCompletedJobStates();
      });
      child.once('close', (code) => {
        state.exitCode = code;
        this.processes.delete(remoteJobId);
        if (state.status === 'cancelled') {
          this.pruneCompletedJobStates();
          return;
        }
        if (code === 0) {
          state.status = 'done';
          state.progress = 100;
          try {
            const parsed = JSON.parse(state.stdout.trim());
            if (parsed && typeof parsed === 'object') {
              if (Array.isArray(parsed.outputs)) state.outputs = parsed.outputs;
              else if (parsed.outputPath) state.outputs = [{ path: parsed.outputPath }];
              if (parsed.thumbPath) state.thumbPath = parsed.thumbPath;
            }
          } catch {
            // stdout wasn't JSON; rely on file-drop resolution in poll()
          }
        } else {
          state.status = 'failed';
          state.reason = redactSecrets(state.stderr.trim() || `Local process exited with code ${code}`);
        }
        this.pruneCompletedJobStates();
      });

      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.on('error', () => {
          // prevent unhandled EPIPE
        });
        try {
          child.stdin.end(JSON.stringify({ jobId: remoteJobId, payload }));
        } catch {
          // ignore stdin write errors
        }
      }
    }

    return {
      ok: true,
      status: state.status,
      remoteJobId,
      requestPath,
      sourceTransport,
    };
  }

  async poll(jobId) {
    const sourceTransport = this.getSourceTransport();
    if (!jobId) {
      return { ok: false, status: 'waiting_for_node', progress: 0, sourceTransport };
    }
    assertValidJobId(jobId);

    const state = this.jobStates.get(jobId);

    // File-drop inspection takes priority when dropDir is configured
    if (this.dropDir) {
      const resultFile = await resolveContainedPath(this.dropDir, `${jobId}.result.json`);
      try {
        const text = await fsp.readFile(resultFile, 'utf8');
        const data = JSON.parse(text);
        const normalized = normalizeRemotePollResponse(data, jobId, 'auto');
        if (state) {
          state.status = normalized.status;
          state.progress = normalized.progress;
          state.outputs = normalized.outputs || [];
        }
        return { ...normalized, sourceTransport };
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          return {
            ok: false,
            status: 'failed',
            progress: 0,
            reason: `Failed to parse local result file: ${err.message}`,
            sourceTransport,
          };
        }
      }

      // Check direct dropped media artifact (<jobId>.mp4 / .png / .wav / .mkv / .webm)
      for (const ext of ['.mp4', '.mkv', '.webm', '.png', '.jpg', '.wav']) {
        const artifactPath = await resolveContainedPath(this.dropDir, `${jobId}${ext}`);
        try {
          const st = await fsp.stat(artifactPath);
          if (st.isFile() && st.size > 0) {
            return {
              ok: true,
              status: 'done',
              progress: 100,
              outputs: [{ filename: path.basename(artifactPath), path: artifactPath }],
              sourceTransport,
            };
          }
        } catch {
          // continue checking
        }
      }

      // Check optional progress sidecar (<jobId>.status.json)
      const statusFile = await resolveContainedPath(this.dropDir, `${jobId}.status.json`);
      try {
        const text = await fsp.readFile(statusFile, 'utf8');
        const data = JSON.parse(text);
        const normalized = normalizeRemotePollResponse(data, jobId, 'auto');
        return { ...normalized, sourceTransport };
      } catch {
        // no status sidecar yet
      }
    }

    if (state) {
      return {
        ok: state.status !== 'failed',
        status: state.status,
        progress: state.progress ?? (state.status === 'done' ? 100 : 0),
        outputs: state.outputs || [],
        ...(state.thumbPath ? { thumbPath: state.thumbPath } : {}),
        ...(state.reason ? { reason: state.reason } : {}),
        sourceTransport,
      };
    }

    return {
      ok: false,
      status: 'waiting_for_node',
      progress: 0,
      reason: `Local job '${jobId}' not found.`,
      sourceTransport,
    };
  }

  async cancel(jobId) {
    const sourceTransport = this.getSourceTransport();
    if (jobId) assertValidJobId(jobId);
    const state = this.jobStates.get(jobId);
    if (state) {
      state.status = 'cancelled';
    }
    const child = this.processes.get(jobId);
    if (child && !child.killed) {
      killChildProcess(child);
      this.processes.delete(jobId);
    }
    if (this.dropDir && jobId) {
      await fsp.mkdir(this.dropDir, { recursive: true });
      const cancelFile = await resolveContainedPath(this.dropDir, `${jobId}.cancel.json`);
      await atomicWriteJson(cancelFile, {
        jobId,
        cancelledAt: new Date().toISOString(),
      });
    }
    this.pruneCompletedJobStates();
    return { ok: true, status: 'cancelled', sourceTransport };
  }
}

  return LocalProcessTransport;
}
