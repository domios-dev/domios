#!/usr/bin/env bash
# Prove provider sessions and isolated markers survive a hard dev restart.
# Oracle: durable markers return to the same tabs without session cross-wiring.
set -u
set -o pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
source "$REPO_ROOT/evals/_lib/bench.sh"
bench_require python3 node curl
source "$REPO_ROOT/evals/_lib/lib.sh"

RM_ALLOW_DEFAULT_DEV="${RM_ALLOW_DEFAULT_DEV:-0}"
dev_assert_restart_target "$RM_ALLOW_DEFAULT_DEV" || exit 7
RM_INSTANCE="$EVAL_LIB_RESOLVED_INSTANCE"
RM_CDP_PORT="$(dev_cdp_port)" || exit 7
RM_PW_TARGET=named
if [ -z "$RM_INSTANCE" ]; then
  RM_PW_TARGET=dev
fi
export WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=$RM_CDP_PORT"
[ "${VITE_CODETERM_TEST:-}" = 1 ] && [ "${CODETERM_TEST_CLOCK:-}" = 1 ] || {
  echo "FAIL start DEV with VITE_CODETERM_TEST=1 CODETERM_TEST_CLOCK=1 before recording provenance" >&2
  exit 7
}

# Tunables (env-overridable so the matrix can be debugged one provider/tab at a
# time and capped in wall-time). Three tabs/provider proves same-provider
# multi-tab isolation while still keeping a full 4-provider run practical.
RM_PROVIDERS="${RM_PROVIDERS:-claude codex opencode cursor}"
RM_PER_PROVIDER="${RM_PER_PROVIDER:-3}"
RM_MATERIALIZE_TIMEOUT="${RM_MATERIALIZE_TIMEOUT:-60}"

RUN_ID="$(python3 - <<'PY'
import uuid
print(uuid.uuid4().hex[:10])
PY
)"
WORKSPACE_NAME="RESTORE-MATRIX-$RUN_ID"
if is_windows; then
  WORKSPACE_CWD="C:/temp/$WORKSPACE_NAME"
else
  WORKSPACE_CWD="/tmp/$WORKSPACE_NAME"
fi
RUN_DIR="$EVAL_LIB_OUT_BASE/restore-matrix-$RUN_ID"
MANIFEST="$RUN_DIR/manifest.json"
SLOTS_TSV="$RUN_DIR/slots.tsv"
SLOTS_DIR="$RUN_DIR/slots"
SUCCESS=0
WORKSPACE_ID=""
mkdir -p "$RUN_DIR" "$SLOTS_DIR" "$WORKSPACE_CWD"
: > "$SLOTS_TSV"

cleanup() {
  if [ "$SUCCESS" = "1" ] && [ -n "$WORKSPACE_ID" ]; then
    echo "== cleanup workspace $WORKSPACE_NAME"
    dc workspace close "$WORKSPACE_ID" > /dev/null 2>&1 || true
  else
    echo "== keeping workspace for forensics: $WORKSPACE_NAME id=${WORKSPACE_ID:-unknown} manifest=$MANIFEST"
  fi
}


write_manifest() {
  local phase="$1"
  PYTHONIOENCODING=utf-8 python3 - "$MANIFEST" "$phase" "$RUN_ID" "$WORKSPACE_NAME" "$WORKSPACE_ID" "$SLOTS_TSV" <<'PY'
import json, pathlib, sys
manifest, phase, run_id, ws_name, ws_id, tsv = sys.argv[1:7]
slots = []
for line in pathlib.Path(tsv).read_text(encoding='utf-8').splitlines():
    if not line.strip():
        continue
    parts = line.split('\t')
    while len(parts) < 10:
        parts.append('')
    provider, idx, model, tab_id, marker, sid_before, sid_after, skipped, reason, booted_model = parts[:10]
    slots.append({
        'provider': provider,
        'index': int(idx),
        'requested_model': model,
        'booted_model_evidence': booted_model or None,
        'tab_id': tab_id or None,
        'marker': marker,
        'sid_before': sid_before or None,
        'sid_after': sid_after or None,
        'skipped': skipped == '1',
        'skip_reason': reason or None,
    })
data = {
    'run_id': run_id,
    'phase': phase,
    'workspace': {'id': ws_id, 'name': ws_name},
    'slots': slots,
}
pathlib.Path(manifest).write_text(json.dumps(data, indent=2, sort_keys=True) + '\n', encoding='utf-8')
PY
}

replace_slot_field() {
  local provider="$1" idx="$2" field="$3" value="$4"
  PYTHONIOENCODING=utf-8 python3 - "$SLOTS_DIR/$provider-$idx.tsv" "$field" "$value" <<'PY'
import os, pathlib, sys
path, field, value = sys.argv[1:4]
fields = ['provider','idx','model','tab_id','marker','sid_before','sid_after','skipped','reason','booted_model']
col = fields.index(field)
path = pathlib.Path(path)
parts = path.read_text(encoding='utf-8').rstrip('\n').split('\t')
while len(parts) < len(fields):
    parts.append('')
parts[col] = value.replace('\t', ' ').replace('\n', ' ')
tmp = path.with_name(f"{path.name}.{os.getpid()}.tmp")
tmp.write_text('\t'.join(parts) + '\n', encoding='utf-8')
os.replace(tmp, path)
PY
}

append_slot() {
  local provider="$1" idx="$2" model="$3" marker="$4"
  printf '%s\t%s\t%s\t\t%s\t\t\t0\t\t\n' "$provider" "$idx" "$model" "$marker" > "$SLOTS_DIR/$provider-$idx.tsv"
}

merge_slots() {
  python3 - "$SLOTS_DIR" "$SLOTS_TSV" <<'PY'
import pathlib, sys
slots_dir, output = map(pathlib.Path, sys.argv[1:3])
rows = []
for path in slots_dir.glob("*.tsv"):
    parts = path.read_text(encoding="utf-8").rstrip("\n").split("\t")
    rows.append((parts[0], int(parts[1]), "\t".join(parts)))
rows.sort(key=lambda row: (row[0], row[1]))
output.write_text("\n".join(row[2] for row in rows) + ("\n" if rows else ""), encoding="utf-8")
PY
}

split_slots() {
  python3 - "$SLOTS_TSV" "$SLOTS_DIR" <<'PY'
import pathlib, sys
source, slots_dir = map(pathlib.Path, sys.argv[1:3])
for line in source.read_text(encoding="utf-8").splitlines():
    if not line.strip():
        continue
    parts = line.split("\t")
    (slots_dir / f"{parts[0]}-{parts[1]}.tsv").write_text(line + "\n", encoding="utf-8")
PY
}

json_field() {
  local expr="$1"
  python3 -c "import json,sys; raw=sys.stdin.read(); data=json.loads(raw) if raw.strip().startswith('{') else {}; print($expr or '')" 2>/dev/null
}

marker_in_text() {
  local marker="$1"
  PYTHONIOENCODING=utf-8 python3 - "$marker" <<'PY'
import re, sys
marker = sys.argv[1]
text = sys.stdin.read()
norm = re.sub(r"[^A-Za-z0-9]", "", text).lower()
needle = re.sub(r"[^A-Za-z0-9]", "", marker).lower()
sys.exit(0 if needle in norm else 1)
PY
}

marker_materialized_in_store() {
  local provider="$1" idx="$2"
  PYTHONIOENCODING=utf-8 python3 - "$SLOTS_DIR/$provider-$idx.tsv" "$provider" "$idx" "$WORKSPACE_NAME" "$WORKSPACE_CWD" <<'PY'
import json, os, pathlib, sqlite3, sys
slots_path, provider, idx, workspace_name = sys.argv[1:5]
workspace_cwd = sys.argv[5]
row = None
for line in pathlib.Path(slots_path).read_text(encoding="utf-8").splitlines():
    parts = line.split("\t")
    while len(parts) < 11:
        parts.append("")
    if parts[0] == provider and parts[1] == idx:
        row = parts
        break
if not row:
    sys.exit(1)
marker = row[5]
sid = row[6]
cwd = f"{workspace_cwd}/rm-{provider}-{idx}"
if not marker:
    sys.exit(1)
home = pathlib.Path.home()

def contains_marker(path: pathlib.Path) -> bool:
    try:
        return marker in path.read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return False

if provider == "claude":
    projects = home / ".claude" / "projects"
    if not projects.exists():
        sys.exit(1)
    candidates = []
    if sid:
        candidates.extend(projects.glob(f"*{workspace_name}*rm-claude-{idx}/{sid}.jsonl"))
    candidates.extend(projects.glob(f"*{workspace_name}*rm-claude-{idx}/*.jsonl"))
    for path in candidates:
        if contains_marker(path):
            print(str(path))
            sys.exit(0)
    sys.exit(1)

if provider == "codex":
    root_env = os.environ.get("CODETERM_CODEX_SESSIONS_ROOT")
    root = pathlib.Path(root_env) if root_env else home / ".codex" / "sessions"
    if not root.exists():
        sys.exit(1)
    for path in root.rglob("*.jsonl"):
        if contains_marker(path):
            text = path.read_text(encoding="utf-8", errors="ignore")
            cwd_fwd = cwd.replace("\\", "/")
            cwd_bwd = cwd.replace("/", "\\")
            if workspace_name in text or cwd_fwd in text or cwd_bwd in text:
                print(str(path))
                sys.exit(0)
    sys.exit(1)

if provider == "opencode":
    data_home = os.environ.get("XDG_DATA_HOME")
    base = pathlib.Path(data_home) if data_home else home / ".local" / "share"
    db = base / "opencode" / "opencode.db"
    if db.exists():
        try:
            conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
            needles = [marker]
            for table in ("part", "message", "session"):
                try:
                    rows = conn.execute(f"SELECT id, data FROM {table} WHERE data LIKE ?", (f"%{marker}%",)).fetchall()
                except sqlite3.Error:
                    continue
                if rows:
                    print(f"{db}:{table}:{rows[0][0]}")
                    sys.exit(0)
        except sqlite3.Error:
            pass
    storage = base / "opencode" / "storage"
    if storage.exists():
        for path in storage.rglob("*.json"):
            if contains_marker(path):
                print(str(path))
                sys.exit(0)
    sys.exit(1)

if provider == "cursor":
    import re
    def cursor_slug(value: str) -> str:
        return re.sub(r"[^a-zA-Z0-9]", "-", value.lstrip("/\\"))
    project_roots = []
    for candidate_cwd in (cwd, str(pathlib.Path(cwd).resolve())):
        project = home / ".cursor" / "projects" / cursor_slug(candidate_cwd)
        if project not in project_roots:
            project_roots.append(project)
    candidates = []
    trusted = []
    for project in project_roots:
        trust = project / ".workspace-trusted"
        if not trust.exists():
            continue
        trusted.append(trust)
        if sid:
            candidates.append(project / "agent-transcripts" / sid / f"{sid}.jsonl")
        transcript_root = project / "agent-transcripts"
        if transcript_root.exists():
            candidates.extend(transcript_root.glob("*/*.jsonl"))
    if not trusted:
        sys.exit(1)
    seen = set()
    for path in candidates:
        key = str(path)
        if key in seen:
            continue
        seen.add(key)
        if contains_marker(path):
            print(f"{path}; trust={trusted[0]}")
            sys.exit(0)
    sys.exit(1)

sys.exit(1)
PY
}

detect_booted_model_evidence() {
  local provider="$1" tab_id="$2"
  dc tab get-text --tab "$tab_id" 2>/dev/null | PYTHONIOENCODING=utf-8 python3 - "$provider" <<'PY'
import re, sys
provider = sys.argv[1]
text = sys.stdin.read().lower()
evidence = "unknown"
if provider == "opencode":
    if "big-pickle" in text or "opencode/big-pickle" in text:
        evidence = "opencode/big-pickle"
    elif "mimo" in text:
        evidence = "mimo"
elif provider == "codex":
    m = re.search(r"gpt[-_. ]?5(?:[-_. ]?4)?(?:[-_. ]?mini)?", text)
    if m:
        evidence = m.group(0)
elif provider == "claude":
    for name in ("haiku", "sonnet", "opus", "fable"):
        if name in text:
            evidence = name
            break
elif provider == "cursor":
    for name in ("composer", "claude", "gpt", "gemini", "grok", "kimi", "auto"):
        if name in text:
            evidence = name
            break
print(evidence)
PY
}

tab_json_by_id() {
  local tab_id="$1"
  dev_get /api/tabs | python3 - "$tab_id" <<'PY'
import json, sys
tab_id = sys.argv[1]
for tab in json.load(sys.stdin):
    if tab.get('id') == tab_id:
        print(json.dumps(tab))
        sys.exit(0)
sys.exit(1)
PY
}

refresh_slot_pre() {
  local provider="$1" idx="$2"
  local tab_id sid tab_json
  tab_id=$(awk -F '\t' -v p="$provider" -v i="$idx" '$1==p && $2==i {print $4}' "$SLOTS_TSV")
  [ -n "$tab_id" ] || return 1
  tab_json=$(tab_json_by_id "$tab_id" 2>/dev/null || true)
  sid=$(echo "$tab_json" | json_field "data.get('agent_session_id')")
  [ -n "$sid" ] && replace_slot_field "$provider" "$idx" sid_before "$sid"
  [ -n "$tab_json" ]
}

refresh_all_slots_pre() {
  dev_get /api/tabs > "$RUN_DIR/pre-tabs.json"
  PYTHONIOENCODING=utf-8 python3 - "$SLOTS_TSV" "$RUN_DIR/pre-tabs.json" <<'PY'
import json, pathlib, sys
slots_path, tabs_path = sys.argv[1:3]
rows = [line.split('\t') for line in pathlib.Path(slots_path).read_text(encoding='utf-8').splitlines() if line.strip()]
for r in rows:
    while len(r) < 10:
        r.append('')
tabs = {p.get('id'): p for p in json.load(open(tabs_path, encoding='utf-8'))}
for r in rows:
    tab = tabs.get(r[3])
    if not tab:
        continue
    if tab.get('agent_session_id'):
        r[5] = tab.get('agent_session_id') or ''
pathlib.Path(slots_path).write_text('\n'.join('\t'.join(r) for r in rows) + '\n', encoding='utf-8')
PY
  split_slots
  local line line_usv provider idx model tab_id marker sid_before sid_after skipped reason booted_model
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    line_usv=${line//$'\t'/$'\034'}
    IFS=$'\034' read -r provider idx model tab_id marker sid_before sid_after skipped reason booted_model <<< "$line_usv"
    if [ -n "${tab_id:-}" ]; then
      replace_slot_field "$provider" "$idx" booted_model "$(detect_booted_model_evidence "$provider" "$tab_id")"
    fi
  done < "$SLOTS_TSV"
  merge_slots
}

spawn_slot() {
  local provider="$1" idx="$2" model="$3" marker="$4"
  local title="rm-${provider}-${idx}"
  local cwd="$WORKSPACE_CWD/$title"
  mkdir -p "$cwd"
  local out tab_id sid
  out=$(dc agent spawn "$provider" --workspace "$WORKSPACE_ID" --cwd "$cwd" --title "$title" --model "$model" --json 2>&1)
  tab_id=$(echo "$out" | json_field "data.get('tab_id')")
  if [ -z "$tab_id" ]; then
    replace_slot_field "$provider" "$idx" skipped 1
    replace_slot_field "$provider" "$idx" reason "spawn failed: $out"
    echo "SKIP provider=$provider slot=$idx reason=spawn failed"
    return 1
  fi
  replace_slot_field "$provider" "$idx" tab_id "$tab_id"
  local tab_json
  tab_json=$(tab_json_by_id "$tab_id" 2>/dev/null || true)
  sid=$(echo "$tab_json" | json_field "data.get('agent_session_id')")
  [ -n "$sid" ] && replace_slot_field "$provider" "$idx" sid_before "$sid"
  replace_slot_field "$provider" "$idx" booted_model "$(detect_booted_model_evidence "$provider" "$tab_id")"
  echo "SPAWN provider=$provider slot=$idx tab=$tab_id sid=${sid:-none} marker=$marker"
  return 0
}

send_marker_and_wait() {
  local provider="$1" idx="$2" tab_id="$3" marker="$4"
  local prompt="Reply with exactly $marker and nothing else."
  local out evidence wait_result

  refresh_slot_pre "$provider" "$idx" || true
  wait_result=$(PYTHONIOENCODING=utf-8 dev_run python3 - "$tab_id" "$marker" "$prompt" "$RM_MATERIALIZE_TIMEOUT" "$REPO_ROOT/evals/_lib" 2>&1 <<'PY'
import json, os, queue, sys, threading, time, urllib.request, uuid

tab_id, marker, prompt, timeout_text, lib = sys.argv[1:]
sys.path.insert(0, lib)
from chat_fold import ChatFold
fold = ChatFold()
timeout = int(timeout_text)
deadline = time.monotonic() + timeout
headers = {"Authorization": f"Bearer {os.environ['CODETERM_API_TOKEN']}"}
events = queue.Queue()
failure = queue.Queue(maxsize=1)
ready = threading.Event()

def request(path, payload):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("provider-store deadline elapsed before request")
    body = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        f"http://127.0.0.1:{os.environ['CODETERM_API_PORT']}" + path,
        data=body,
        headers={**headers, "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=remaining) as response:
        return json.load(response)

def stream_events():
    req = urllib.request.Request(
        f"http://127.0.0.1:{os.environ['CODETERM_API_PORT']}/api/events/stream",
        headers={**headers, "Accept": "text/event-stream"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            ready.set()
            for raw in response:
                line = raw.decode("utf-8", errors="replace").strip()
                if line.startswith("data:"):
                    events.put(json.loads(line[5:].strip()))
    except Exception as error:
        if failure.empty():
            failure.put(error)
        ready.set()

threading.Thread(target=stream_events, daemon=True).start()
if not ready.wait(timeout=min(10, timeout)):
    raise SystemExit("event stream did not acknowledge subscription")
if not failure.empty():
    raise SystemExit(f"event stream failed: {failure.get()}")

subscription = f"restore-matrix-{uuid.uuid4().hex}"
request(f"/api/tabs/{tab_id}/chat-raw/start", {"subscriptionId": subscription})
request(f"/api/tabs/{tab_id}/send", {"text": prompt, "enter": True})

event_name = f"tab-chat-msg-{tab_id}"
while True:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise SystemExit("provider store emitted no marker event before deadline")
    try:
        event = events.get(timeout=remaining)
    except queue.Empty:
        raise SystemExit("provider store emitted no marker event before deadline")
    if event.get("event_type") == "overflow":
        raise SystemExit(f"event stream lost coverage: {event.get('data')}")
    if event.get("event_type") == event_name and marker in json.dumps(fold.ingest(event.get("data")), ensure_ascii=False):
        print("provider-store-event")
        raise SystemExit(0)
PY
) || wait_result="${wait_result:-provider store event wait failed}"

  if [ "$wait_result" = "provider-store-event" ]; then
    refresh_slot_pre "$provider" "$idx" || true
    evidence=$(marker_materialized_in_store "$provider" "$idx" 2>/dev/null || true)
    if [ -n "$evidence" ]; then
      echo "PASS pre-marker-store provider=$provider slot=$idx tab=$tab_id marker=$marker evidence=$evidence"
      return 0
    fi
    replace_slot_field "$provider" "$idx" skipped 1
    replace_slot_field "$provider" "$idx" reason "provider-store event lacked durable marker evidence"
    echo "SEND_SETUP_FAIL provider=$provider slot=$idx tab=$tab_id reason=provider-store event lacked durable marker evidence"
    return 1
  fi

  out=$(dc tab get-text --tab "$tab_id" 2>&1 || true)
  if printf '%s' "$out" | marker_in_text "$marker"; then
    echo "INFO pre-marker-terminal-visible provider=$provider slot=$idx tab=$tab_id marker=$marker without provider-store event"
  fi
  if echo "$out" | grep -Eiq 'rate-limit-options|session limit|usage limit|upgrade your plan|sign in|login|authenticate'; then
    replace_slot_field "$provider" "$idx" skipped 1
    replace_slot_field "$provider" "$idx" reason "auth/rate-limit screen before marker materialized"
    echo "SKIP provider=$provider slot=$idx tab=$tab_id reason=auth/rate-limit screen before marker materialized"
    return 1
  fi
  replace_slot_field "$provider" "$idx" skipped 1
  replace_slot_field "$provider" "$idx" reason "send/setup failure: $wait_result"
  echo "SEND_SETUP_FAIL provider=$provider slot=$idx tab=$tab_id reason=$wait_result"
  return 1
}

provider_model() {
  case "$1" in
    claude) echo haiku ;;
    codex) echo gpt-5.4-mini ;;
    cursor) echo auto ;;
    opencode)
      local providers_json
      providers_json="$(dev_get /api/agents/providers 2>/dev/null || true)"
      python3 -c '
import json, sys
try:
    providers = json.loads(sys.stdin.read() or "[]")
except Exception:
    providers = []
target = next((p for p in providers if p.get("id") == "opencode"), {})
ids = [m.get("id") for m in target.get("available_models", []) if m.get("id")]
default = target.get("default_model")
if "opencode/big-pickle" in ids:
    print("opencode/big-pickle")
elif default:
    print(default)
elif ids:
    print(ids[0])
else:
    print("opencode/big-pickle")
' <<< "$providers_json"
      ;;
    *) return 1 ;;
  esac
}

new_marker() {
  python3 - <<'PY'
import uuid
print("RESTORE-MARKER-" + str(uuid.uuid4()))
PY
}

prepare_slots() {
  local provider idx model marker
  for provider in $RM_PROVIDERS; do
    if ! model="$(provider_model "$provider")"; then
      model="unknown"
    fi
    for idx in $(seq 1 "$RM_PER_PROVIDER"); do
      marker="$(new_marker)"
      append_slot "$provider" "$idx" "$model" "$marker"
    done
  done
}

spawn_all_slots() {
  local pids=() line line_usv provider idx model marker _tab _sid_before _sid_after _skipped _reason _booted_model
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    line_usv=${line//$'\t'/$'\034'}
    IFS=$'\034' read -r provider idx model _tab marker _sid_before _sid_after _skipped _reason _booted_model <<< "$line_usv"
    (
      spawn_slot "$provider" "$idx" "$model" "$marker"
    ) &
    pids+=("$!")
  done < "$SLOTS_TSV"
  for pid in ${pids[@]+"${pids[@]}"}; do
    wait "$pid" || true
  done
  merge_slots
}

send_all_markers() {
  local pids=() line line_usv provider idx model tab_id marker sid_before sid_after skipped reason booted_model
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    line_usv=${line//$'\t'/$'\034'}
    IFS=$'\034' read -r provider idx model tab_id marker sid_before sid_after skipped reason booted_model <<< "$line_usv"
    if [ -n "${tab_id:-}" ] && [ "${skipped:-0}" != "1" ]; then
      (
        send_marker_and_wait "$provider" "$idx" "$tab_id" "$marker"
      ) &
      pids+=("$!")
    fi
  done < "$SLOTS_TSV"
  for pid in ${pids[@]+"${pids[@]}"}; do
    wait "$pid" || true
  done
  merge_slots
}

assert_post_chat_isolation() {
  PYTHONIOENCODING=utf-8 dev_run python3 - "$SLOTS_TSV" <<'PY'
import json, os, pathlib, re, sys, urllib.error, urllib.request
slots_path = pathlib.Path(sys.argv[1])
token = os.environ.get("CODETERM_API_TOKEN", "")
fields = ['provider','idx','model','tab_id','marker','sid_before','sid_after','skipped','reason','booted_model']
rows = []
for line in slots_path.read_text(encoding="utf-8").splitlines():
    if not line.strip():
        continue
    parts = line.split("\t")
    while len(parts) < len(fields):
        parts.append("")
    rows.append(dict(zip(fields, parts)))

active = [r for r in rows if r["skipped"] != "1"]
markers = [r["marker"] for r in active]

def clean(text):
    return re.sub(r"[^A-Za-z0-9]", "", text).lower()

def api_get(path):
    req = urllib.request.Request(
        f"http://127.0.0.1:{os.environ['CODETERM_API_PORT']}" + path,
        headers={"Authorization": "Bearer " + token},
    )
    with urllib.request.urlopen(req, timeout=30) as response:
        return json.loads(response.read().decode("utf-8"))

for row in active:
    tab_id = row["tab_id"]
    marker = row["marker"]
    if not tab_id:
        raise SystemExit(f"FAIL chat provider={row['provider']} slot={row['idx']}: missing tab_id")
    try:
        payload = api_get(f"/api/tabs/{tab_id}/chat")
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8", errors="replace")
        raise SystemExit(f"FAIL chat provider={row['provider']} slot={row['idx']} tab={tab_id}: HTTP {exc.code}: {body[:300]}")
    text = json.dumps(payload.get("messages", []), ensure_ascii=False)
    norm = clean(text)
    own = clean(marker)
    if own not in norm:
        raise SystemExit(f"FAIL chat provider={row['provider']} slot={row['idx']} tab={tab_id}: marker missing from /chat marker={marker}")
    for other in markers:
        if other == marker:
            continue
        if clean(other) in norm:
            raise SystemExit(f"FAIL chat provider={row['provider']} slot={row['idx']} tab={tab_id}: /chat contains other marker {other}")
    print(f"PASS chat provider={row['provider']} slot={row['idx']} tab={tab_id} marker={marker}")
PY
}

refresh_post_sids_and_assert_api() {
  local tabs_json="$RUN_DIR/post-tabs.json"
  dev_get /api/tabs > "$tabs_json"
  PYTHONIOENCODING=utf-8 python3 - "$SLOTS_TSV" "$tabs_json" <<'PY'
import pathlib, sys, json
slots_path, tabs_path = sys.argv[1:3]
rows = [line.split('\t') for line in pathlib.Path(slots_path).read_text(encoding='utf-8').splitlines() if line.strip()]
tabs = {p.get('id'): p for p in json.load(open(tabs_path, encoding='utf-8'))}
pre_sid_owner = {r[5]: r[3] for r in rows if r[5] and r[7] != '1'}
post_sid_owner = {}
def assertable(r):
    marker, skipped, reason = r[4], r[7], r[8]
    if skipped != '1':
        return True
    # A created tab with a sent marker remains an oracle target after a timeout.
    # A provider-level skip must not hide a fresh or cross-wired restore.
    return bool(r[3]) and marker.startswith('RESTORE-MARKER-') and not marker.startswith('RESTORE-MARKER-skipped-') and reason == 'marker did not appear before timeout'

for r in rows:
    while len(r) < 10:
        r.append('')
    provider, idx, model, tab_id, marker, sid_before, sid_after, skipped, reason, booted_model = r
    if not tab_id:
        continue
    tab = tabs.get(tab_id)
    if not tab:
        if assertable(r):
            raise SystemExit(f"FAIL provider={provider} slot={idx} tab={tab_id}: tab missing after restart")
        continue
    sid_after = tab.get('agent_session_id') or ''
    r[6] = sid_after
    if not assertable(r):
        print(f"SKIP api provider={provider} slot={idx} tab={tab_id} reason={reason or 'provider skipped'} sid_before={sid_before or 'none'} sid_after={sid_after or 'none'}")
        continue
    if tab.get('agent_type') != provider:
        raise SystemExit(f"FAIL provider={provider} slot={idx} tab={tab_id}: provider changed to {tab.get('agent_type')!r}")
    if sid_before and sid_after and sid_after != sid_before:
        raise SystemExit(f"FAIL provider={provider} slot={idx} tab={tab_id}: sid drift {sid_before} -> {sid_after}")
    if sid_before and not sid_after:
        raise SystemExit(f"FAIL provider={provider} slot={idx} tab={tab_id}: sid missing after restart; before={sid_before}")
    if not sid_before and not sid_after:
        print(f"SKIP sid-check provider={provider} slot={idx} tab={tab_id} reason=unsupported-or-not-detected")
    if sid_after:
        other = pre_sid_owner.get(sid_after)
        if other and other != tab_id:
            raise SystemExit(f"FAIL provider={provider} slot={idx} tab={tab_id}: holds another tab sid {sid_after} owner={other}")
        if sid_after in post_sid_owner and post_sid_owner[sid_after] != tab_id:
            raise SystemExit(f"FAIL provider={provider} slot={idx} tab={tab_id}: duplicate post sid {sid_after} also={post_sid_owner[sid_after]}")
        post_sid_owner[sid_after] = tab_id
    print(f"PASS api provider={provider} slot={idx} tab={tab_id} sid_before={sid_before or 'none'} sid_after={sid_after or 'none'}")
pathlib.Path(slots_path).write_text('\n'.join('\t'.join(r) for r in rows) + '\n', encoding='utf-8')
PY
}

print_slot_table() {
  awk -F '\t' 'BEGIN {
      printf "provider\tslot\ttab\trequested_model\tbooted_model\tsid_before\tsid_after\tstatus\treason\tmarker\n"
    }
    {
      status=($8=="1" ? "SKIP" : "PASS");
      printf "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", $1,$2,($4?$4:"-"),$3,($10?$10:"unknown"),($6?$6:"none"),($7?$7:"none"),status,($9?$9:"-"),$5
    }' "$SLOTS_TSV"
}

echo "== restart validated dev baseline"
(
  cd "$REPO_ROOT" || exit 1
  dev_run env WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="$WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS" \
    VITE_CODETERM_TEST=1 CODETERM_TEST_CLOCK=1 bash build.sh dev-prebuilt --wait
) || exit 1

echo "== create matrix workspace $WORKSPACE_NAME"
WORKSPACE_ID=$(new_workspace "$WORKSPACE_NAME" "$WORKSPACE_CWD")
[ -n "$WORKSPACE_ID" ] || { echo "FAIL could not create workspace"; exit 1; }

echo "== prepare slots providers=[$RM_PROVIDERS] per_provider=$RM_PER_PROVIDER"
prepare_slots
merge_slots

echo "== parallel spawn all slots"
spawn_all_slots

echo "== parallel marker sends and pre-kill materialization gates"
send_all_markers

echo "== refresh pre-restart tab/session/model evidence"
refresh_all_slots_pre || exit 1

active_count=$(awk -F '\t' '$8 != "1" {count++} END {print count+0}' "$SLOTS_TSV")
if [ "$active_count" -eq 0 ]; then
  write_manifest all-skipped
  echo "FAIL all providers skipped or failed pre-kill materialization; nothing restore-tested"
  print_slot_table
  exit 1
fi

write_manifest pre-restart

echo "== save session before hard restart"
save_response=$(dev_post /api/session/save) || { echo "FAIL session save request was not acknowledged"; exit 1; }
[ "$(printf '%s' "$save_response" | json_field "data.get('ok')")" = "True" ] || { echo "FAIL session save response did not acknowledge durability: $save_response"; exit 1; }

echo "== hard restart dev with Playwright/CDP env"
(
  cd "$REPO_ROOT" || exit 1
  dev_run env WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="$WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS" \
    VITE_CODETERM_TEST=1 CODETERM_TEST_CLOCK=1 bash build.sh dev-prebuilt --wait
) || exit 1

echo "== API post-restore assertions"
refresh_post_sids_and_assert_api || exit 1
bench_assertion
write_manifest post-api

echo "== post-restore /chat isolation assertions"
assert_post_chat_isolation || exit 1
bench_assertion

echo "== Playwright UI-visible marker oracle"
if ! (
  cd "$REPO_ROOT" || exit 1
  dev_run env PW_TARGET="$RM_PW_TARGET" RESTORE_MATRIX_MANIFEST="$MANIFEST" \
    pnpm exec playwright test -c tests/playwright --project=full tests/playwright/suites/10-restore/restore-matrix.spec.ts
); then
  echo "FAIL Playwright UI-visible marker oracle manifest=$MANIFEST"
  print_slot_table
  exit 1
fi

echo "== restore matrix PASS manifest=$MANIFEST"
print_slot_table
awk -F '\t' '$8 != "1" {printf "PASS provider=%s slot=%s tab=%s requested_model=%s booted_model=%s marker=%s sid_before=%s sid_after=%s\n", $1,$2,$4,$3,($10?$10:"unknown"),$5,($6?$6:"none"),($7?$7:"none")}' "$SLOTS_TSV"
awk -F '\t' '$8 == "1" {printf "SKIP provider=%s slot=%s requested_model=%s booted_model=%s reason=%s\n", $1,$2,$3,($10?$10:"unknown"),$9}' "$SLOTS_TSV"
SUCCESS=1
bench_complete
