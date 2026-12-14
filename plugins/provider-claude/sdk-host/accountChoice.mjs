import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyAccountProbe } from "./environment.mjs";

const API_KEY_ENV = "ANTHROPIC_API_KEY";
const STORED_KEY_TAIL = 20;

function envValue(env, name) {
  for (const [key, value] of Object.entries(env || {})) {
    if (key.toUpperCase() === name && typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

/**
 * Claude Code asks once, in a terminal, whether an API key from the environment may be used and keeps
 * the answer by key tail. The SDK never asks and always uses the key, so the answer is read here.
 */
export function readKeyAnswer({ env = {}, configDir = null, fsPort = fs } = {}) {
  const key = envValue(env, API_KEY_ENV);
  if (!key) return null;
  const home = configDir || envValue(env, process.platform === "win32" ? "USERPROFILE" : "HOME") || os.homedir();
  try {
    const answers = JSON.parse(fsPort.readFileSync(path.join(home, ".claude.json"), "utf8"))?.customApiKeyResponses;
    const tail = key.slice(-STORED_KEY_TAIL);
    if (Array.isArray(answers?.rejected) && answers.rejected.includes(tail)) return "rejected";
    if (Array.isArray(answers?.approved) && answers.approved.includes(tail)) return "approved";
  } catch {
    // No readable answer leaves the choice open.
  }
  return null;
}

/**
 * Follows the sign-in the installed CLI would use. Only a subscription next to an API key the person
 * never answered for stays open, because using that key would start costing money unasked.
 */
export async function resolveAccountChoice({ env, scope, fsPort, probe }) {
  const keyIsOpen = !scope.isolatedAccount && !scope.selectedBillingMethod && envValue(env, API_KEY_ENV) !== null;
  if (!keyIsOpen) return { info: await probe(false), useSubscription: false, choiceRequired: false };

  const answer = readKeyAnswer({ env, configDir: scope.configDir, fsPort });
  if (answer === "rejected") return { info: await probe(true), useSubscription: true, choiceRequired: false };

  const info = await probe(false);
  if (!info) return { info, useSubscription: false, choiceRequired: false };
  const source = String(info?.apiKeySource ?? "").trim().toUpperCase();
  const { billingMode, apiProvider } = classifyAccountProbe(info, true);
  const token = String(info?.tokenSource ?? "").trim().toUpperCase();
  const namedElsewhere = token === "ANTHROPIC_AUTH_TOKEN" || token === "APIKEYHELPER";
  const usesEnvironmentKey = billingMode !== "subscription" && !apiProvider && !namedElsewhere
    && ["", "UNKNOWN", API_KEY_ENV].includes(source);
  if (answer === "approved" || !usesEnvironmentKey) return { info, useSubscription: false, choiceRequired: false };

  const withoutKey = classifyAccountProbe(await probe(true), true);
  return {
    info,
    useSubscription: false,
    choiceRequired: withoutKey.cliStatus === "authenticated" && withoutKey.billingMode === "subscription",
  };
}
