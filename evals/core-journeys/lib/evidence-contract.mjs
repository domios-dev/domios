import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { restartObserved } from "../../restart-endurance/restart.mjs";
import { DEFAULT_HISTORY_BYTES, PROFILE_HISTORY_LIMITS } from "./fixtures.mjs";
import { JOURNEYS, renderMarkdown, verdict } from "./results.mjs";
import { modelEvidenceErrors } from "./model-evidence.mjs";
import { journeyIds, loadAreas, runs, selectionErrors } from "./selection.mjs";
import { ACCESS_LEVELS } from "../journeys/neighbors.mjs";

export const VERDICTS = ["pass", "fail", "skip"];
export const PHASES = ["setup", "verify", "cleanup"];
const FIXTURE_REPLIES = new Set(["J1/send_reply_own_session", "J1/long_history_turn", "J4/restore_fixture_reply"]);
const SHARED_PORTS = [7685, 7686];
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const isText = (value) => typeof value === "string" && value.trim() !== "";
const isCount = (value) => Number.isFinite(value) && value >= 0;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function readJson(dir, name, errors) {
  const path = join(dir, name);
  if (!existsSync(path)) { errors.push(`${name}: missing`); return null; }
  try { return JSON.parse(readFileSync(path, "utf8")); } catch (error) { errors.push(`${name}: not valid JSON (${error.message})`); return null; }
}

function checkPhases(results, expected, errors) {
  if (!Array.isArray(results.phases) || !results.phases.length) { errors.push("results.json: phases is empty"); return; }
  const names = results.phases.map((phase) => phase?.name);
  for (const name of expected) if (!names.includes(name)) errors.push(`results.json: phase ${name} never ran`);
  if (!expected.includes("verify") && names.includes("verify")) errors.push("results.json: phase verify ran although J4 is not selected");
  results.phases.forEach((phase, index) => {
    const at = `results.json: phases[${index}]`;
    if (!PHASES.includes(phase?.name)) errors.push(`${at}.name ${JSON.stringify(phase?.name)} is not one of ${PHASES.join("|")}`);
    if (!isText(phase?.instance)) errors.push(`${at}.instance missing: the run did not record a named instance`);
    if (!Number.isInteger(phase?.port)) errors.push(`${at}.port missing`);
    else if (SHARED_PORTS.includes(phase.port)) errors.push(`${at}.port ${phase.port} is a shared Domios port`);
    if (!isText(phase?.build_sha)) errors.push(`${at}.build_sha missing`);
    if (!isCount(phase?.wall_ms)) errors.push(`${at}.wall_ms missing`);
  });
  const targets = new Set(results.phases.map((phase) => `${phase?.instance}:${phase?.port}`));
  if (targets.size > 1) errors.push(`results.json: phases disagree on instance:port (${[...targets].join(", ")})`);
}

function checkChecks(results, journeys, skipped, errors) {
  if (!Array.isArray(results.checks) || !results.checks.length) { errors.push("results.json: checks is empty"); return; }
  results.checks.forEach((check, index) => {
    const at = `results.json: checks[${index}] ${check?.journey ?? "?"}/${check?.name ?? "?"}`;
    if (!Object.hasOwn(JOURNEYS, check?.journey)) errors.push(`${at}: unknown journey id`);
    if (!isText(check?.name)) errors.push(`${at}: name missing`);
    if (!VERDICTS.includes(check?.verdict)) errors.push(`${at}: verdict ${JSON.stringify(check?.verdict)} is not one of ${VERDICTS.join("|")}`);
    else if ((check.verdict === "fail") === (check.pass === true)) errors.push(`${at}: verdict ${check.verdict} contradicts pass=${check.pass}`);
    else if (check.verdict !== "pass" && !isText(check.reason)) errors.push(`${at}: ${check.verdict} without a reason`);
    if (!isCount(check?.ms)) errors.push(`${at}: duration ms missing`);
    if (!isText(check?.started_at)) errors.push(`${at}: started_at missing`);
  });
  for (const journey of journeys) {
    if (!results.checks.some((check) => check?.journey === journey)) errors.push(`results.json: no check recorded for ${journey}`);
  }
  for (const journey of skipped) {
    if (results.checks.some((check) => check?.journey === journey)) errors.push(`results.json: ${journey} is recorded as not run or waived but has checks`);
  }
}

function checkLongHistoryEvidence(results, check, tab, errors) {
  const first = results.checks.find(entry => entry?.journey === "J1" && entry.name === "send_reply_own_session"
    && entry.subject === check.subject && entry.verdict === "pass")?.evidence;
  if (!first?.session || first.session === tab?.session || first.tab === tab?.id) {
    errors.push(`results.json: ${check.subject} history reply lacks a session distinct from the stop fixture`);
  }
  const ev = check.evidence;
  const at = `results.json: J1 long_history_turn for ${check.subject}`;
  if (!Number.isSafeInteger(ev?.history_bytes) || ev.history_bytes <= 0 || tab?.long_history_bytes !== ev.history_bytes) {
    errors.push(`${at} lacks matching recorded history_bytes`);
    return;
  }
  if (typeof ev.provider_limited !== "boolean" || tab?.long_history_provider_limited !== ev.provider_limited) {
    errors.push(`${at} lacks matching provider_limited flag`);
    return;
  }
  const profile = results.state.model_policy?.catalogues?.[check.subject]?.launch_profile ?? null;
  const declared = typeof profile === "string" && Object.hasOwn(PROFILE_HISTORY_LIMITS, profile)
    ? PROFILE_HISTORY_LIMITS[profile]
    : null;
  if (!declared) {
    if (ev.provider_limited) errors.push(`${at} claimed provider_limited without a declared profile limit`);
    if (ev.history_bytes < DEFAULT_HISTORY_BYTES) {
      errors.push(`${at} used ${ev.history_bytes} bytes (< ${DEFAULT_HISTORY_BYTES}) without a declared profile limit`);
    }
    return;
  }
  if (ev.history_bytes < declared.bytes) {
    errors.push(`${at} used ${ev.history_bytes} bytes (< declared ${profile} limit ${declared.bytes})`);
    return;
  }
  if (ev.history_bytes < DEFAULT_HISTORY_BYTES) {
    if (!ev.provider_limited) {
      errors.push(`${at} used ${ev.history_bytes} bytes (< ${DEFAULT_HISTORY_BYTES}) without provider_limited=true`);
    }
    if (ev.limit_profile !== profile || tab?.long_history_limit_profile !== profile) {
      errors.push(`${at} lacks matching limit_profile ${profile}`);
    }
    if (!isText(ev.limit_reason) || !isText(tab?.long_history_limit_reason)) {
      errors.push(`${at} lacks recorded provider limit_reason`);
    }
    if (!isText(check.summary) || !check.summary.includes(String(ev.history_bytes)) || !check.summary.includes("provider-limited")) {
      errors.push(`${at} summary must state actual byte size ${ev.history_bytes} and provider-limited`);
    }
  } else if (ev.provider_limited) {
    errors.push(`${at} claimed provider_limited=true at full size ${ev.history_bytes}`);
  }
}

function checkIds(results, expected, errors) {
  const state = results.state;
  if (!isObject(state)) { errors.push("results.json: state missing"); return; }
  if (!isText(state.run)) errors.push("results.json: state.run (run id) missing");
  if (results.selection && !["J1", "J2", "J3", "J4"].some(id => runs(results.selection, id))) return;
  if (!isText(state.workspace?.id)) errors.push("results.json: state.workspace.id missing");
  const tabs = Array.isArray(state.tabs) ? state.tabs : [];
  if (!tabs.length) errors.push("results.json: state.tabs recorded no tab ids");
  tabs.forEach((tab, index) => { if (!isText(tab?.id)) errors.push(`results.json: state.tabs[${index}].id missing`); });
  for (const check of results.checks) {
    if (check?.verdict !== "pass" || !FIXTURE_REPLIES.has(`${check.journey}/${check.name}`)) continue;
    const tab = tabs.find(entry => entry && entry.id === check.evidence?.tab && entry.provider === check.subject && entry.journey === check.journey);
    if (!isText(tab?.session) || tab.session !== check.evidence?.session) {
      errors.push(`results.json: ${check.journey} ${check.name} for ${check.subject} lacks matching tab and session evidence`);
    }
    if (check.name === "long_history_turn") {
      checkLongHistoryEvidence(results, check, tab, errors);
    }
  }
  if (!expected.includes("verify")) return;
  const before = state.before_restart;
  if (!isObject(before)) { errors.push("results.json: state.before_restart missing"); return; }
  if (!Number.isInteger(before.listener?.pid) || !Number.isSafeInteger(before.listener?.started_us)) errors.push("results.json: state.before_restart.listener lacks pid/started_us");
  if (!isText(before.build_sha)) errors.push("results.json: state.before_restart.build_sha missing");
  if (!Array.isArray(before.tabs) || !before.tabs.length) errors.push("results.json: state.before_restart.tabs recorded no tab ids");
  else before.tabs.forEach((tab, index) => { if (!isText(tab?.id)) errors.push(`results.json: state.before_restart.tabs[${index}].id missing`); });
}

function checkNeighbors(results, errors) {
  if (!runs(results.selection, "J5")) return;
  const checks = results.checks.filter(check => check.journey === "J5");
  if (checks.some(check => !check.pass)) return;
  const state = results.state?.j5;
  if (!state || !Array.isArray(state.peers) || state.peers.length !== 2 || !state.peers.every(isObject)
    || !Array.isArray(state.rows) || state.restored !== true) {
    errors.push("J5: qualified peer pair or persisted permission restoration missing");
    return;
  }
  const [a, b] = state.peers;
  if (a.instance === b.instance || a.port === b.port || a.build_sha !== b.build_sha || !/^[a-f0-9]{40}$/.test(a.build_sha)) errors.push("J5: peer identities or candidate disagree");
  for (const peer of state.peers) {
    if (SHARED_PORTS.includes(peer.port) || !peer.signed_in || peer.backend?.project_id !== "domios-signin-qa" || peer.backend?.target !== "qa") errors.push("J5: peer is not an isolated signed-in QA target");
  }
  for (const access of ACCESS_LEVELS) {
    const row = state.rows?.find(row => row.access === access);
    const q = row?.question?.message_id;
    const answer = row?.recipient?.answers?.[0];
    if (!checks.some(check => check.name === "neighbors_roundtrip" && check.subject === access && check.pass)
      || !q || !answer?.message_id || answer.kind !== "answer" || answer.in_reply_to !== q
      || row.recipient.answers.length !== 1 || !row.recipient.answer_matches || !row.recipient.answer_by_concierge
      || !row.recipient.question_matches || row.recipient.question?.handling_state !== "answered"
      || row.recipient.session !== row.concierge?.session || !isText(row.concierge?.session)
      || !isText(state.expected_provider) || !isText(state.expected_model)
      || row.concierge.provider !== state.expected_provider || row.concierge.requested_model !== state.expected_model
      || row.recipient.actual_model !== state.expected_model
      || row.concierge.machine_access !== access || !isText(row.concierge.initial_context_digest)
      || row.friend?.answers?.length !== 1 || row.friend.answers[0].message_id !== answer.message_id
      || !row.friend.answer_matches || row.friend.question?.delivery_status !== "delivered"
      || row.idle?.answer?.message_id !== answer.message_id || row.idle.answer.delivery_status !== "delivered"
      || row.idle.status !== "idle" || row.idle.session !== row.concierge.session) errors.push(`J5 ${access}: exact linked concierge answer, far-end delivery or idle evidence missing`);
  }
}

function checkScreenshots(dir, results, expected, errors) {
  const shots = Array.isArray(results.state?.screenshots) ? results.state.screenshots : [];
  for (const phase of expected.filter((name) => name !== "cleanup")) {
    const shot = shots.find((entry) => entry?.phase === phase);
    if (!shot) { errors.push(`screenshots: none recorded for phase ${phase}`); continue; }
    const path = join(dir, String(shot.file ?? ""));
    if (!isText(shot.file) || !existsSync(path)) { errors.push(`screenshots: ${phase} file ${shot.file} is missing`); continue; }
    const bytes = readFileSync(path);
    if (bytes.length <= PNG_MAGIC.length || !bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) errors.push(`screenshots: ${shot.file} is not a PNG`);
  }
}

function checkMarkdown(dir, results, errors) {
  const path = join(dir, "results.md");
  if (!existsSync(path)) { errors.push("results.md: missing"); return; }
  const text = readFileSync(path, "utf8").replace(/\r\n/g, "\n");
  if (text !== renderMarkdown(results)) errors.push("results.md: does not match the rendering of results.json");
}

function checkRestart(dir, results, file, errors) {
  const restart = readJson(dir, file, errors);
  if (!restart) return;
  const at = `${file}`;
  if (restart.pass !== true) errors.push(`${at}: pass is ${JSON.stringify(restart.pass)}${restart.reason ? ` (${restart.reason})` : ""}`);
  if (restart.phase !== "verified") errors.push(`${at}: phase is ${JSON.stringify(restart.phase)}, expected verified`);
  if (!restartObserved(restart.before, restart.after)) errors.push(`${at}: before/after listener identities do not show a restart`);
  const phase = results?.phases?.[0];
  if (phase && (restart.instance !== phase.instance || restart.port !== phase.port)) {
    errors.push(`${at}: instance:port ${restart.instance}:${restart.port} differs from results.json ${phase.instance}:${phase.port}`);
  }
}

export function validateRun(dir, { restartFile = "restart.json", areas = loadAreas() } = {}) {
  const errors = [];
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return { pass: false, errors: [`${dir}: not a directory`], verdict: null };
  const results = readJson(dir, "results.json", errors);
  // An absent or invalid selection is held to the full suite's contract.
  const selectionInvalid = results ? selectionErrors(areas, results.selection) : [];
  const selection = results && !selectionInvalid.length ? results.selection : null;
  const restarts = !selection || runs(selection, "J4");
  if (results) {
    if (results.schema !== 1) errors.push(`results.json: schema ${JSON.stringify(results.schema)}, expected 1`);
    if (!isText(results.started_at)) errors.push("results.json: started_at missing");
    errors.push(...selectionInvalid);
    const phases = restarts ? PHASES : PHASES.filter((name) => name !== "verify");
    const ran = journeyIds(areas).filter((id) => !selection || runs(selection, id));
    checkPhases(results, phases, errors);
    checkChecks(results, ["SETUP", ...ran], journeyIds(areas).filter((id) => !ran.includes(id)), errors);
    checkIds(results, phases, errors);
    checkNeighbors(results, errors);
    errors.push(...modelEvidenceErrors(results.state, { verify: restarts, selection,
      builds: Object.fromEntries((Array.isArray(results.phases) ? results.phases : []).filter(Boolean).map(phase => [phase.name, phase.build_sha])) }));
    if (!selection || ["J1", "J2", "J3", "J4"].some(id => runs(selection, id))) checkScreenshots(dir, results, phases, errors);
    checkMarkdown(dir, results, errors);
  }
  if (restarts) checkRestart(dir, results, restartFile, errors);
  const outcome = results && Array.isArray(results.checks) ? verdict(results) : null;
  return { pass: errors.length === 0, errors, verdict: outcome };
}

export function validateTree(dir) {
  return [{ dir, ...validateRun(dir) }];
}

export function renderReport(reports) {
  const lines = [];
  for (const report of reports) {
    lines.push(`${report.pass ? "EVIDENCE OK" : "EVIDENCE INVALID"} ${report.dir}`);
    for (const error of report.errors) lines.push(`  - ${error}`);
    if (report.verdict) lines.push(`  run verdict: ${report.verdict.pass ? "PASS" : "FAIL"} (${report.verdict.reason})`);
  }
  return `${lines.join("\n")}\n`;
}

export function exitCode(reports) {
  if (reports.some((report) => !report.pass)) return 1;
  return reports.every((report) => report.verdict?.pass) ? 0 : 3;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("Usage: node evals/core-journeys/lib/evidence-contract.mjs <run-dir>\nExit 0: evidence complete and the run passed; 1: evidence missing or malformed; 3: evidence complete but the run failed.");
    process.exitCode = 2;
  } else {
    const reports = validateTree(resolve(dir));
    process.stdout.write(renderReport(reports));
    process.exitCode = exitCode(reports);
  }
}
