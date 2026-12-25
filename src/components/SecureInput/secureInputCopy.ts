import type { SecureInputKind, SecureInputRequestView } from "./SecureInputRequestCard";
import { msg, t } from "../../i18n";

export interface SecureInputMeta {
  text: string;
  warn: boolean;
}

function kindTitle(kind: SecureInputKind): string {
  switch (kind) {
    case "code":
      return t("Verification code");
    case "token":
      return t("Access token");
    case "password":
      return t("Password");
    case "key":
      return t("API key");
  }
}

function kindPlaceholder(kind: SecureInputKind): string {
  switch (kind) {
    case "code":
      return t("Enter the code");
    case "token":
      return t("Paste the token");
    case "password":
      return t("Enter the password");
    case "key":
      return t("Paste the key");
  }
}

// Plugins declare any opaque value as "token" (a phone number too), so their slot's own wording names it.
function pluginSlotLabel(request: SecureInputRequestView): string | null {
  if (request.consumer.type !== "plugin_input" || request.kind !== "token") return null;
  return request.pluginInput?.reason.trim() || t("Enter the requested value");
}

function pluginName(request: SecureInputRequestView): string | null {
  if (request.consumer.type !== "plugin_input") return null;
  return request.pluginInput?.displayName || request.consumer.plugin_id;
}

function savedVaultName(request: SecureInputRequestView): string | null {
  if (request.consumer.type === "vault_slot") return request.consumer.name;
  if (request.consumer.type === "plugin_input" && request.pluginInput?.mode === "persistent") {
    return request.pluginInput.vaultName || null;
  }
  return null;
}

export function secureInputSaves(request: SecureInputRequestView): boolean {
  return (
    request.consumer.type === "vault_slot" ||
    (request.consumer.type === "plugin_input" && request.pluginInput?.mode === "persistent")
  );
}

export function secureInputTitle(request: SecureInputRequestView): string {
  return pluginSlotLabel(request) ?? kindTitle(request.kind);
}

export function secureInputPlaceholder(request: SecureInputRequestView): string {
  const slot = pluginSlotLabel(request);
  return slot ? `${slot}…` : kindPlaceholder(request.kind);
}

export function secureInputMeta(request: SecureInputRequestView): SecureInputMeta {
  const consumer = request.consumer;
  let text: string;
  let warn = false;
  switch (consumer.type) {
    case "vault_slot":
      warn = consumer.overwrite === true;
      text = warn
        ? t("Replaces {name} in Secrets", { name: consumer.name })
        : t("Saved to Secrets as {name}", { name: consumer.name });
      break;
    case "provider_key":
      text = t("For {target}", { target: consumer.provider_id });
      break;
    case "provider_login":
      text = consumer.provider_id
        ? t("{provider} sign-in", { provider: consumer.provider_id })
        : t("Provider sign-in");
      break;
    case "plugin_input": {
      const vault = savedVaultName(request);
      text = t("For {target}", { target: pluginName(request) ?? "" });
      if (request.pluginInput?.mode === "one_shot") text += ` · ${t("not saved")}`;
      else if (vault) text += ` · ${t("saved to Secrets as {vault}", { vault })}`;
      break;
    }
  }
  if (request.isRemote) text += ` · ${t("on {machine}", { machine: request.targetMachineName })}`;
  return { text, warn };
}

export function secureInputAssurance(
  request: SecureInputRequestView,
  allowAgentAccess?: boolean,
): string {
  if (request.consumer.type === "vault_slot" && request.defaultAgentAccess && !request.allowAgentAccessToggle) {
    return t("Saved directly to Secrets. Agents on this computer can use it.");
  }
  if (request.consumer.type === "vault_slot" && request.allowAgentAccessToggle) {
    if (allowAgentAccess !== false) {
      return request.isRemote
        ? t("Saved directly to Secrets without going through chat. Agents on {machine} can use it.", {
            machine: request.targetMachineName,
          })
        : t("Saved directly to Secrets without going through chat. Agents on this computer can use it.");
    }
    return t("Saved directly to Secrets. Protected — agents cannot use it.");
  }
  const plugin = pluginName(request);
  if (!plugin) return t("The agent never sees it.");
  return request.isRemote
    ? t("The agent never sees it. Goes straight to {plugin} on {machine}.", {
        plugin,
        machine: request.targetMachineName,
      })
    : t("The agent never sees it. Goes straight to {plugin}.", { plugin });
}

export function secureInputActionLabel(request: SecureInputRequestView): string {
  return secureInputSaves(request) ? t("Save") : t("Send");
}

export function secureInputProgressLabel(request: SecureInputRequestView): string {
  if (request.consumer.type === "vault_slot") {
    return t("Saving… This can take up to 15 seconds.");
  }
  return secureInputSaves(request) ? t("Saving…") : t("Sending…");
}

function sendTarget(request: SecureInputRequestView): string {
  const consumer = request.consumer;
  switch (consumer.type) {
    case "provider_key":
      return consumer.provider_id;
    case "provider_login":
      return consumer.provider_id || request.targetLabel;
    case "plugin_input":
      return pluginName(request) ?? request.targetLabel;
    case "vault_slot":
      return consumer.name;
  }
}

export function secureInputDeliveredLabel(request: SecureInputRequestView): string {
  if (request.consumer.type === "vault_slot") {
    const name = request.consumer.name;
    const dest = request.vaultDestination?.trim();
    if (request.agentUsable === true) {
      if (dest) {
        return request.isRemote
          ? t("Saved as {name} in {destination}. Agents on {machine} can use it.", {
              name,
              destination: dest,
              machine: request.targetMachineName,
            })
          : t("Saved as {name} in {destination}. Agents on this computer can use it.", {
              name,
              destination: dest,
            });
      }
      return request.isRemote
        ? t("Saved as {name}. Agents on {machine} can use it.", { name, machine: request.targetMachineName })
        : t("Saved as {name}. Agents on this computer can use it.", { name });
    }
    if (request.agentUsable === false) {
      const note = request.reasonDetail?.trim();
      const base = dest
        ? t("Saved as {name} in {destination}. Protected — agents cannot use it.", { name, destination: dest })
        : t("Saved as {name}. Protected — agents cannot use it.", { name });
      return note ? `${base} ${note}` : base;
    }
    return dest
      ? t("Saved to Secrets as {name} in {destination}.", { name, destination: dest })
      : t("Saved to Secrets as {name}.", { name });
  }
  if (secureInputSaves(request)) {
    const vault = savedVaultName(request);
    return vault ? t("Saved to Secrets as {name}.", { name: vault }) : t("Saved to Secrets.");
  }
  return t("Sent to {target}.", { target: sendTarget(request) });
}

export function secureInputRefusedLabel(request: SecureInputRequestView): string {
  if (request.refusalCode === "owner_refused") return t("You refused this request.");
  if (request.refusalCode === "requester_cancelled") return t("The agent cancelled this request.");
  const outcome = secureInputSaves(request) ? t("Not saved.") : t("Not sent.");
  const reason = request.reasonDetail?.trim() || t("No reason was given");
  return `${outcome} ${/[.!?…]$/.test(reason) ? reason : `${reason}.`}`;
}

export const SECURE_INPUT_EXPIRED = msg("This request expired. The agent can ask again.");
export const SECURE_INPUT_UNCERTAIN =
  msg("Not sure it arrived. Ask the agent for a new request; don't resend.");
