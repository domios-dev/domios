import { t, msg } from "../i18n";
export const UPDATE_NOT_INSTALLED_TITLE = msg("The update did not install");

const HOLDER = /([^\\/:;,\r\n]+?) \(PID (\d+)\)/g;

/** The updater hands some failures over as a JSON document; its message is the sentence. */
function wireBody(raw: string): { kind?: unknown; message?: unknown } | null {
  try {
    return JSON.parse(raw) as { kind?: unknown; message?: unknown } | null;
  } catch {
    return null;
  }
}

function wireMessage(raw: string): string {
  const message = wireBody(raw)?.message;
  return typeof message === "string" ? message : raw;
}

export interface InstallNotice {
  title: string;
  reason: string;
  retry: boolean;
}

/** A reinstall of the running build is reported, not offered again. */
export function installNotice(raw: string): InstallNotice {
  const sameBuild = wireBody(raw)?.kind === "install_same_build";
  return {
    title: sameBuild ? t("Same build") : t(UPDATE_NOT_INSTALLED_TITLE),
    reason: installFailureReason(raw),
    retry: !sameBuild,
  };
}

/** One plain sentence for why an install left the old build running. */
export function installFailureReason(raw: string): string {
  const message = wireMessage(raw).split("\n[update-blocking-tabs]")[0]!.trim();
  if (/install-file holder/i.test(message)) {
    const holders = [...message.matchAll(HOLDER)].map(([, name, pid]) => `${name!.trim()} (PID ${pid})`);
    if (holders.length) {
      return holders.length === 1
        ? t("A program is still using Domios files: {holders}.", { holders: holders.join(", ") })
        : t("Programs are still using Domios files: {holders}.", { holders: holders.join(", ") });
    }
  }
  if (/Last installer stage:|No matching installer launch evidence/.test(message)) {
    const detail = /Last installer stage: [^.]+\.\s*(.*?)\s*Evidence:/s.exec(message)?.[1];
    return detail
      ? t("The installer stopped before Domios was replaced: {detail}", { detail })
      : t("The installer stopped before Domios was replaced.");
  }
  if (message.includes("native update owner stopped during")) return t("Domios closed before the update finished.");
  return message.replace(/^Domios installer preflight failed: /, "") || t("No reason was reported.");
}
