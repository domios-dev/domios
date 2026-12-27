import { useSyncExternalStore, type RefObject } from "react";
import { X } from "lucide-react";
import { AnchoredPopover } from "../../shared/AnchoredPopover";
import { COMPOSER_BUTTON_BASE } from "../composerButton";
import {
  dictationWaveformBars,
  isDictationLevelSilent,
  QUIET_DICTATION_SAMPLE,
} from "./dictationLevelModel";
import type { LiveDictation } from "./useLiveDictation";
import { t } from "../../../i18n";

const NOOP_SUBSCRIBE = () => () => {};
const READ_QUIET = () => QUIET_DICTATION_SAMPLE;

function DictationWaveform({ dictation, phase }: { dictation: LiveDictation; phase: "starting" | "listening" | "finishing" }) {
  const sample = useSyncExternalStore(
    dictation.subscribeLevel ?? NOOP_SUBSCRIBE,
    dictation.readLevel ?? READ_QUIET,
    dictation.readLevel ?? READ_QUIET,
  );
  const liveLevel = phase === "listening" ? sample.level : 0;
  const bars = dictationWaveformBars(liveLevel, sample.tick);
  const silent = phase !== "listening" || isDictationLevelSilent(liveLevel);
  return (
    <span
      className="ct-dictation-waveform"
      data-testid="dictation-waveform"
      data-phase={phase}
      data-level={liveLevel.toFixed(2)}
      data-silent={silent ? "true" : "false"}
      aria-hidden="true"
    >
      {bars.map((height, index) => (
        <span
          key={index}
          className="ct-dictation-bar"
          style={{ transform: `scaleY(${height.toFixed(3)})` }}
        />
      ))}
    </span>
  );
}

/** Quiet, live voice presence rendered inside the composer's trailing action slot without layout jump. */
export function DictationPresence({ dictation }: { dictation: LiveDictation }) {
  if (dictation.phase === "idle") return null;
  const phase = dictation.phase;
  const label = phase === "starting"
    ? t("Starting dictation")
    : phase === "finishing"
      ? t("Finishing dictation")
      : t("Listening");
  return (
    <div className="ct-dictation-presence" data-testid="dictation-presence" data-phase={phase}>
      <span role="status" className="sr-only">{label}</span>
      <DictationWaveform dictation={dictation} phase={phase} />
      <button
        type="button"
        className={`${COMPOSER_BUTTON_BASE} ct-composer-inner-control ct-dictation-cancel rounded-full border-0 bg-transparent`}
        aria-label="Cancel dictation"
        title="Cancel dictation"
        onPointerDown={event => event.preventDefault()}
        onClick={dictation.cancel}
      >
        <X size={14} strokeWidth={2.2} aria-hidden="true" />
      </button>
    </div>
  );
}

/** Compact floating glass error bubble anchored to the round mic button. */
export function DictationStatus({
  dictation,
  anchor,
}: {
  dictation: LiveDictation;
  anchor?: RefObject<HTMLElement | null>;
}) {
  if (!dictation.error) return null;
  const bubble = (
    <div className="ct-dictation-bubble ct-dictation-bubble--error" data-testid="dictation-error-bubble">
      <div className="ct-dictation-bubble__head">
        <span role="alert" className="ct-dictation-error">{dictation.error}</span>
        {dictation.dismissError && (
          <button
            type="button"
            className="ct-dictation-bubble__close"
            aria-label="Dismiss dictation error"
            title="Dismiss"
            onClick={dictation.dismissError}
          >
            <X size={14} strokeWidth={2.2} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
  if (!anchor) return bubble;
  return (
    <AnchoredPopover open anchor={anchor} placement="top-end" gap={12} onClose={dictation.dismissError}>
      {bubble}
    </AnchoredPopover>
  );
}

/** Calm dot + word header status shown in the expanded composer's top bar while dictation is active. */
export function ExpandedDictationStatus({ phase }: { phase: LiveDictation["phase"] }) {
  if (phase === "idle") return null;
  const label = phase === "starting" ? t("Starting") : phase === "finishing" ? t("Finishing") : t("Listening");
  return (
    <span className="ct-expanded-dictation-status" data-testid="expanded-dictation-status" data-phase={phase}>
      <span className="ct-expanded-dictation-dot" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}
