// The export sanitizer masks every string it does not allowlist, including serde tags inside
// private subtrees (session_exchange/sanitize.rs). Import deserializes `snapshot` into
// SessionSnapshot with no export-side round trip, so a masked tag or enum there refuses the
// whole import. `plans` need no restore: export already round-trips them through Vec<Plan>.
const MASKED = /^x+$/;

// SourceRecord is `#[serde(tag = "kind")]` (codeterm-types agent/delivery.rs). The masked tag keeps
// its length, and each variant's fields must agree with the length.
const SOURCE_RECORDS = {
  5: {kind: 'jsonl', fields: record => Number.isInteger(record.record_start) && Number.isInteger(record.record_row)
    && !('thread_id' in record) && !('item_id' in record)},
  10: {kind: 'structured', fields: record => typeof record.thread_id === 'string' && typeof record.item_id === 'string'
    && !('record_start' in record) && !('record_row' in record)},
};

// Fields that are Rust `String`/`Option<String>` (or opaque serde_json::Value) in SessionSnapshot,
// so a same-length filler deserializes and validates. Paths drop array indices; `leaf` is any
// split-tree leaf. Anything masked elsewhere is a typed value the bench cannot reconstruct.
const TEXT_FIELDS = new Set([
  'workspaces.name', 'workspaces.cwd', 'workspaces.provisioned_cwd', 'workspaces.task_keys.prefix',
  'workspaces.tabs.title', 'workspaces.tabs.description', 'teams.name',
  'leaf.title', 'leaf.description', 'leaf.cwd', 'leaf.chatbackend_session_id',
  'leaf.close_restore.command', 'leaf.close_restore.utility_owner_tab_id', 'leaf.close_restore.paired_planner_tab_id',
  'leaf.close_restore.session_cwd', 'leaf.close_restore.record_id',
  'leaf.neighbor_authority.uid', 'leaf.neighbor_authority.friendship_id', 'leaf.neighbor_authority.root_tab_id',
  ...['lifecycle_operation_id', 'role_label', 'provisioned_cwd', 'boot_failure_reason',
    'context_epochs.provider', 'context_epochs.cwd', 'context_epochs.session_id',
    ...['id', 'tab_id', 'account_id', 'account_namespace', 'launch_profile', 'model', 'session_name',
      'start_digest', 'end_digest', 'source_identity'].map(field => `context_epochs.visit.${field}`),
    ...['start_after', 'end_at'].flatMap(record => ['incarnation', 'thread_id', 'item_id']
      .map(field => `context_epochs.visit.${record}.${field}`)),
    'prior_session_bindings.session_id', 'prior_session_bindings.resume_target_session_id', 'prior_session_bindings.nonce',
    'reasoning_effort.planned', 'reasoning_effort.requested', 'reasoning_effort.resolved',
    'turn_resume.session_id', 'turn_resume.start_epoch', 'turn_resume.prompt',
    ...['account_id', 'account_namespace', 'execution_mode', 'failed_provider', 'structured_runtime_mode',
      'context_skills', 'requested_model', 'model', 'requested_reasoning_effort', 'resolved_reasoning_effort',
      'args', 'agent_name', 'identity_instructions', 'selected_session_mode'].map(field => `restorable_launch.${field}`),
    'restorable_launch.exited_chat_binding.provider_id', 'restorable_launch.exited_chat_binding.nonce',
    'restorable_launch.exited_chat_binding.session_id',
    'restorable_launch.runtime_launch_options.provider_id', 'restorable_launch.runtime_launch_options.binding_nonce',
    'restorable_launch.runtime_launch_options.mode',
    'restorable_launch.runtime_prompt_source.regenerable', 'restorable_launch.runtime_prompt_source.preserved',
    'restorable_launch.session_store.provider', 'restorable_launch.session_store.profile',
    'restorable_launch.session_store.entries.variable', 'restorable_launch.session_store.entries.value',
    'restorable_launch.session_store.entries.resolved_path',
  ].map(field => `leaf.agent_identity.${field}`),
]);
const OPAQUE = ['agent_runtime_state', 'agent_runtime_config', 'agent_runtime_questions']
  .map(field => `leaf.agent_identity.${field}`);

function fieldPath(keys) {
  return keys.join('.').replace(/^workspaces\.tabs\.split_tree(\.children)*(\.|$)/, 'leaf$2');
}

function visitStrings(value, keys, visit) {
  if (typeof value === 'string') return visit(value, keys);
  if (Array.isArray(value)) return value.forEach(item => visitStrings(item, keys, visit));
  if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) visitStrings(item, [...keys, key], visit);
  }
}

function sourceRecords(document) {
  const records = [];
  (function collect(value, keys) {
    if (Array.isArray(value)) return value.forEach(item => collect(item, keys));
    if (!value || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      const path = fieldPath([...keys, key]);
      if (item && typeof item === 'object' && !Array.isArray(item)
        && (path === 'leaf.agent_identity.context_epochs.visit.start_after' || path === 'leaf.agent_identity.context_epochs.visit.end_at')) {
        records.push({path, record: item});
      } else {
        collect(item, [...keys, key]);
      }
    }
  })(document.snapshot, []);
  return records;
}

// Restores masked SourceRecord tags in place; returns how many it restored.
export function restoreMaskedSourceRecords(document) {
  let restored = 0;
  for (const {path, record} of sourceRecords(document)) {
    if (typeof record.kind !== 'string' || !MASKED.test(record.kind)) continue;
    const variant = SOURCE_RECORDS[record.kind.length];
    if (!variant?.fields(record)) {
      throw new Error(`${path}.kind: masked SourceRecord tag of ${record.kind.length} bytes matches no variant`);
    }
    record.kind = variant.kind;
    restored++;
  }
  return restored;
}

// Refuses a snapshot whose masked strings land in fields import cannot deserialize as text.
export function requireTextMasks(document) {
  for (const {path, record} of sourceRecords(document)) {
    if (!Object.values(SOURCE_RECORDS).some(variant => variant.kind === record.kind && variant.fields(record))) {
      throw new Error(`${path}.kind: SourceRecord tag ${JSON.stringify(record.kind)} is not a restorable variant`);
    }
  }
  visitStrings(document.snapshot, [], (value, keys) => {
    const path = fieldPath(keys.filter(key => !/^\d+$/.test(key)));
    if (!MASKED.test(value) || TEXT_FIELDS.has(path) || OPAQUE.some(root => path.startsWith(`${root}.`))) return;
    throw new Error(`snapshot ${path}: masked value lands in a non-text field`);
  });
}
