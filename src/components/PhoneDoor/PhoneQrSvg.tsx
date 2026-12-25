import { useMemo } from "react";
import QRCode from "qrcode";
import { RotateCw } from "lucide-react";
import logoUrl from "../../assets/logo.png";
import { PHONE_DOOR_QR_SIZE } from "./phoneDoorModel";
import { t } from "../../i18n";

interface Props {
  value: string | null;
  dead?: boolean;
  actionLabel?: string;
  actionBusy?: boolean;
  onAction?: () => void;
}

interface QrMatrix {
  size: number;
  rects: Array<{ x: number; y: number }>;
}

function buildQrMatrix(value: string): QrMatrix | null {
  try {
    if (typeof QRCode?.create !== "function") return null;
    const qr = QRCode.create(value, { errorCorrectionLevel: "Q" });
    const size = qr.modules.size;
    const data = qr.modules.data;
    const cutoutWidth = Math.ceil(size * 0.23);
    const cutoutStart = Math.floor((size - cutoutWidth) / 2);
    const cutoutEnd = cutoutStart + cutoutWidth;
    const rects: Array<{ x: number; y: number }> = [];
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (x >= cutoutStart && x < cutoutEnd && y >= cutoutStart && y < cutoutEnd) continue;
        if (data[y * size + x]) {
          rects.push({ x, y });
        }
      }
    }
    return { size, rects };
  } catch {
    return null;
  }
}

export function PhoneQrSvg({ value, dead = false, actionLabel, actionBusy = false, onAction }: Props) {
  const matrix = useMemo(() => (value ? buildQrMatrix(value) : null), [value]);

  return (
    <div
      className={`ct-phone-door__tile${dead ? " ct-phone-door__tile--dead" : ""}`}
      data-testid="phone-door-qr-tile"
      data-qr-dead={dead ? "true" : "false"}
    >
      {matrix ? (
        <svg
          className="ct-phone-door__qr"
          role="img"
          aria-label={t("QR code to connect a phone")}
          viewBox={`0 0 ${matrix.size} ${matrix.size}`}
          width={PHONE_DOOR_QR_SIZE}
          height={PHONE_DOOR_QR_SIZE}
          shapeRendering="crispEdges"
        >
          <rect width={matrix.size} height={matrix.size} fill="#ffffff" />
          {matrix.rects.map((cell) => (
            <rect key={`${cell.x}-${cell.y}`} x={cell.x} y={cell.y} width={1} height={1} fill="#0d1117" />
          ))}
        </svg>
      ) : (
        <div
          className="ct-phone-door__qr"
          role="img"
          aria-label={t("QR code to connect a phone")}
          data-testid="phone-door-qr-fallback"
        />
      )}
      {!dead && value && <img className="ct-phone-door__logo" src={logoUrl} alt="" />}
      {dead && actionLabel && onAction && (
        <button
          type="button"
          className="ct-phone-door__renew"
          disabled={actionBusy}
          onClick={onAction}
        >
          <RotateCw size={14} aria-hidden="true" />
          <span>{actionLabel}</span>
        </button>
      )}
    </div>
  );
}
