import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { client, dcJson, target } from "./lib/env.mjs";
import { DEFAULT_HISTORY_BYTES, runId } from "./lib/fixtures.mjs";
import { chooseAgentAccess, completeFirstRun } from "./lib/setup.mjs";
import { planFromEnv, renderPlan } from "./lib/plan.mjs";
import { captureScreenshot } from "./lib/screenshots.mjs";
import { REQUIRED_PROVIDERS } from "./lib/oracle.mjs";
import { loadResults, recorder, saveResults, verdict } from "./lib/results.mjs";
import { modelSelections, preparePolicy } from "./lib/model-policy.mjs";
import { readTab } from "./lib/tabs.mjs";
import { recordChatActivationObservation } from "./lib/chat-activation-observation.mjs";
import { JourneyFailure } from "./lib/wait.mjs";
import { SelectionRefusal, emptyFlags, loadAreas, runs, selectionFromFlags, takeSelectionFlag } from "./lib/selection.mjs";
import { cleanup } from "./journeys/cleanup.mjs";
import { acceptReview, journeyThree, journeyThreeAfterRestart } from "./journeys/dispatch.mjs";
import { restartCheck, restoredSends, restoredTabsReady, snapshotBeforeRestart } from "./journeys/restore.mjs";
import { journeyOne, restoreFixtures } from "./journeys/spawn.mjs";
import { apiNoContext, uiContext } from "./journeys/team.mjs";
import { journeyFive } from "./journeys/neighbors.mjs";

export function parseArgs(argv) {
  const [mode, ...rest] = argv;
  if (!["setup", "verify", "cleanup"].includes(mode)) throw new Error(`unknown driver mode ${mode}`);
  const modelEntries = [];
  const options = { mode, out: null, providers: null, allTabs: false, historyBytes: DEFAULT_HISTORY_BYTES, deadlineSecs: 240, keep: false, plan: false, selection: emptyFlags() };
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index], value = rest[index + 1];
    if (takeSelectionFlag(options.selection, flag, value)) index += 1;
    else if (flag === "--out") { options.out = resolve(value); index += 1; }
    else if (flag === "--neighbors-config") { options.neighborsConfig = resolve(value); index += 1; }
    else if (flag === "--model") { modelEntries.push(value); index += 1; }
    else if (flag === "--providers") { options.providers = value.split(",").map((id) => id.trim()).filter(Boolean); index += 1; }
    else if (flag === "--history-kb") { options.historyBytes = Number(value) * 1024; index += 1; }
    else if (flag === "--deadline-secs") { options.deadlineSecs = Number(value); index += 1; }
    else if (flag === "--all-tabs") options.allTabs = true;
    else if (flag === "--keep") options.keep = true;
    else if (flag === "--plan") options.plan = true;
    else throw new Error(`unknown driver flag ${flag}`);
  }
  if (!options.out) throw new Error("--out DIR is required");
  if (!Number.isFinite(options.historyBytes) || options.historyBytes < 0) throw new Error("--history-kb must be a number");
  if (!(options.deadlineSecs > 0)) throw new Error("--deadline-secs must be positive");
  options.models = modelSelections(modelEntries);
  return options;
}

export function preferred(run, wantRuntime) {
  const pool = run.filter((provider) => provider.runtime === wantRuntime);
  return pool.sort((a, b) => rank(a.id) - rank(b.id))[0] ?? null;
}
const rank = (id) => (REQUIRED_PROVIDERS.includes(id) ? REQUIRED_PROVIDERS.indexOf(id) : REQUIRED_PROVIDERS.length);

function serial() {
  let tail = Promise.resolve();
  return (body) => {
    const next = tail.then(body, body);
    tail = next.catch(() => {});
    return next;
  };
}

async function provisionWorkspace(ctx) {
  return ctx.check("SETUP", "workspace_provisioned", ctx.state.run, async () => {
    const workspace = await dcJson(["workspace", "create", `CJ-${ctx.state.run}`, "--provision"]);
    if (!workspace?.id || !workspace?.cwd) throw new JourneyFailure(`workspace create returned ${JSON.stringify(workspace)}`);
    ctx.state.workspace = { id: workspace.id, cwd: workspace.cwd };
    ctx.save();
    const git = (...args) => execFileSync("git", ["-C", workspace.cwd, ...args], { stdio: "ignore", timeout: 30_000 });
    git("init", "-q");
    git("-c", "user.name=core-journeys", "-c", "user.email=core-journeys@localhost", "commit", "-q", "--allow-empty", "-m", "core-journeys fixture");
    return { summary: `${workspace.id} ${workspace.cwd}`, evidence: ctx.state.workspace };
  });
}

export async function setup(ctx) {
  ctx.state.run ??= runId();
  Object.assign(ctx.state, { tabs: ctx.state.tabs ?? [], teams: ctx.state.teams ?? [], plans: ctx.state.plans ?? [] });
  if (!["J1", "J2", "J3", "J4"].some(id => runs(ctx.selection, id))) {
    await journeyFive(ctx);
    return;
  }
  ctx.policy = await preparePolicy(ctx, { configure: true, readRecord: (id, signal) => readTab(ctx.api, id, signal) });
  const selected = ctx.policy.roster;
  const pty = preferred(selected.run, false), runtime = preferred(selected.run, true);
  const access = await ctx.check("SETUP", "agent_access_chosen", ctx.state.run, async () => {
    const evidence = await chooseAgentAccess(ctx.api);
    return { summary: `full_access=${evidence.full_access}`, evidence };
  });
  if (!access) return;
  if (!(await provisionWorkspace(ctx))) return;
  const firstRun = await ctx.check("SETUP", "general_first_run_completed", ctx.state.run, async () => {
    const evidence = await completeFirstRun(ctx.api, ctx.state.model_policy.general_provider, ctx.policy);
    return { summary: `General Agent ${evidence.provider} chosen`, evidence };
  });
  if (!firstRun) return;
  const ui = serial();
  const selectedJourney = (id) => runs(ctx.selection, id);
  await Promise.all([
    selectedJourney("J1") ? journeyOne(ctx, selected) : selectedJourney("J4") && restoreFixtures(ctx, selected),
    selectedJourney("J2") && (async () => {
      const provider = pty ?? runtime;
      if (!provider) return ctx.check("J2", "api_no_context", "none", async () => { throw new JourneyFailure("no installed provider for a Team pair"); });
      await apiNoContext(ctx, provider.id);
      const manager = ctx.state.teams.find((team) => team.leg === "api_no_context")?.orchestrator;
      await ui(() => uiContext(ctx, { leg: "ui_manager_context", contextTab: manager, provider: provider.id }));
    })(),
    selectedJourney("J3") && (async () => {
      const bounced = await journeyThree(ctx, runtime);
      const provider = runtime?.id ?? pty?.id ?? "none";
      if (selectedJourney("J2")) await ui(() => uiContext(ctx, { leg: "ui_worker_context", contextTab: ctx.state.j3?.worker, provider }));
      if (bounced && !selectedJourney("J4")) await acceptReview(ctx);
    })(),
  ]);
  if (selectedJourney("J5")) await journeyFive(ctx);
  if (selectedJourney("J4")) await ctx.check("J4", "pre_restart_snapshot", ctx.state.run, async () => {
    await snapshotBeforeRestart(ctx);
    return `${ctx.state.before_restart.tabs.length} agent tabs recorded`;
  });
  await captureScreenshot(ctx, "setup");
}

async function verify(ctx) {
  if (!ctx.state.run) throw new Error("verify needs the state written by setup in the same --out directory");
  ctx.policy = await preparePolicy(ctx, { readRecord: (id, signal) => readTab(ctx.api, id, signal) });
  await restartCheck(ctx);
  if (process.env.CORE_JOURNEY_OBSERVE_CHAT_ACTIVATION === "1") await recordChatActivationObservation(ctx);
  await restoredTabsReady(ctx);
  await Promise.all([restoredSends(ctx), journeyThreeAfterRestart(ctx)]);
  await captureScreenshot(ctx, "verify");
}

// Setup records the selection; verify must repeat the same flags, and only a J4 selection restarts.
export function persistedSelection(mode, results, selection) {
  if (mode === "cleanup") return;
  const same = results.selection && JSON.stringify(results.selection) === JSON.stringify(selection);
  if (mode === "setup") {
    if (results.selection && !same) throw new SelectionRefusal("this --out already records a different journey selection; use a new --out");
    results.selection = selection;
    return;
  }
  if (!results.selection) throw new SelectionRefusal("verify needs the selection recorded by setup in the same --out directory");
  if (!same) throw new SelectionRefusal("verify flags resolve to a different journey selection than setup recorded; repeat the setup selection flags");
  if (!runs(results.selection, "J4")) throw new SelectionRefusal("J4 is not selected for this run, so there is no restart to verify");
}

export async function main(argv) {
  const options = parseArgs(argv);
  const selection = selectionFromFlags(loadAreas(), options.selection);
  if (options.plan) {
    process.stdout.write(renderPlan(planFromEnv({
      mode: options.mode, out: options.out, instance: process.env.CORE_JOURNEY_INSTANCE ?? "",
      port: process.env.CORE_JOURNEY_API_PORT, selection,
    })));
    return 0;
  }
  const results = loadResults(options.out);
  persistedSelection(options.mode, results, selection);
  mkdirSync(options.out, { recursive: true });
  const dev = target();
  const { api } = client(dev);
  const health = await api("/api/health");
  const started = performance.now();
  const phase = { name: options.mode, instance: dev.instance, port: dev.port, build_sha: health.build_sha ?? health.build, started_at: new Date().toISOString() };
  results.phases.push(phase);
  const deadlineMs = options.deadlineSecs * 1000;
  const ctx = {
    dev, api, out: options.out, options, health, state: results.state, selection: results.selection,
    deadlines: { ready: deadlineMs, reply: deadlineMs, report: deadlineMs + 120_000, ui: 30_000 },
    save: () => saveResults(options.out, results),
  };
  ctx.check = recorder(options.out, results);
  try {
    if (options.mode === "setup") {
      await setup(ctx);
    }
    if (options.mode === "verify") await verify(ctx);
    if (options.mode === "cleanup" && !options.keep) await cleanup(ctx);
  } catch (error) {
    if (options.mode === "setup" && !ctx.policy && ["J1", "J2", "J3", "J4"].some(id => runs(selection, id))) ctx.state.model_policy_refusal = error.message;
    await ctx.check("HARNESS", options.mode, null, async () => { throw error; });
  } finally {
    phase.wall_ms = Math.round(performance.now() - started);
    saveResults(options.out, results);
  }
  const outcome = verdict(results);
  console.log(`${options.mode.toUpperCase()} ${outcome.pass ? "PASS" : "FAIL"}: ${outcome.reason}; phase wall ${(phase.wall_ms / 1000).toFixed(1)}s; results ${options.out}/results.md`);
  if (ctx.state.model_policy_refusal || ctx.state.model_policy?.refusal || results.checks.some((check) => check.reason?.includes("model policy refused"))) return 8;
  return outcome.pass ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (error) => {
    console.error(`HARNESS FAIL: ${error.stack ?? error.message}`);
    process.exitCode = 2;
  });
}
