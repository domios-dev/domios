import { type DomiosStudioStateSnapshot, type StudioSseEvent } from '../shared/api-contract';
import {
  STUDIO_STATE_SCHEMA_VERSION,
  type ClipStatus,
  type ExportJob,
  type Generation,
  type MediaAsset,
  type OpenHandlePayload,
  type RegionComment,
  type TimelineClip,
} from '../shared/schema';
import { resolveGenerationThumbUrl } from '../features/generation/generation-adapter';
import type {
  ProjectAttention,
  ProjectLiveActivity,
} from '../features/projects/ProjectSwitcher';
import { clamp, getTimelineDurationSec, roundTime, splitClipAtPlayhead } from '../shared/timeline-ops';
import { type DomiosMessageMeta } from '../bridge/domios-bridge';

import {
  isLeaseActive,
  generateUlid,
  truncateReplyBubble,
  upsertCommentInList,
} from './studio-store-helpers';
import type { StudioStoreState } from './studio-store-types';
import type { StudioStoreContext } from './studio-store-context';

export function createEventsActions(
  { set, get, commitTimeline, applyClipStatusLocally }: StudioStoreContext,
): Pick<StudioStoreState,
  | 'applyOpenHandle'
  | 'applySseEvent'
  | 'getStudioStateSnapshot'
> {
  return {
    applyOpenHandle(event: OpenHandlePayload, _meta?: DomiosMessageMeta) {
      const state = get();
      const project = state.activeProject;
      const now = new Date().toISOString();

      switch (event.handle) {
        case 'render_progress': {
          const p = event.payload;
          const pct =
            p.progressPct !== undefined
              ? p.progressPct
              : p.progress !== undefined
                ? Math.round(p.progress * 100)
                : 0;
          const existing = state.exportJobs.find((j) => j.jobId === p.jobId);
          const updated: ExportJob = {
            jobId: p.jobId,
            projectSlug: p.projectSlug,
            preset: p.preset,
            status: p.status,
            phase: p.phase ?? p.status,
            progressPct: clamp(pct, 0, 100),
            etaSeconds: p.etaSeconds ?? p.etaSec ?? null,
            frame: p.frame,
            totalFrames: p.totalFrames,
            fps: p.fps,
            logs: existing?.logs ?? [],
            outputs: existing?.outputs ?? [],
            error: p.error,
            createdAt: existing?.createdAt ?? now,
            updatedAt: now,
          };
          set({
            exportJobs: [
              updated,
              ...state.exportJobs.filter((j) => j.jobId !== p.jobId),
            ],
            activeExportJobId: p.jobId,
          });
          break;
        }

        case 'scene_register': {
          if (!project || event.payload.projectSlug !== project.metadata.slug) return;
          const s = event.payload.scene;
          const asset: MediaAsset = {
            id: `med_scene_${s.id}`,
            kind: 'html_scene',
            name: s.name,
            relPath: s.entry,
            sceneId: s.id,
            sceneKind: s.kind,
            durationSec: s.durationSec,
            fps: s.fps,
            supportsAspectRatios: s.supportsAspectRatios,
            supportsThemes: s.supportsThemes,
            appBuildRef: s.appBuildRef,
            defaultProps: s.defaultProps,
            thumbRelPath: s.posterPath,
            addedAt: now,
          };
          const exists = project.mediaBin.some(
            (m) => m.id === asset.id || m.sceneId === asset.sceneId,
          );
          set({
            activeProject: {
              ...project,
              mediaBin: exists
                ? project.mediaBin.map((m) =>
                    m.id === asset.id || m.sceneId === asset.sceneId ? asset : m,
                  )
                : [...project.mediaBin, asset],
            },
          });
          if (event.payload.autoInsertTrackId) {
            get().insertMediaAssetToTimeline(asset, {
              trackId: event.payload.autoInsertTrackId,
            });
          }
          break;
        }

        case 'timeline_sync': {
          if (!project || event.payload.projectSlug !== project.metadata.slug) return;
          const p = event.payload;
          if (p.op === 'seek' && p.timeSec !== undefined) {
            get().setPlayheadSec(p.timeSec);
          } else if (p.op === 'add_clip' && p.clip) {
            get().addClipToTimeline(p.clip);
          } else if (p.op === 'update_clip' && p.clip) {
            get().updateClipProperties(p.clip.id, () => p.clip!);
          } else if (p.op === 'remove_clip' && p.clipId) {
            get().deleteSelectedClip(p.clipId);
          } else if (p.op === 'split_clip' && p.clipId && p.splitAtSec !== undefined) {
            const res = splitClipAtPlayhead(project.timeline, p.clipId, p.splitAtSec);
            if (res) commitTimeline(res.timeline, true);
          } else if (p.op === 'set_clip_status' && p.clipId && p.status !== undefined) {
            applyClipStatusLocally(p.clipId, p.status);
          } else if (p.op === 'upsert_captions' && p.captions) {
            const trackId = project.captions.activeTrackId ?? 'cap_en';
            set({
              activeProject: {
                ...project,
                captions: {
                  activeTrackId: trackId,
                  tracks: project.captions.tracks.map((t) =>
                    t.id === trackId ? { ...t, cues: p.captions! } : t,
                  ),
                },
              },
            });
          } else if (p.op === 'replace_cut_list' && p.clips) {
            commitTimeline({ ...project.timeline, clips: p.clips }, true);
          }
          break;
        }

        case 'region_feedback': {
          const p = event.payload;
          if (!project || (p.projectSlug && p.projectSlug !== project.metadata.slug)) {
            return;
          }
          const cid = p.commentId || p.id;
          if (p.action === 'reply' && cid && p.text) {
            const replyStatus = p.status === 'working' ? 'working' : 'replied';
            const replyObj = {
              id: generateUlid(),
              text: p.text,
              shortReply: truncateReplyBubble(p.text, 140),
              status: replyStatus as 'working' | 'replied',
              author: p.author ?? { kind: 'agent' as const },
              at: now,
            };
            set((s) => {
              const nextComments = s.comments.map((c) =>
                c.id === cid
                  ? {
                      ...c,
                      status: replyStatus as 'working' | 'replied',
                      replies: [...c.replies, replyObj],
                      updatedAt: now,
                    }
                  : c,
              );
              return {
                comments: nextComments,
                activeProject: s.activeProject
                  ? { ...s.activeProject, comments: nextComments }
                  : null,
              };
            });
          } else if (p.action === 'resolve' && cid) {
            set((s) => {
              const nextComments = s.comments.map((c) => {
                if (c.id !== cid) return c;
                const nextReplies =
                  p.text && p.text.trim()
                    ? [
                        ...c.replies,
                        {
                          id: generateUlid(),
                          text: p.text.trim(),
                          shortReply: truncateReplyBubble(p.text.trim(), 140),
                          status: 'resolved' as const,
                          author: p.author ?? { kind: 'agent' as const },
                          at: now,
                        },
                      ]
                    : c.replies;
                return {
                  ...c,
                  status: 'resolved' as const,
                  replies: nextReplies,
                  resolvedRevision: p.revision ?? c.resolvedRevision,
                  resolvedAt: now,
                  updatedAt: now,
                };
              });
              return {
                comments: nextComments,
                activeProject: s.activeProject
                  ? { ...s.activeProject, comments: nextComments }
                  : null,
              };
            });
          } else if (p.action === 'reopen' && cid) {
            set((s) => {
              const nextComments = s.comments.map((c) => {
                if (c.id !== cid) return c;
                const next = { ...c, status: 'open' as const, updatedAt: now };
                delete next.resolvedAt;
                delete next.resolvedRevision;
                return next;
              });
              return {
                comments: nextComments,
                activeProject: s.activeProject
                  ? { ...s.activeProject, comments: nextComments }
                  : null,
              };
            });
          } else if (p.action === 'create' && p.text) {
            const newComment: RegionComment = {
              id: cid || generateUlid(),
              timeSec: p.timeSec ?? state.playheadSec,
              aspectRatio: p.aspectRatio ?? state.aspectRatio,
              ...(p.bbox ? { bbox: p.bbox } : {}),
              ...(p.clipId ? { clipId: p.clipId } : {}),
              text: p.text,
              author: p.author ?? { kind: 'agent' },
              status: p.status ?? 'open',
              replies: [],
              createdAt: now,
              updatedAt: now,
            };
            set((s) => {
              const nextComments = upsertCommentInList(s.comments, newComment);
              return {
                comments: nextComments,
                activeProject: s.activeProject
                  ? { ...s.activeProject, comments: nextComments }
                  : null,
              };
            });
          }
          break;
        }

        case 'generation': {
          const p = event.payload;
          if (!project || (p.projectSlug && p.projectSlug !== project.metadata.slug)) {
            return;
          }
          const targetClipId = p.clipId || (p.generationId ? `clip_${p.generationId}` : undefined);
          if (!targetClipId) return;

          const existingClip = project.timeline.clips.find(
            (c) => c.id === targetClipId || (p.generationId && c.generation?.id === p.generationId),
          );
          const nextStatus: Generation['status'] =
            p.action === 'complete'
              ? 'done'
              : p.action === 'fail'
                ? 'failed'
                : p.status ?? existingClip?.generation?.status ?? 'queued';
          const transitioningToDone = Boolean(
            existingClip?.generation &&
              existingClip.generation.status !== 'done' &&
              nextStatus === 'done',
          );
          const nowMs = Date.now();

          if (existingClip) {
            const nextGen: Generation = {
              id: p.generationId ?? existingClip.generation?.id ?? `gen_${existingClip.id}`,
              ...(existingClip.generation ?? { progress: 0, refs: existingClip.refs ?? [] }),
              status: nextStatus,
              ...(p.engineId !== undefined ? { engineId: p.engineId } : {}),
              ...(p.generator !== undefined ? { generator: p.generator } : {}),
              ...(p.model !== undefined ? { model: p.model } : {}),
              ...(p.workflow !== undefined ? { workflow: p.workflow } : {}),
              ...(p.nodeId !== undefined ? { nodeId: p.nodeId } : {}),
              ...(p.nodeName !== undefined ? { nodeName: p.nodeName } : {}),
              ...(p.gpuLabel !== undefined ? { gpuLabel: p.gpuLabel } : {}),
              ...(p.machine !== undefined ? { machine: p.machine } : {}),
              ...(p.gpu !== undefined ? { gpu: p.gpu } : {}),
              ...(p.queuePosition !== undefined ? { queuePosition: p.queuePosition } : {}),
              ...(p.progress !== undefined ? { progress: p.progress } : {}),
              ...(p.eta !== undefined ? { eta: p.eta } : {}),
              ...(p.thumbPath !== undefined ? { thumbPath: p.thumbPath } : {}),
              ...(p.reason !== undefined ? { reason: p.reason } : {}),
              ...(nextStatus === 'done' ? { progress: 100, completedAt: now } : {}),
              updatedAt: now,
            };

            const nextClip: TimelineClip = {
              ...existingClip,
              ...(p.mediaId ? { mediaId: p.mediaId } : {}),
              ...(nextStatus === 'done' ? { status: 'in_review' as ClipStatus } : {}),
              generation: nextGen,
            };

            const nextThumbUrl = resolveGenerationThumbUrl(
              project.metadata.slug,
              nextClip,
              project.mediaBin,
            );
            const prevThumb = state.generationThumbCache[existingClip.id];
            const shouldUpdateThumb =
              Boolean(nextThumbUrl) &&
              (!prevThumb ||
                (prevThumb.url !== nextThumbUrl && nowMs - prevThumb.updatedAtMs >= 1000));

            set((s) => {
              if (!s.activeProject) return s;
              return {
                activeProject: {
                  ...s.activeProject,
                  timeline: {
                    ...s.activeProject.timeline,
                    clips: s.activeProject.timeline.clips.map((c) =>
                      c.id === existingClip.id ? nextClip : c,
                    ),
                  },
                },
                ...(transitioningToDone
                  ? {
                      completingGenerationClips: {
                        ...s.completingGenerationClips,
                        [existingClip.id]: nowMs,
                      },
                    }
                  : {}),
                ...(shouldUpdateThumb && nextThumbUrl
                  ? {
                      generationThumbCache: {
                        ...s.generationThumbCache,
                        [existingClip.id]: { url: nextThumbUrl, updatedAtMs: nowMs },
                      },
                    }
                  : {}),
              };
            });

            if (transitioningToDone) {
              setTimeout(() => {
                set((s) => {
                  const next = { ...s.completingGenerationClips };
                  if (next[existingClip.id] === nowMs) delete next[existingClip.id];
                  return { completingGenerationClips: next };
                });
              }, 280);
            }
          } else if (p.action === 'add') {
            const trackId =
              p.trackId ??
              project.timeline.tracks.find((t) => t.kind === 'video')?.id ??
              project.timeline.tracks[0]?.id ??
              'trk_video_1';
            const durationSec = p.durationSec ?? 5;
            const newClip: TimelineClip = {
              id: targetClipId,
              trackId,
              mediaId: p.mediaId ?? null,
              name: p.name ?? p.model ?? `Generation ${targetClipId}`,
              startSec: p.startSec ?? 0,
              durationSec,
              inSec: 0,
              outSec: durationSec,
              playbackRate: 1,
              volume: 1,
              muted: false,
              status: 'in_progress',
              transform: {
                x: 0,
                y: 0,
                scaleX: 1,
                scaleY: 1,
                rotationDeg: 0,
                anchorX: 0.5,
                anchorY: 0.5,
                opacity: 1,
                crop: { top: 0, right: 0, bottom: 0, left: 0 },
              },
              keyframes: [],
              generation: {
                id: p.generationId ?? `gen_${targetClipId}`,
                status: nextStatus,
                progress: p.progress ?? 0,
                refs: [],
                ...(p.engineId ? { engineId: p.engineId } : {}),
                ...(p.generator ? { generator: p.generator } : {}),
                ...(p.model ? { model: p.model } : {}),
                ...(p.workflow ? { workflow: p.workflow } : {}),
                ...(p.nodeId ? { nodeId: p.nodeId } : {}),
                ...(p.nodeName ? { nodeName: p.nodeName } : {}),
                ...(p.gpuLabel ? { gpuLabel: p.gpuLabel } : {}),
                ...(p.eta !== undefined ? { eta: p.eta } : {}),
                ...(p.thumbPath ? { thumbPath: p.thumbPath } : {}),
                startedAt: now,
                updatedAt: now,
              },
            };
            set((s) =>
              s.activeProject
                ? {
                    activeProject: {
                      ...s.activeProject,
                      timeline: {
                        ...s.activeProject.timeline,
                        clips: [...s.activeProject.timeline.clips, newClip],
                      },
                    },
                  }
                : s,
            );
          }
          break;
        }

        case 'open_project': {
          const p = event.payload;
          const targetSlug = p.project ?? p.projectSlug ?? p.slug;
          if (!targetSlug) return;
          void get()
            .loadProject(targetSlug)
            .then(() => {
              const st = get();
              const loaded = st.activeProject;
              if (!loaded || loaded.metadata.slug !== targetSlug) return;
              if (p.clipId) {
                st.setSelectedClipId(p.clipId);
              } else if (p.shotId) {
                const match = loaded.timeline.clips.find((c) => c.slot?.shotId === p.shotId);
                if (match) st.setSelectedClipId(match.id);
              }
              if (typeof p.timeSec === 'number' && Number.isFinite(p.timeSec)) {
                st.setPlayheadSec(p.timeSec);
              }
            });
          break;
        }
      }
    },

    applySseEvent(event: StudioSseEvent) {
      const state = get();
      const project = state.activeProject;

      switch (event.type) {
        case 'project_summary': {
          set({ projects: event.projects, backendConnected: true });
          break;
        }

        case 'media_ready':
        case 'media_imported':
        case 'scene_registered': {
          if (!project || event.projectSlug !== project.metadata.slug) return;
          const exists = project.mediaBin.some((m) => m.id === event.asset.id);
          set({
            activeProject: {
              ...project,
              mediaBin: exists
                ? project.mediaBin.map((m) =>
                    m.id === event.asset.id ? event.asset : m,
                  )
                : [...project.mediaBin, event.asset],
            },
          });
          void get().loadLibrary(event.projectSlug);
          break;
        }

        case 'timeline_synced': {
          if (!project || event.projectSlug !== project.metadata.slug) return;
          if (
            event.op === 'set_clip_status' &&
            event.clipId &&
            event.status !== undefined
          ) {
            applyClipStatusLocally(event.clipId, event.status, event.revision);
          } else if (event.op === 'seek' && event.timeSec !== undefined) {
            get().setPlayheadSec(event.timeSec);
          } else if (event.revision > project.metadata.revision) {
            void get().refreshActiveProjectSilently(event.projectSlug);
            void get().loadLibrary(event.projectSlug);
          }
          break;
        }

        case 'project_saved': {
          void get().refreshProjects();
          if (!project || event.projectSlug !== project.metadata.slug) return;
          if (event.revision > project.metadata.revision) {
            set({
              activeProject: {
                ...project,
                metadata: {
                  ...project.metadata,
                  revision: event.revision,
                  updatedAt: event.updatedAt,
                },
              },
            });
            void get().loadLibrary(event.projectSlug);
          }
          break;
        }

        case 'comment_updated': {
          if (!project || event.projectSlug !== project.metadata.slug) {
            if (event.comment.status !== 'resolved') {
              set((s) => {
                if (s.projectAttentionBySlug[event.projectSlug] === 'failed') return s;
                return {
                  projectAttentionBySlug: {
                    ...s.projectAttentionBySlug,
                    [event.projectSlug]: 'reply',
                  },
                };
              });
            }
            return;
          }
          set((s) => {
            const nextComments = upsertCommentInList(s.comments, event.comment);
            return {
              comments: nextComments,
              activeProject: s.activeProject
                ? { ...s.activeProject, comments: nextComments }
                : null,
            };
          });
          break;
        }

        case 'lease_updated': {
          const active = isLeaseActive(event.lease);
          set((s) => {
            const prevAct = s.projectActivityBySlug[event.projectSlug] ?? {};
            const isCurrent = s.activeProject?.metadata.slug === event.projectSlug;
            return {
              ...(isCurrent ? { activeLease: active ? event.lease : null } : {}),
              projectActivityBySlug: {
                ...s.projectActivityBySlug,
                [event.projectSlug]: {
                  ...prevAct,
                  workingAgentsCount: active ? 1 : 0,
                },
              },
              ...(isCurrent && s.activeProject
                ? { activeProject: { ...s.activeProject, lease: event.lease } }
                : {}),
            };
          });
          break;
        }

        case 'generation_updated': {
          const isCurrent = project && event.projectSlug === project.metadata.slug;
          if (isCurrent && project) {
            const prevClip = project.timeline.clips.find((c) => c.id === event.clipId);
            const transitioningToDone = Boolean(
              prevClip?.generation &&
                prevClip.generation.status !== 'done' &&
                event.generation.status === 'done',
            );
            const nowMs = Date.now();

            set((s) => {
              if (!s.activeProject) return s;
              const nextClips = s.activeProject.timeline.clips.map((c) =>
                c.id === event.clipId
                  ? {
                      ...c,
                      ...(event.generation.outputMediaId
                        ? { mediaId: event.generation.outputMediaId }
                        : {}),
                      generation: event.generation,
                    }
                  : c,
              );
              const updatedClip = nextClips.find((c) => c.id === event.clipId);
              const thumbUrl = updatedClip
                ? resolveGenerationThumbUrl(
                    s.activeProject.metadata.slug,
                    updatedClip,
                    s.activeProject.mediaBin,
                  )
                : null;
              const prevThumb = s.generationThumbCache[event.clipId];
              const shouldUpdateThumb =
                Boolean(thumbUrl) &&
                (!prevThumb ||
                  (prevThumb.url !== thumbUrl && nowMs - prevThumb.updatedAtMs >= 1000));

              return {
                activeProject: {
                  ...s.activeProject,
                  timeline: { ...s.activeProject.timeline, clips: nextClips },
                },
                ...(transitioningToDone
                  ? {
                      completingGenerationClips: {
                        ...s.completingGenerationClips,
                        [event.clipId]: nowMs,
                      },
                    }
                  : {}),
                ...(shouldUpdateThumb && thumbUrl
                  ? {
                      generationThumbCache: {
                        ...s.generationThumbCache,
                        [event.clipId]: { url: thumbUrl, updatedAtMs: nowMs },
                      },
                    }
                  : {}),
              };
            });

            if (transitioningToDone) {
              setTimeout(() => {
                set((s) => {
                  const next = { ...s.completingGenerationClips };
                  if (next[event.clipId] === nowMs) delete next[event.clipId];
                  return { completingGenerationClips: next };
                });
              }, 280);
            }

            void get().loadLibrary(event.projectSlug);
            void get().loadProjectLint(event.projectSlug);
          } else {
            const genStatus = event.generation.status;
            set((s) => {
              const prev = s.projectActivityBySlug[event.projectSlug] ?? {};
              const curCount = prev.generatingCount ?? 0;
              let nextCount = curCount;
              let failed = prev.failed;
              if (
                genStatus === 'running' ||
                genStatus === 'queued' ||
                genStatus === 'waiting_for_node'
              ) {
                nextCount = Math.max(1, curCount);
                failed = false;
              } else if (genStatus === 'done') {
                nextCount = Math.max(0, curCount - 1);
              } else if (genStatus === 'failed') {
                nextCount = Math.max(0, curCount - 1);
                failed = true;
              }
              return {
                projectActivityBySlug: {
                  ...s.projectActivityBySlug,
                  [event.projectSlug]: { ...prev, generatingCount: nextCount, failed },
                },
                ...(genStatus === 'failed'
                  ? {
                      projectAttentionBySlug: {
                        ...s.projectAttentionBySlug,
                        [event.projectSlug]: 'failed' as ProjectAttention,
                      },
                    }
                  : {}),
              };
            });
          }
          break;
        }

        case 'ops_applied': {
          // ZERO toast on ops_applied; 1.2s accent outline fade on changed clips;
          // owner playhead NEVER moves unless optional followChanges is turned on.
          if (!project || event.projectSlug !== project.metadata.slug) return;
          const nowMs = Date.now();
          const fadePatch: Record<string, number> = {};
          for (const cid of event.changedClipIds) {
            fadePatch[cid] = nowMs;
          }
          const needsRefresh = event.revision > project.metadata.revision;
          set((s) => {
            if (!s.activeProject) return s;
            const prevLog = s.activeProject.changeLog ?? [];
            const exists = prevLog.some((e) => e.id === event.entry.id);
            const nextLogAsc = exists ? prevLog : [...prevLog, event.entry];
            const nextChangeLogDesc = s.changeLog.some((e) => e.id === event.entry.id)
              ? s.changeLog
              : [event.entry, ...s.changeLog];
            return {
              changeLog: nextChangeLogDesc,
              recentChangedClipIds: { ...s.recentChangedClipIds, ...fadePatch },
              activeProject: {
                ...s.activeProject,
                metadata: {
                  ...s.activeProject.metadata,
                  revision: Math.max(s.activeProject.metadata.revision, event.revision),
                },
                changeLog: nextLogAsc,
              },
            };
          });
          if (needsRefresh) {
            void get().refreshActiveProjectSilently(event.projectSlug, event.changedClipIds);
          } else if (get().followChanges && event.changedClipIds.length > 0) {
            const changedClip = project.timeline.clips.find((c) =>
              event.changedClipIds.includes(c.id),
            );
            if (changedClip) {
              get().setPlayheadSec(changedClip.startSec);
            }
          }
          void get().loadLibrary(event.projectSlug);
          break;
        }

        case 'export_progress':
        case 'export_complete':
        case 'export_failed': {
          const job = event.job;
          set((s) => {
            const prevAct = s.projectActivityBySlug[job.projectSlug] ?? {};
            const nextAct: ProjectLiveActivity =
              event.type === 'export_progress'
                ? { ...prevAct, failed: false, renderingPct: job.progressPct }
                : event.type === 'export_failed'
                  ? { ...prevAct, failed: true, renderingPct: null }
                  : { ...prevAct, renderingPct: null };
            const isBackground =
              s.activeProject && job.projectSlug !== s.activeProject.metadata.slug;
            return {
              exportJobs: [
                job,
                ...s.exportJobs.filter((j) => j.jobId !== job.jobId),
              ],
              activeExportJobId: job.jobId,
              projectActivityBySlug: {
                ...s.projectActivityBySlug,
                [job.projectSlug]: nextAct,
              },
              ...(event.type === 'export_failed' && isBackground
                ? {
                    projectAttentionBySlug: {
                      ...s.projectAttentionBySlug,
                      [job.projectSlug]: 'failed' as ProjectAttention,
                    },
                  }
                : {}),
            };
          });
          if (event.type === 'export_complete') {
            const outPath = job.outputs[0]?.relPath ?? `renders/${job.preset}`;
            get().showToast(`Exported to ${outPath}`);
            if (project && job.projectSlug === project.metadata.slug) {
              void get().loadLibrary(job.projectSlug);
            }
          }
          break;
        }
      }
    },

    getStudioStateSnapshot(): DomiosStudioStateSnapshot {
      const state = get();
      const project = state.activeProject;

      const activeJob =
        state.exportJobs.find((j) => j.jobId === state.activeExportJobId) ??
        state.exportJobs.find(
          (j) =>
            j.status === 'queued' ||
            j.status === 'capturing' ||
            j.status === 'encoding' ||
            j.status === 'muxing',
        ) ??
        null;

      return {
        schema: STUDIO_STATE_SCHEMA_VERSION,
        projectSlug: project?.metadata.slug ?? null,
        theme: state.theme,
        playheadSec: roundTime(state.playheadSec),
        durationSec: project
          ? roundTime(
              Math.max(
                project.metadata.durationSec,
                getTimelineDurationSec(project.timeline),
              ),
            )
          : 0,
        playing: state.isPlaying,
        aspectRatio: state.aspectRatio,
        selectedClipIds: state.selectedClipId ? [state.selectedClipId] : [],
        trackCount: project?.timeline.tracks.length ?? 0,
        sceneCount:
          project?.mediaBin.filter((m) => m.kind === 'html_scene').length ?? 0,
        activeExportJobId: activeJob?.jobId ?? null,
        activeExportProgress: activeJob
          ? clamp(activeJob.progressPct / 100, 0, 1)
          : null,
      };
    },
  };
}
