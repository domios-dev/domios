import { omittedImageBytes } from "@codeterm/chat-core";
import { OmittedImage } from "../OmittedImage";
import { useCallback, useId, useMemo, useRef, useState, type CSSProperties } from "react";
import { t } from "@codeterm/chat-core";
import {
  AppWindow,
  AudioLines,
  BarChart3,
  Bot,
  Box,
  ChevronDown,
  ChevronRight,
  Code2,
  Compass,
  Cpu,
  Database,
  Film,
  Folder,
  Gamepad2,
  GitBranch,
  Globe,
  Headphones,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  Monitor,
  Music,
  Palette,
  Radio,
  Rocket,
  Shield,
  SlidersHorizontal,
  Sparkles,
  Terminal,
  Users,
  Video,
  Wrench,
  Zap,
  type LucideIcon,
} from "lucide-react";
import {
  buildAppAreaQuestionCardModel,
  inlineAttachmentSrc,
  type AppChatOrigin,
  type ChatAttachment,
  type NormalizedChatMessage as ChatMessage,
} from "@codeterm/chat-core";
import { readChatRowUiValue, writeChatRowUiValue } from "../chatRowUiState";
import { ImageFullscreen, type FullscreenImage } from "../ImageFullscreen";
import { useLocalImage } from "../localImage";
import { pickUiFontScaleValue } from "../uiFontScale";

const APP_ICON_MAP: Record<string, LucideIcon> = {
  box: Box,
  gamepad: Gamepad2,
  film: Film,
  music: Music,
  sparkles: Sparkles,
  layout: LayoutGrid,
  monitor: Monitor,
  git: GitBranch,
  globe: Globe,
  terminal: Terminal,
  code: Code2,
  chart: BarChart3,
  sliders: SlidersHorizontal,
  layers: Layers,
  cpu: Cpu,
  database: Database,
  palette: Palette,
  wrench: Wrench,
  bot: Bot,
  users: Users,
  shield: Shield,
  rocket: Rocket,
  compass: Compass,
  radio: Radio,
  video: Video,
  headphones: Headphones,
  folder: Folder,
  zap: Zap,
  "audio-lines": AudioLines,
};

function resolveAppIcon(icon?: string | null): LucideIcon {
  const key = icon?.trim().toLowerCase() ?? "";
  return APP_ICON_MAP[key] ?? AppWindow;
}

function AreaScreenshotThumbnail({
  path,
  attachment,
  appTitle,
}: {
  path: string;
  attachment: ChatAttachment | null;
  appTitle: string;
}) {
  const [open, setOpen] = useState<FullscreenImage | null>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const omitted = omittedImageBytes(attachment?.data) ?? omittedImageBytes(attachment?.url);
  const inline = attachment ? inlineAttachmentSrc(attachment) : null;
  const local = useLocalImage(inline || omitted != null ? undefined : path || undefined);
  const src = inline ?? local.src;
  const name = `${appTitle} area`;
  const close = useCallback(() => setOpen(null), []);
  const [loaded, setLoaded] = useState(false);
  if (omitted != null) return <div className="mt-2.5"><OmittedImage bytes={omitted} /></div>;

  return (
    <div ref={anchorRef} className="mt-2.5">
      <button
        type="button"
        data-testid="app-area-question-screenshot"
        aria-label={t("Open area screenshot for {appTitle}", { appTitle })}
        title={src ? t("Click to view full size") : t("{name} (not available)", { name })}
        disabled={!src}
        onClick={() => {
          if (src) setOpen({ name, src, path: path || undefined });
        }}
        // One fixed frame for the still, its skeleton and its fallback, so the message never grows as the image arrives.
        data-loading={src && !loaded ? "" : undefined}
        className={`ct-area-still ct-liquid-interactive relative flex h-44 w-[22rem] max-w-full items-center justify-center overflow-hidden rounded-lg border disabled:cursor-default focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--ct-accent)]${src && !loaded ? " motion-safe:animate-pulse" : ""}`}
        style={{
          borderColor: "color-mix(in srgb, var(--ct-accent, #58a6ff) 32%, var(--ct-border))",
          background: "color-mix(in srgb, var(--ct-bg, #0d1117) 72%, transparent)",
        }}
      >
        {src ? (
          <img
            src={src}
            alt={name}
            onLoad={() => setLoaded(true)}
            onError={local.markFailed}
            className="block max-h-full max-w-full object-contain transition-opacity duration-200"
            style={{ opacity: loaded ? 1 : 0 }}
            draggable={false}
          />
        ) : (
          <span
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs"
            style={{ color: "var(--ct-muted-fg)" }}
          >
            <ImageIcon size={14} strokeWidth={1.75} aria-hidden="true" className={local.failed ? "" : "opacity-60"} />
            <span>Area screenshot</span>
          </span>
        )}
      </button>
      {open && <ImageFullscreen image={open} anchorRef={anchorRef} onClose={close} />}
    </div>
  );
}

export interface AppAreaQuestionCardProps {
  message: ChatMessage;
  origin: AppChatOrigin;
  fontScale?: number;
}

export function AppAreaQuestionCard({ message, origin, fontScale }: AppAreaQuestionCardProps) {
  const model = useMemo(
    () =>
      buildAppAreaQuestionCardModel(origin, message.content, {
        attachments: message.attachments,
        segments: message.segments ?? undefined,
      }),
    [origin, message.content, message.attachments, message.segments],
  );

  const persistKey = `app-area-details:${message.sourceMessageId ?? message.id}`;
  const [detailsOpen, setDetailsOpen] = useState<boolean>(() => {
    const persisted = readChatRowUiValue<boolean>(persistKey);
    return persisted ?? false;
  });
  const detailsId = useId();

  const toggleDetails = useCallback(() => {
    setDetailsOpen((prev) => {
      const next = !prev;
      writeChatRowUiValue(persistKey, next);
      return next;
    });
  }, [persistKey]);

  const Icon = resolveAppIcon(model.appIcon);
  const textSize = pickUiFontScaleValue(fontScale, ["text-xs", "text-sm", "text-base", "text-lg"]);

  return (
    <section
      role="group"
      aria-label={`${model.appTitle} — ${model.badge}`}
      className="mb-3 w-full max-w-4xl min-w-0 mx-auto"
    >
      <div
        data-testid="chat-app-area-question"
        className="ct-card"
        style={{ "--ct-card-tone": "var(--ct-accent)" } as CSSProperties}
      >
        <div className="ct-card__head">
          <span className="ct-card__icon size-[24px]!">
            <Icon size={14} strokeWidth={1.75} aria-hidden="true" />
          </span>
          <span className="ct-card__title min-w-0 truncate" data-testid="app-area-question-app">
            {model.appTitle}
          </span>
          <span className="ct-card__chip shrink-0" data-testid="app-area-question-badge">
            {model.badge}
          </span>
        </div>

        <div className="ct-card__body">
          {model.question && (
            <p
              data-testid="app-area-question-text"
              className={`m-0 whitespace-pre-wrap break-words leading-relaxed select-text ${textSize}`}
              style={{ color: "var(--ct-fg)" }}
            >
              {model.question}
            </p>
          )}

          {model.image && (
            <AreaScreenshotThumbnail
              path={model.image.path}
              attachment={model.image.attachment}
              appTitle={model.appTitle}
            />
          )}

          {model.hasDetails && (
            <div className="mt-2.5 border-t border-[var(--ct-border)]/70 pt-2">
              <button
                type="button"
                data-testid="app-area-question-details-toggle"
                aria-expanded={detailsOpen}
                aria-controls={detailsId}
                onClick={toggleDetails}
                className="inline-flex items-center gap-1.5 rounded px-1 py-0.5 text-xs font-medium transition-colors hover:text-[var(--ct-fg)]"
                style={{ color: "var(--ct-muted-fg)" }}
              >
                {detailsOpen ? (
                  <ChevronDown size={13} aria-hidden="true" />
                ) : (
                  <ChevronRight size={13} aria-hidden="true" />
                )}
                <span>Details</span>
                {model.detailsSummary && (
                  <span className="font-normal opacity-75">· {model.detailsSummary}</span>
                )}
              </button>

              {detailsOpen && (
                <div
                  id={detailsId}
                  data-testid="app-area-question-details"
                  className="mt-2 grid gap-3 text-xs"
                >
                  {model.regionSummary && (
                    <div data-testid="app-area-question-region" className="grid gap-0.5">
                      <span
                        className="text-[11px] font-medium uppercase tracking-wide"
                        style={{ color: "var(--ct-muted-fg)" }}
                      >
                        Region
                      </span>
                      <span style={{ color: "var(--ct-fg)" }}>{model.regionSummary}</span>
                    </div>
                  )}

                  {model.elements.length > 0 && (
                    <div data-testid="app-area-question-elements" className="grid gap-1">
                      <span
                        className="text-[11px] font-medium uppercase tracking-wide"
                        style={{ color: "var(--ct-muted-fg)" }}
                      >
                        Elements
                      </span>
                      <ul className="m-0 grid list-none gap-1 p-0">
                        {model.elements.map((el, index) => (
                          <li
                            key={`${el.role}:${el.agentId ?? ""}:${el.name ?? ""}:${index}`}
                            className="flex flex-wrap items-center gap-1.5"
                          >
                            <span
                              className="font-medium"
                              style={{ color: "var(--ct-muted-fg)" }}
                            >
                              {el.role}
                            </span>
                            {el.name && (
                              <span style={{ color: "var(--ct-fg)" }}>{el.name}</span>
                            )}
                            {el.agentId && (
                              <span
                                data-testid="app-area-element-agent-id"
                                className="inline-flex items-center rounded border border-[var(--ct-border)] px-1.5 py-0.5 font-mono text-[10.5px]"
                                style={{
                                  background: "color-mix(in srgb, var(--ct-surface) 80%, transparent)",
                                  color: "var(--ct-muted-fg)",
                                }}
                              >
                                {el.agentId}
                              </span>
                            )}
                          </li>
                        ))}
                        {model.elementsTruncated > 0 && (
                          <li style={{ color: "var(--ct-muted-fg)" }}>
                            {t("… and {count} more", { count: model.elementsTruncated })}
                          </li>
                        )}
                      </ul>
                    </div>
                  )}

                  {model.stateRows.length > 0 && (
                    <div data-testid="app-area-question-state" className="grid gap-1">
                      <span
                        className="text-[11px] font-medium uppercase tracking-wide"
                        style={{ color: "var(--ct-muted-fg)" }}
                      >
                        State
                      </span>
                      <dl className="m-0 grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-3 gap-y-1">
                        {model.stateRows.map((row) => (
                          <div key={row.key} className="contents">
                            <dt
                              className="truncate font-medium"
                              style={{ color: "var(--ct-muted-fg)" }}
                            >
                              {row.label}
                            </dt>
                            <dd
                              className="m-0 min-w-0 break-words"
                              style={{ color: "var(--ct-fg)" }}
                            >
                              {row.value}
                            </dd>
                          </div>
                        ))}
                      </dl>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
