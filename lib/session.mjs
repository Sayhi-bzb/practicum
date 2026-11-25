import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const digest = input => createHash('sha256').update(input).digest('hex');
export const encode = value => JSON.stringify(value, null, 2) + '\n';
export const readJson = async file => JSON.parse(await readFile(file, 'utf8'));

export function parseSession(text, { live = false } = {}) {
  const lines = text.trimEnd().split('\n');
  const items = [];
  for (const [index, line] of lines.entries()) {
    try {
      items.push(JSON.parse(line));
    } catch (error) {
      if (!live || index === 0 || index !== lines.length - 1 || text.endsWith('\n')) throw error;
    }
  }
  const [header, ...entries] = items;
  if (header?.type !== 'session' || header.version !== 3 || typeof header.id !== 'string') {
    throw new Error('Expected a Pi v3 session file.');
  }
  return { header, entries };
}

function indexEntries(entries) {
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  if (byId.size !== entries.length || entries.some(entry => typeof entry.id !== 'string')) {
    throw new Error('The session contains missing or duplicate entry IDs.');
  }
  return byId;
}

function lineage(byId, leaf) {
  const selected = [];
  const visited = new Set();
  let entry = leaf;
  while (entry) {
    if (visited.has(entry.id)) throw new Error('Cycle in session history.');
    selected.push(entry);
    visited.add(entry.id);
    if (entry.parentId === null) break;
    entry = byId.get(entry.parentId);
    if (!entry) throw new Error('Session history is missing a parent entry.');
  }
  return selected.reverse();
}

export function selectBranch({ header, entries }, at) {
  const byId = indexEntries(entries);
  const entry = byId.get(at);
  if (entry?.message?.role !== 'assistant' || entry.message.stopReason !== 'stop') {
    throw new Error('Select the entry ID of a completed assistant response.');
  }
  return [header, ...lineage(byId, entry)].map(entry => JSON.stringify(entry)).join('\n') + '\n';
}

function visibleContent(content) {
  if (typeof content === 'string') return (content ? [{ type: 'text', text: content }] : []);
  return (content ?? []).flatMap(block => {
    if (block.type === 'text') return [{ type: 'text', text: block.text }];
    if (block.type === 'toolCall') return [{ type: 'tool_call', id: block.id, name: block.name, arguments: block.arguments }];
    if (block.type === 'image') return [{ type: 'image', mime_type: block.mimeType }];
    return [];
  });
}

export function observeTurn({ header, entries }, at) {
  const byId = indexEntries(entries);
  let leaf = entries.at(-1);
  if (at !== undefined) {
    leaf = byId.get(at);
    if (!leaf) throw new Error('Entry not found in this session.');
    if (leaf.message?.role === 'user') {
      const inTurn = new Set([leaf.id]);
      for (const entry of entries) {
        if (entry.message?.role !== 'user' && inTurn.has(entry.parentId)) {
          inTurn.add(entry.id);
          leaf = entry;
        }
      }
    }
  }
  const branch = lineage(byId, leaf);
  const start = branch.findLastIndex(entry => entry.message?.role === 'user');
  const previous = start < 0 ? undefined : branch.slice(0, start).findLast(entry => entry.message?.role === 'user');
  const events = (start < 0 ? [] : branch.slice(start)).flatMap(entry => {
    if (entry.type !== 'message') return [];
    const message = entry.message;
    const role = message?.role;
    if (!['user', 'assistant', 'toolResult'].includes(role)) return [];
    const content = visibleContent(message?.content);
    if (role === 'user') return [{ entry: entry.id, role, content }];
    if (role === 'assistant') return [{
      entry: entry.id, role, content, model: message.model, provider: message.provider,
      stop_reason: message.stopReason, error: message.errorMessage,
    }];
    return [{
      entry: entry.id, role: 'tool_result', content, tool_call: message.toolCallId,
      tool: message.toolName, is_error: message.isError,
    }];
  });
  const final = events.at(-1);
  const candidate = final?.stop_reason === 'stop' ? final.entry : null;
  const status = candidate ? 'complete' : (['error', 'aborted', 'length'].includes(final?.stop_reason) ? final.stop_reason : 'pending');
  return { session: header.id, turn: branch[start]?.id ?? null, previous_turn: previous?.id ?? null,
    leaf: leaf?.id ?? null, status, candidate_entry: candidate, events };
}

export function measureSession({ header, entries }) {
  const requests = entries.flatMap(entry => {
    const message = entry.message;
    const usage = entry.type === 'usage' ? entry.usage : message?.role === 'assistant' ? message.usage : undefined;
    if (!usage) return [];
    return [{
      entry: entry.id, kind: entry.kind ?? 'response', model: message?.model ?? entry.model,
      input: usage.input ?? 0, output: usage.output ?? 0,
      cache_read: usage.cacheRead ?? 0, cache_write: usage.cacheWrite ?? 0,
      reported_cost: usage.cost?.total ?? null,
    }];
  });
  const tokens = Object.fromEntries(['input', 'output', 'cache_read', 'cache_write'].map(key =>
    [key, requests.reduce((total, row) => total + row[key], 0)]));
  const reportedCost = requests.length && requests.every(row => row.reported_cost !== null)
    ? requests.reduce((total, row) => total + row.reported_cost, 0)
    : null;
  return { session: header.id, requests, tokens, reported_cost: reportedCost };
}
