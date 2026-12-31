(() => {
  "use strict";
  const phases = new Set(["opening", "waiting-page", "page-ready", "streaming", "older-page", "quiet"]);
  const kinds = new Set(["user", "assistant", "thinking", "tool_call", "tool_result", "system", "custom", "status", "unknown"]);
  let active;
  const id = value => {
    if (typeof value !== "string" || !value.length || value.length > 1024) throw new Error("Expected a bounded row ID");
    return value;
  };
  const ids = values => {
    if (!Array.isArray(values) || values.length > 20000) throw new Error("Expected bounded ID array");
    return values.map(id);
  };
  const rows = values => {
    if (!Array.isArray(values) || values.length > 20000) throw new Error("Expected bounded host rows");
    return values.map(row => ({ id: id(row.id), kind: kinds.has(row.kind ?? row.type) ? row.kind ?? row.type : "unknown" }));
  };
  const same = (left, right) => left.length === right.length && left.every((value, index) => value === right[index]);
  const visible = element => element.getClientRects().length > 0
    && (typeof element.checkVisibility !== "function" || element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }));
  const fault = (run, rule, frame, detail) => {
    if (run.faults.length === 1000) { run.overflow = true; return; }
    run.faults.push({ rule, frame, ...detail });
  };
  function cleanup(run) {
    cancelAnimationFrame(run.raf);
    document.removeEventListener("visibilitychange", run.onVisibility);
    window.removeEventListener("pagehide", run.onPageHide);
  }
  function sample(run, timestamp) {
    if (run !== active || run.stopped) return;
    if (document.visibilityState !== "visible") run.hiddenFrames++;
    const roots = Array.from(document.querySelectorAll(run.selector)).filter(visible);
    if (roots.length > 1) { run.ambiguousRoot = true; return; }
    const root = roots[0];
    const box = root?.getBoundingClientRect();
    const mounted = root ? Array.from(root.querySelectorAll("[data-chat-window-row]")).filter(visible).map((element, index) => {
      const rect = element.getBoundingClientRect();
      const message = element.querySelector("[data-message-role]");
      const role = message?.getAttribute("data-message-role");
      return { id: id(element.getAttribute("data-chat-window-row")), kind: kinds.has(role) ? role : "unknown", index,
        inViewport: rect.bottom > box.top && rect.top < box.bottom && rect.right > box.left && rect.left < box.right };
    }) : [];
    if (run.frames.length === run.limit) { run.overflow = true; run.stopped = true; return; }
    const frame = { frame: run.frames.length, ms: timestamp - run.started, phase: run.phase, hostVersion: run.hosts.length - 1,
      rootPresent: Boolean(root), mounted, painted: mounted.filter(row => row.inViewport).map(row => ({ id: row.id, kind: row.kind })) };
    run.frames.push(frame);
    const seen = new Set();
    for (const row of mounted) {
      if (seen.has(row.id)) fault(run, 1, frame.frame, { id: row.id });
      seen.add(row.id);
      if (!run.hostIds.has(row.id) && !run.pending.has(row.id)) fault(run, 3, frame.frame, { id: row.id });
    }
    for (let first = 0; first < mounted.length; first++) for (let second = first + 1; second < mounted.length; second++) {
      const before = mounted[first].id, after = mounted[second].id;
      if (before === after) continue;
      if (run.order.get(after)?.has(before)) fault(run, 2, frame.frame, { before, after });
      let following = run.order.get(before);
      if (!following) { following = new Set(); run.order.set(before, following); }
      if (!following.has(after)) {
        if (++run.pairs > 1000000) { run.overflow = true; run.stopped = true; return; }
        following.add(after);
      }
    }
  }
  function tick(timestamp) {
    const run = active;
    if (!run || run.stopped) return;
    try { sample(run, timestamp); }
    catch { run.samplingError = true; run.stopped = true; }
    if (!run.stopped) run.raf = requestAnimationFrame(tick);
    else cleanup(run);
  }
  function host(input) {
    if (!active || active.stopped) throw new Error("Start a recording first");
    const sanitized = { rows: rows(input.rows), undelivered: ids(input.undelivered ?? []), loaded: ids(input.loadedIds) };
    if (new Set(sanitized.rows.map(row => row.id)).size !== sanitized.rows.length) throw new Error("Host oracle has duplicate IDs");
    const hostIds = new Set(sanitized.rows.map(row => row.id));
    if (sanitized.loaded.some(value => !hostIds.has(value))) throw new Error("Loaded range is outside host oracle");
    if (active.hosts.length === 256) throw new Error("Host version bound reached; stop this recording");
    active.hosts.push(sanitized);
    active.hostIds = hostIds;
    active.pending = new Set(sanitized.undelivered);
  }
  function start(input) {
    if (active && !active.stopped) throw new Error("Stop the current recording first");
    if (active) cleanup(active);
    if (typeof input.rootSelector !== "string" || !input.rootSelector.length) throw new Error("Provide a unique chat root selector");
    document.querySelectorAll(input.rootSelector);
    active = { selector: input.rootSelector, started: performance.now(), phase: "opening", frames: [], hosts: [],
      hostIds: new Set(), pending: new Set(), order: new Map(), faults: [], stopped: false, overflow: false,
      hiddenFrames: 0, interrupted: false, ambiguousRoot: false, samplingError: false, pairs: 0, limit: 18000, raf: 0 };
    const run = active;
    run.onVisibility = () => { if (document.visibilityState !== "visible") run.interrupted = true; };
    run.onPageHide = () => { run.interrupted = true; };
    document.addEventListener("visibilitychange", run.onVisibility);
    window.addEventListener("pagehide", run.onPageHide);
    try { host(input); sample(run, performance.now()); }
    catch (error) { run.stopped = true; cleanup(run); throw error; }
    if (run.stopped) cleanup(run);
    else run.raf = requestAnimationFrame(tick);
    return { recording: true };
  }
  function mark(phase) {
    if (!active || active.stopped || !phases.has(phase)) throw new Error("Expected an active recording and a closed phase enum");
    active.phase = phase;
  }
  function stop() {
    if (!active) throw new Error("No recording");
    active.stopped = true;
    cleanup(active);
    return result();
  }
  function result() {
    const run = active;
    if (!run) throw new Error("No recording");
    const last = run.frames[run.frames.length - 1];
    const oracle = run.hosts[last?.hostVersion ?? 0];
    const finalIds = last?.mounted.map(row => row.id) ?? [];
    const expected = [...oracle.loaded, ...oracle.undelivered.filter(value => !oracle.loaded.includes(value))];
    const observed = run.frames.some(frame => frame.rootPresent);
    const bounded = !run.overflow && !run.ambiguousRoot && !run.samplingError && !run.interrupted && run.hiddenFrames === 0;
    const previous = run.frames[run.frames.length - 2];
    const stable = Boolean(previous && previous.hostVersion === last.hostVersion
      && same(previous.mounted.map(row => `${row.kind}:${row.id}`), last.mounted.map(row => `${row.kind}:${row.id}`)));
    const complete = run.stopped && bounded && observed && run.phase === "quiet" && stable;
    const equality = same(finalIds, expected);
    const missing = expected.filter(value => !finalIds.includes(value));
    const extra = finalIds.filter(value => !expected.includes(value));
    const rule4 = !complete ? "UNPROVEN" : equality ? "PASS"
      : extra.length ? "FAIL" : "UNPROVEN";
    return { schema: "chat-painted-rows/1", observation: "requestAnimationFrame DOM samples, not compositor screenshots",
      stopped: run.stopped, coverage: { observed, bounded, stable, interrupted: run.interrupted, samplingError: run.samplingError, hiddenFrames: run.hiddenFrames, ambiguousRoot: run.ambiguousRoot,
        overflow: run.overflow, finalLoadedCoverage: equality, missingFinalIds: missing, extraFinalIds: extra },
      rules: { unique: run.faults.some(value => value.rule === 1) ? "FAIL" : complete ? "PASS" : "UNPROVEN",
        order: run.faults.some(value => value.rule === 2) ? "FAIL" : complete ? "PASS" : "UNPROVEN",
        hostOrUndelivered: run.faults.some(value => value.rule === 3) ? "FAIL" : complete ? "PASS" : "UNPROVEN",
        finalHostList: rule4 },
      faults: run.faults, hostVersions: run.hosts, frames: run.frames };
  }
  async function finish() {
    if (!active || active.stopped || active.phase !== "quiet") throw new Error("Mark quiet after the host operation completes");
    const run = active;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    if (active !== run) throw new Error("Recording changed during finish");
    try { sample(run, performance.now()); }
    catch { run.samplingError = true; }
    return stop();
  }
  window.__chatPaintProof = Object.freeze({ start, host, mark, finish, stop, result });
})();
