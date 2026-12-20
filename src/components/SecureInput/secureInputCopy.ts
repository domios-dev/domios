import type { SecureInputKind, SecureInputRequestView } from "./SecureInputRequestCard";

export interface SecureInputMeta {
  text: string;
  warn: boolean;
}

function kindTitle(kind: SecureInputKind): string {
  switch (kind) {
    case "code":
      return "Verification code";
    case "token":
      return "Access token";
    case "password":
      return "Password";
    case "key":
      return "API key";
  }
}

function kindPlaceholder(kind: SecureInputKind): string {
  switch (kind) {
    case "code":
      return "Enter the code";
    case "token":
      return "Paste the token";
    case "password":
      return "Enter the password";
    case "key":
      return "Paste the key";
  }
}

// Plugins declare any opaque value as "token" (a phone number too), so their slot's own wording names it.
function pluginSlotLabel(request: SecureInputRequestView): string | null {
  if (request.consumer.type !== "plugin_input" || request.kind !== "token") return null;
  return request.pluginInput?.reason.trim() || "Enter the requested value";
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
      text = warn ? `Replaces ${consumer.name} in Secrets` : `Saved to Secrets as ${consumer.name}`;
      break;
    case "provider_key":
      text = `For ${consumer.provider_id}`;
      break;
    case "provider_login":
      text = consumer.provider_id ? `${consumer.provider_id} sign-in` : "Provider sign-in";
      break;
    case "plugin_input": {
      const vault = savedVaultName(request);
      text = `For ${pluginName(request)}`;
      if (request.pluginInput?.mode === "one_shot") text += " · not saved";
      else if (vault) text += ` · saved to Secrets as ${vault}`;
      break;
    }
  }
  if (request.isRemote) text += ` · on ${request.targetMachineName}`;
  return { text, warn };
}

export function secureInputAssurance(
  request: SecureInputRequestView,
  allowAgentAccess?: boolean,
): string {
  if (request.consumer.type === "vault_slot" && request.defaultAgentAccess && !request.allowAgentAccessToggle) {
    return "Saved directly to Secrets. Agents on this computer can use it.";
  }
  if (request.consumer.type === "vault_slot" && request.allowAgentAccessToggle) {
    const where = request.isRemote ? request.targetMachineName : "this computer";
    return allowAgentAccess !== false
      ? `Saved directly to Secrets without going through chat. Agents on ${where} can use it.`
      : "Saved directly to Secrets. Protected — agents cannot use it.";
  }
  const plugin = pluginName(request);
  if (!plugin) return "The agent never sees it.";
  const where = request.isRemote ? `${plugin} on ${request.targetMachineName}` : plugin;
  return `The agent never sees it. Goes straight to ${where}.`;
}

export function secureInputActionLabel(request: SecureInputRequestView): "Save" | "Send" {
  return secureInputSaves(request) ? "Save" : "Send";
}

export function secureInputProgressLabel(request: SecureInputRequestView): string {
  if (request.consumer.type === "vault_slot") {
    return "Saving… This can take up to 15 seconds.";
  }
  return secureInputSaves(request) ? "Saving…" : "Sending…";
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
    const where = request.isRemote ? request.targetMachineName : "this computer";
    const dest = request.vaultDestination?.trim();
    const inDest = dest ? ` in ${dest}` : "";
    if (request.agentUsable === true) {
      return `Saved as ${name}${inDest}. Agents on ${where} can use it.`;
    }
    if (request.agentUsable === false) {
      const note = request.reasonDetail?.trim();
      return note
        ? `Saved as ${name}${inDest}. Protected — agents cannot use it. ${note}`
        : `Saved as ${name}${inDest}. Protected — agents cannot use it.`;
    }
    return `Saved to Secrets as ${name}${inDest}.`;
  }
  if (secureInputSaves(request)) {
    const vault = savedVaultName(request);
    return vault ? `Saved to Secrets as ${vault}.` : "Saved to Secrets.";
  }
  return `Sent to ${sendTarget(request)}.`;
}

export function secureInputRefusedLabel(request: SecureInputRequestView): string {
  if (request.refusalCode === "owner_refused") return "You refused this request.";
  if (request.refusalCode === "requester_cancelled") return "The agent cancelled this request.";
  const outcome = secureInputSaves(request) ? "Not saved." : "Not sent.";
  const reason = request.reasonDetail?.trim() || "No reason was given";
  return `${outcome} ${/[.!?…]$/.test(reason) ? reason : `${reason}.`}`;
}

export const SECURE_INPUT_EXPIRED = "This request expired. The agent can ask again.";
export const SECURE_INPUT_UNCERTAIN =
  "Not sure it arrived. Ask the agent for a new request; don't resend.";
