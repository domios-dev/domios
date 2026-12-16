import { dcJson } from "../lib/env.mjs";
import { longHistoryPrompt, marker, resolveHistoryBudget } from "../lib/fixtures.mjs";
import { probeReply, stopLongTurn, waitReady } from "../lib/tabs.mjs";
import { JourneyFailure } from "../lib/wait.mjs";
import { launchFlags } from "../lib/profile-policy.mjs";

export async function spawnOne(ctx, provider, journey = "J1", title = `cj${provider.id}`) {
  const { workspace } = ctx.state;
  const spawned = await ctx.policy.launch(provider.id, `${journey}-spawn`, (model, profile) => (ctx.command ?? dcJson)(["agent", "spawn", provider.id, ...launchFlags(model, profile), "--workspace", workspace.id, "--cwd", workspace.cwd,
    "--title", title, "--non-user-facing", "--description", `core-journeys ${ctx.state.run}`]));
  const id = spawned?.tab_id;
  if (!id) throw new JourneyFailure(`spawn returned no tab id: ${JSON.stringify(spawned).slice(0, 300)}`);
  ctx.state.tabs.push({ id, provider: provider.id, runtime: provider.runtime, journey, reply: true });
  ctx.save();
  return id;
}

export async function singleAgent(ctx, provider) {
  const check = (name, body) => ctx.check("J1", name, provider.id, body);
  const id = await check("spawn_ready", async () => {
    const tab = await spawnOne(ctx, provider);
    const ready = await waitReady(ctx, tab, { allowFirstTurn: true });
    return { summary: `${tab} ${ready.boot_stage}`, evidence: { tab, boot_stage: ready.boot_stage, backing: ready.backing?.kind } };
  }).then((value) => value?.evidence?.tab);
  if (!id) return;
  const fixture = ctx.state.tabs.find((tab) => tab.id === id);
  const replied = await check("send_reply_own_session", async () => {
    const reply = await probeReply(ctx, id, marker(ctx.state.run, provider.id, "a"));
    fixture.session = reply.session;
    ctx.save();
    return { summary: `${reply.answer} on ${reply.session}`, evidence: { tab: id, ...reply } };
  });
  if (!replied) return;
  await check("stop_long_turn", async () => {
    const stopped = await stopLongTurn(ctx, id);
    if (fixture.session && stopped.session && stopped.session !== fixture.session) {
      throw new JourneyFailure(`session changed by stop: ${fixture.session} -> ${stopped.session}`);
    }
    return { summary: `idle on ${stopped.session}`, evidence: stopped };
  });
  if (!provider.runtime) return;
  await check("long_history_turn", async () => {
    const historyTab = await spawnOne(ctx, provider, "J1", `cj${provider.id}history`);
    const launchProfile = ctx.state.model_policy?.catalogues?.[provider.id]?.launch_profile ?? null;
    const budget = resolveHistoryBudget(ctx.options.historyBytes, launchProfile);
    const answer = marker(ctx.state.run, provider.id, "h");
    const prompt = longHistoryPrompt(answer, budget.bytes);
    const reply = await probeReply(ctx, historyTab, answer, prompt);
    if (reply.session === fixture.session) {
      throw new JourneyFailure(`history tab ${historyTab} reused stop tab ${id}'s session ${reply.session}`, reply);
    }
    const historyFixture = ctx.state.tabs.find((tab) => tab.id === historyTab);
    historyFixture.session = reply.session;
    historyFixture.long_history_bytes = budget.bytes;
    historyFixture.long_history_provider_limited = budget.provider_limited;
    if (budget.provider_limited) {
      historyFixture.long_history_limit_profile = budget.limit_profile;
      historyFixture.long_history_limit_reason = budget.limit_reason;
    }
    ctx.save();
    const sizeNote = budget.provider_limited
      ? `${budget.bytes} filler bytes (provider-limited for ${budget.limit_profile}; default ${budget.requested_bytes})`
      : `${budget.bytes} filler bytes`;
    return {
      summary: `${reply.answer} after ${sizeNote}`,
      evidence: {
        tab: historyTab,
        ...reply,
        history_bytes: budget.bytes,
        requested_history_bytes: budget.requested_bytes,
        provider_limited: budget.provider_limited,
        ...(budget.provider_limited ? {
          limit_profile: budget.limit_profile,
          limit_reason: budget.limit_reason,
        } : {}),
      },
    };
  });
}

// J4's own setup when J1 is not selected: one ready tab per roster provider with one exact reply on its own session.
export async function restoreFixtures(ctx, selected) {
  ctx.state.providers = selected;
  ctx.save();
  for (const missing of selected.missing) {
    await ctx.check("J4", "provider_installed", missing.id, async () => { throw new JourneyFailure(missing.reason); });
  }
  await Promise.all(selected.run.map(async (provider) => {
    const check = (name, body) => ctx.check("J4", name, provider.id, body);
    const id = await check("restore_fixture_ready", async () => {
      const tab = await spawnOne(ctx, provider, "J4");
      const ready = await waitReady(ctx, tab, { allowFirstTurn: true });
      return { summary: `${tab} ${ready.boot_stage}`, evidence: { tab, boot_stage: ready.boot_stage, backing: ready.backing?.kind } };
    }).then((value) => value?.evidence?.tab);
    if (!id) return;
    await check("restore_fixture_reply", async () => {
      const reply = await probeReply(ctx, id, marker(ctx.state.run, provider.id, "f"));
      ctx.state.tabs.find((tab) => tab.id === id).session = reply.session;
      ctx.save();
      return { summary: `${reply.answer} on ${reply.session}`, evidence: { tab: id, ...reply } };
    });
  }));
}

export async function journeyOne(ctx, selected) {
  ctx.state.providers = selected;
  ctx.save();
  for (const missing of selected.missing) {
    await ctx.check("J1", "provider_installed", missing.id, async () => { throw new JourneyFailure(missing.reason); });
  }
  await Promise.all(selected.run.map((provider) => singleAgent(ctx, provider)));
}
