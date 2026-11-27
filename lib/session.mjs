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

async function openSessionTree({ header, entries }) {
  const preceding = new Set();
  for (const entry of entries) {
    if (typeof entry?.id !== 'string' || preceding.has(entry.id)) {
      throw new Error('The session contains missing or duplicate entry IDs.');
    }
    if (entry.parentId !== null && !preceding.has(entry.parentId)) {
      throw new Error('Session history is missing a parent entry or is out of append order.');
    }
    preceding.add(entry.id);
  }
  const { SessionManager } = await import('@earendil-works/pi-coding-agent');
  return SessionManager.inMemory(header.cwd, undefined, [header, ...entries]);
}

export async function selectBranch(source, at) {
  const manager = await openSessionTree(source);
  const entry = manager.getEntry(at);
  if (entry?.message?.role !== 'assistant' || entry.message.stopReason !== 'stop') {
    throw new Error('Select the entry ID of a completed assistant response.');
  }
  return encodeBranch(source.header, manager.getBranch(at));
}

function encodeBranch(header, entries) {
  return [header, ...entries].map(entry => JSON.stringify(entry)).join('\n') + '\n';
}

export async function retryBranch(source, turn, prompt) {
  const manager = await openSessionTree(source);
  const entry = manager.getEntry(turn);
  if (entry?.type !== 'message' || entry.message?.role !== 'user') {
    throw new Error('Select a user turn ID from observe.');
  }
  if (prompt === undefined) {
    const { content } = entry.message;
    if (typeof content === 'string') prompt = content;
    else if (content?.length === 1 && content[0].type === 'text') prompt = content[0].text;
    if (!prompt?.trim()) throw new Error('Pass --prompt to retry a turn without a single text instruction.');
  }
  const prefix = entry.parentId === null ? [] : manager.getBranch(entry.parentId);
  return { prompt, snapshot: prefix.length ? encodeBranch(source.header, prefix) : null, inheritedEntries: prefix.length };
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

export async function observeTurn(source, at) {
  const { header, entries } = source;
  const manager = await openSessionTree(source);
  let leaf = manager.getLeafEntry();
  if (at !== undefined) {
    leaf = manager.getEntry(at);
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
  const branch = leaf ? manager.getBranch(leaf.id) : [];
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

function eventText(event) {
  return event.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
}

function textPreview(text) {
  const trimmed = text.trim();
  const firstLine = trimmed.split(/\r?\n/, 1)[0];
  const preview = [...firstLine.slice(0, 320)].slice(0, 160).join('');
  return { preview, truncated: preview !== trimmed };
}

function turnCalls(events) {
  const calls = [];
  const pending = new Map();
  for (const event of events) {
    for (const [index, block] of event.content.entries()) {
      if (block.type !== 'tool_call') continue;
      const call = { entry: event.entry + ':' + (index + 1), tool: block.name,
        arguments: block.arguments, result_entry: null };
      calls.push(call);
      pending.set(block.id, call);
    }
    if (event.role !== 'tool_result') continue;
    const call = pending.get(event.tool_call);
    if (call) {
      call.result_entry = event.entry;
      call.is_error = event.is_error;
      pending.delete(event.tool_call);
    }
  }
  return calls;
}

function entryExcerpt(body, range) {
  const lines = body ? body.split(/\r?\n/) : [];
  const start = range?.start ?? 1;
  if (range && start > lines.length) throw new Error('The line range starts after the entry ends.');
  const end = Math.min(range?.end ?? 40, lines.length);
  return { text: lines.slice(start - 1, end).join('\n'), start_line: lines.length ? start : null,
    end_line: end || null, total_lines: lines.length, more: end < lines.length };
}

export function observeView({ events, ...turn }, { view, entry, lines } = {}) {
  if (!view && !entry) return { ...turn, events };
  const reply = events.find(event => event.entry === turn.candidate_entry);
  if (view === 'reply') {
    return { ...turn, reply: reply ? { entry: reply.entry, text: eventText(reply) } : null };
  }
  const calls = turnCalls(events);
  if (entry) {
    const event = events.find(item => item.entry === entry);
    if (event) return { ...turn, entry, role: event.role, ...entryExcerpt(eventText(event), lines) };
    const call = calls.find(item => item.entry === entry);
    if (!call) throw new Error('Entry not found in the selected turn. Use --turn with the leaf ID from its view.');
    return { ...turn, entry, tool: call.tool, ...entryExcerpt(JSON.stringify(call.arguments ?? {}, null, 2), lines) };
  }
  if (view === 'calls') {
    return { ...turn, calls: calls.map(({ arguments: args, ...call }) => ({
      ...call,
      command: typeof args?.command === 'string' ? textPreview(args.command) : undefined,
      path: typeof args?.path === 'string' ? textPreview(args.path) : undefined,
    })) };
  }
  const user = events.find(event => event.role === 'user');
  return { ...turn, instruction: user ? { entry: user.entry, ...textPreview(eventText(user)) } : null,
    reply: reply ? { entry: reply.entry, ...textPreview(eventText(reply)) } : null,
    call_count: calls.length, calls: calls.slice(0, 10).map(({ arguments: args, ...call }) => call) };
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
      reported_cost: usage.cost?.totalFromProvider === true ? (usage.cost.total ?? null) : null,
    }];
  });
  const tokens = Object.fromEntries(['input', 'output', 'cache_read', 'cache_write'].map(key =>
    [key, requests.reduce((total, row) => total + row[key], 0)]));
  const reportedCost = requests.length && requests.every(row => row.reported_cost !== null)
    ? requests.reduce((total, row) => total + row.reported_cost, 0)
    : null;
  return { session: header.id, requests, tokens, reported_cost: reportedCost };
}
