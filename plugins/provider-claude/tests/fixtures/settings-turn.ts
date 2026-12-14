import { DIRECT_LOCAL_OWNER_ORIGIN } from "../../sdk-host/environment.mjs";
import { liveTurn } from "./live-turn";

export const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A running turn whose Claude records every settings call; `answer` decides what each call returns. */
export async function settingsTurn({ background = false, freshMode }: { background?: boolean; freshMode?: string } = {}) {
  const t = await liveTurn({ freshMode });
  const calls: any[] = [];
  const answer: Record<string, (value: any) => any> = { setPermissionMode: (mode) => ({ mode }) };
  const listen = (handle: any) => {
    for (const name of ["setModel", "applyFlagSettings", "setPermissionMode"]) {
      handle.query[name] = async (value: any) => { calls.push([name, value]); return answer[name]?.(value); };
    }
  };
  listen(t.live);
  await t.acceptUser();
  if (background) {
    t.live.emit({ type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "toolu_1", task_type: "local_bash", description: "npm run dev" });
    t.live.emit({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1", task_type: "local_bash", description: "npm run dev", status: "running" }] });
  }
  let sent = 1;
  /** Starts the next turn and waits until Claude has its message; `end` finishes it. */
  const begin = async (params = {}) => {
    sent += 1;
    const received = t.nextUser();
    const turn = t.mgr.handle("turn/start", {
      prompt: "go on", turnId: `t${sent}`, sendId: `s${sent}`, hostTurnOrigin: DIRECT_LOCAL_OWNER_ORIGIN, ...params,
    });
    const user: any = await Promise.race([received, turn.then(() => null)]);
    const live = t.queries.at(-1);
    listen(live);
    live.emit({ type: "user", isReplay: true, uuid: user.uuid, parent_tool_use_id: null, message: user.message });
    const end = () => {
      live.emit({ type: "result", subtype: "success", is_error: false, user_message_uuid: user.uuid, user_message_uuids: [user.uuid] });
      return turn;
    };
    return { live, end };
  };
  return {
    ...t, calls, answer, begin,
    session: () => (t.mgr as any).session,
    set: (params: object) => t.mgr.handle("session/setSettings", params) as Promise<any>,
    shown: () => t.events.filter((e) => e.method === "session/updated").at(-1)?.params,
    notices: () => t.events.filter((e) => e.method === "session/notice").map((e) => e.params.message),
    endFirst: async () => { t.ownResult(); await t.turn; },
    /** Asks for a tool the way Claude does; true when the person is asked instead of it being allowed. */
    asks: async (live: any, agentID?: string) => {
      const before = t.events.filter((e) => e.method === "permission/request").length;
      void live.options.canUseTool("Bash", { command: "rm -rf build" }, { toolUseID: `u${before}`, signal: new AbortController().signal, ...(agentID ? { agentID } : {}) });
      await tick();
      return t.events.filter((e) => e.method === "permission/request").length === before + 1;
    },
  };
}
