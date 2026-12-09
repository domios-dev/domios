"""Folds `tab-chat-msg-<tab>` payloads into the rows a client holds.

A live row arrives in full once, then as `appends` that extend `content` or `toolResult`
at `base_len` UTF-16 units, so one event's JSON can miss text split across events.
Keep one fold per tab.
"""

_FIELDS = {"content": "content", "tool_result": "toolResult"}


def _utf16_prefix(text, units):
    data = text.encode("utf-16-le", "surrogatepass")
    if len(data) < units * 2:
        return None
    return data[: units * 2].decode("utf-16-le", "surrogatepass")


class ChatFold:
    def __init__(self):
        self.rows = {}

    def ingest(self, data):
        """Folds one event payload and returns the complete rows it touched."""
        touched = {}
        for row in (data or {}).get("messages") or []:
            if isinstance(row, dict) and "id" in row:
                self.rows[row["id"]] = dict(row)
                touched[row["id"]] = self.rows[row["id"]]
        for append in (data or {}).get("appends") or []:
            row = self.rows.get(append.get("id"))
            field = _FIELDS.get(append.get("field"))
            if row is None or field is None:
                continue
            base = _utf16_prefix(str(row.get(field) or ""), int(append.get("base_len", 0)))
            if base is None:
                continue
            row[field] = base + str(append.get("append", ""))
            touched[row["id"]] = row
        return list(touched.values())
