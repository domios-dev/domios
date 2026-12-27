import { useEffect, useRef, useState, type PointerEvent, type RefObject } from "react";
import { Pipette } from "lucide-react";
import { AnchoredPopover } from "../shared/AnchoredPopover";
import {
  hexToHsv,
  hsvToHex,
  MARKUP_PALETTE_ITEMS,
  normalizeHexColor,
} from "./imageMarkupModel";
import { t } from "../../i18n";

export function ImageMarkupColorPopover({
  open,
  anchorRef,
  color,
  recentColors,
  eyedropperActive,
  onSelectColor,
  onToggleEyedropper,
  onClose,
}: {
  open: boolean;
  anchorRef: RefObject<HTMLButtonElement | null>;
  color: string;
  recentColors: readonly string[];
  eyedropperActive: boolean;
  onSelectColor: (hex: string, closeAfter?: boolean) => void;
  onToggleEyedropper: () => void;
  onClose: () => void;
}) {
  const [customOpen, setCustomOpen] = useState(false);
  const [hsv, setHsv] = useState(() => hexToHsv(color));
  const [hexDraft, setHexDraft] = useState(color.toUpperCase());
  const svAreaRef = useRef<HTMLDivElement>(null);
  const hueBarRef = useRef<HTMLDivElement>(null);
  const draggingSvRef = useRef(false);
  const draggingHueRef = useRef(false);

  useEffect(() => {
    setHsv(hexToHsv(color));
    setHexDraft(color.toUpperCase());
  }, [color]);

  const updateSv = (event: PointerEvent<HTMLDivElement>) => {
    const rect = svAreaRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;
    const s = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const v = Math.min(1, Math.max(0, 1 - (event.clientY - rect.top) / rect.height));
    const next = { ...hsv, s, v };
    setHsv(next);
    const hex = hsvToHex(next.h, next.s, next.v);
    setHexDraft(hex.toUpperCase());
    onSelectColor(hex, false);
  };

  const updateHue = (event: PointerEvent<HTMLDivElement>) => {
    const rect = hueBarRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return;
    const h = Math.min(360, Math.max(0, ((event.clientX - rect.left) / rect.width) * 360));
    const next = { ...hsv, h };
    setHsv(next);
    const hex = hsvToHex(next.h, next.s, next.v);
    setHexDraft(hex.toUpperCase());
    onSelectColor(hex, false);
  };

  const hueColor = hsvToHex(hsv.h, 1, 1);

  return (
    <AnchoredPopover
      open={open}
      anchor={anchorRef}
      placement="top-center"
      gap={10}
      onClose={onClose}
    >
      <div className="ct-markup-color-popover" role="dialog" aria-label="Colour picker">
        <div className="ct-markup-palette-grid" role="group" aria-label="Colour palette">
          {MARKUP_PALETTE_ITEMS.map((item) => (
            <button
              key={item.hex}
              type="button"
              className="ct-markup-palette-swatch"
              aria-label={item.name}
              title={item.name}
              aria-pressed={color.toLowerCase() === item.hex}
              style={{ background: item.hex }}
              onClick={() => onSelectColor(item.hex, true)}
            />
          ))}
        </div>

        {recentColors.length > 0 && (
          <div className="ct-markup-recent-row" role="group" aria-label="Recent colours">
            {recentColors.map((hex) => (
              <button
                key={hex}
                type="button"
                className="ct-markup-recent-swatch"
                aria-label={t("Recent colour {hex}", { hex })}
                title={hex.toUpperCase()}
                aria-pressed={color.toLowerCase() === hex}
                style={{ background: hex }}
                onClick={() => onSelectColor(hex, true)}
              />
            ))}
          </div>
        )}

        {customOpen && (
          <div>
            <div
              ref={svAreaRef}
              className="ct-markup-hsv-area"
              role="application"
              aria-label="Saturation and brightness"
              style={{
                background: `linear-gradient(to top, #000, transparent), linear-gradient(to right, #fff, ${hueColor})`,
              }}
              onPointerDown={(event) => {
                draggingSvRef.current = true;
                event.currentTarget.setPointerCapture?.(event.pointerId);
                updateSv(event);
              }}
              onPointerMove={(event) => {
                if (draggingSvRef.current) updateSv(event);
              }}
              onPointerUp={(event) => {
                draggingSvRef.current = false;
                if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
                  event.currentTarget.releasePointerCapture(event.pointerId);
                }
              }}
            >
              <span
                className="ct-markup-hsv-thumb"
                style={{ left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, background: color }}
              />
            </div>
            <div
              ref={hueBarRef}
              className="ct-markup-hue-bar"
              role="slider"
              aria-label="Hue"
              aria-valuemin={0}
              aria-valuemax={360}
              aria-valuenow={Math.round(hsv.h)}
              tabIndex={0}
              onPointerDown={(event) => {
                draggingHueRef.current = true;
                event.currentTarget.setPointerCapture?.(event.pointerId);
                updateHue(event);
              }}
              onPointerMove={(event) => {
                if (draggingHueRef.current) updateHue(event);
              }}
              onPointerUp={(event) => {
                draggingHueRef.current = false;
                if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
                  event.currentTarget.releasePointerCapture(event.pointerId);
                }
              }}
            >
              <span
                className="ct-markup-hue-thumb"
                style={{ left: `${(hsv.h / 360) * 100}%`, background: hueColor }}
              />
            </div>
          </div>
        )}

        <div className="ct-markup-color-footer">
          <button
            type="button"
            className="ct-glass-btn"
            aria-label="Pick colour from picture"
            aria-pressed={eyedropperActive}
            title="Pick from picture (I)"
            onClick={() => {
              onToggleEyedropper();
              onClose();
            }}
          >
            <Pipette size={14} aria-hidden="true" />
            <span>Pick</span>
          </button>
          <button
            type="button"
            className="ct-markup-rainbow-btn"
            aria-label="Custom colour"
            aria-expanded={customOpen}
            title="Custom colour"
            onClick={() => setCustomOpen((prev) => !prev)}
          />
          <input
            type="text"
            className="ct-markup-hex-input"
            aria-label="Hex colour"
            value={hexDraft}
            maxLength={7}
            onChange={(event) => {
              const raw = event.target.value;
              setHexDraft(raw);
              const clean = normalizeHexColor(raw.startsWith("#") ? raw : `#${raw}`);
              if (clean) onSelectColor(clean, false);
            }}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.code === "Enter" || event.code === "Escape") {
                onClose();
              }
            }}
          />
        </div>
      </div>
    </AnchoredPopover>
  );
}
