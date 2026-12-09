// Folds `tab-chat-msg-<tab>` payloads into the rows a client holds. A live row arrives in
// full once, then as `appends` extending `content` or `toolResult` at `base_len` UTF-16
// units, so one event's rows can miss text split across events. Keep one fold per tab.

const FIELDS = { content: "content", tool_result: "toolResult" };

export function createChatFold() {
  const rows = new Map();
  return {
    /** Folds one event payload and returns the complete rows it touched. */
    ingest(data) {
      const touched = new Map();
      for (const row of Array.isArray(data?.messages) ? data.messages : []) {
        if (row?.id == null) continue;
        const copy = { ...row };
        rows.set(row.id, copy);
        touched.set(row.id, copy);
      }
      for (const append of Array.isArray(data?.appends) ? data.appends : []) {
        const row = rows.get(append?.id);
        const field = FIELDS[append?.field];
        const current = String(row?.[field] ?? "");
        if (!row || !field || current.length < append.base_len) continue;
        row[field] = current.slice(0, append.base_len) + String(append.append ?? "");
        touched.set(row.id, row);
      }
      return [...touched.values()];
    },
  };
}
