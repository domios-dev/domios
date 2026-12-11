import {synthesizeMessage} from './model.mjs';

// One Claude Code JSONL record per captured row, chosen so the product's parser and host chat rows
// restore exactly that row kind. Host ids are `${uuid}-${block}` and `result-${tool_use_id}`.
export function claudeRecord(row, index, sessionId, cwd) {
  const message = synthesizeMessage(row, index);
  const uuid = message.id;
  const base = {uuid, sessionId, cwd, timestamp: new Date(index).toISOString()};
  const assistant = content => ({...base, type: 'assistant', message: {role: 'assistant', id: `msg-${uuid}`, content}});
  switch (row.kind) {
    case 'user': return {...base, type: 'user', message: {role: 'user', content: message.content}};
    case 'assistant': return assistant([{type: 'text', text: message.content}]);
    case 'thinking': return assistant([{type: 'thinking', thinking: message.content, signature: ''}]);
    // A Read call's summary is its file path verbatim; a generic tool name is cut at 120 characters.
    case 'tool_call': return assistant([{type: 'tool_use', id: `toolu-${uuid}`, name: 'Read', input: {file_path: message.content}}]);
    case 'tool_result': return {...base, type: 'user', message: {role: 'user',
      content: [{type: 'tool_result', tool_use_id: `toolu-${uuid}`, content: message.toolResult ?? ''}]}};
    case 'custom': return {...base, type: 'ai-title', aiTitle: `title-${index}`};
    case 'status': return {...base, type: 'user', message: {role: 'user',
      content: `<task-notification><status>${'x'.repeat(row.bytes - 5)}</status></task-notification>`}};
    case 'system': return {...base, type: 'system', content: message.content};
    default: throw new Error(`Claude history row ${index} kind ${row.kind} has no fake Claude backing`);
  }
}

// The chat rows the product restores from those records: same kind and byte length per captured row.
export function claudeExpectedHistory(shape) {
  return shape.map((row, index) => {
    const id = `message-${index}`;
    if (row.kind === 'tool_result') return {id: `result-toolu-${id}`, type: 'tool_result', content: ''};
    return {id: `${id}-0`, type: row.kind, content: row.kind === 'status' ? `Task ${'x'.repeat(row.bytes - 5)}` : 'x'.repeat(row.bytes)};
  });
}
