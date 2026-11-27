import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { digest, parseSession, retryBranch, selectBranch } from '../lib/session.mjs';

const exec = promisify(execFile);
const pi = process.env.PI_TEST_BIN;

test('native Pi resumes training and launches from the formally frozen candidate', { skip: !pi, timeout: 60000 }, async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-lab-pi-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'fixture.txt'), 'Visible article background');
  const requests = [];
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const packet = JSON.parse(Buffer.concat(chunks));
    requests.push(packet);
    const last = JSON.stringify(packet.messages.at(-1));
    const feedback = last.includes('Here is my feedback');
    const trial = last.includes('This is a held-out task.');
    const tool = feedback ? { name: 'read', arguments: '{"path":"fixture.txt"}' }
      : { name: 'write', arguments: '{"path":"trial-output.txt","content":"Held-out output"}' };
    const delta = feedback || trial ? { role: 'assistant', tool_calls: [{
      index: 0, id: 'call_' + tool.name, type: 'function', function: tool,
    }] } : { role: 'assistant', content: 'Fixture response' };
    response.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'close' });
    for (const [value, reason] of [[delta, null], [{}, feedback || trial ? 'tool_calls' : 'stop']]) {
      const event = {
        id: 'fixture', object: 'chat.completion.chunk', created: 1, model: 'fixture',
        choices: [{ index: 0, delta: value, finish_reason: reason }],
      };
      response.write('data: ' + JSON.stringify(event) + '\n\n');
    }
    response.end('data: [DONE]\n\n');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const agent = path.join(root, 'pi');
  await mkdir(agent);
  const provider = {
    baseUrl: 'http://127.0.0.1:' + server.address().port + '/v1',
    api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'fixture' }],
  };
  await writeFile(path.join(agent, 'models.json'), JSON.stringify({ providers: { 'local-fixture': provider } }));

  async function launch(name, prompt, fork, resume) {
    const sessionDir = path.join(root, name);
    const id = resume ?? randomUUID();
    const args = ['--no-extensions', '--no-skills', '--no-context-files', '--no-prompt-templates', '--no-themes',
      '--no-approve', '--tools', 'read,bash,edit,write', '--system-prompt', 'Fixture.', '--model', 'local-fixture/fixture',
      '--session-dir', sessionDir, '--session-id', id];
    if (fork) args.push('--fork', fork);
    const mode = fork ? ['--mode', 'json'] : ['--print'];
    const child = exec(pi, [...args, ...mode, '--', prompt], {
      cwd: root, timeout: 20000, env: { ...process.env, PI_OFFLINE: '1', PI_CODING_AGENT_DIR: agent },
    });
    child.child.stdin.end();
    const { stdout } = await child;
    if (fork) {
      const events = stdout.trim().split('\n').map(line => JSON.parse(line));
      const final = events.findLast(event => event.type === 'message_end' && event.message.role === 'assistant');
      assert.equal(final.message.stopReason, 'stop');
      assert.equal(final.message.provider, 'local-fixture');
      assert.notEqual(events.findLast(event => event.type === 'agent_settled').aborted, true);
    }
    const files = (await readdir(sessionDir)).filter(file => file.endsWith('.jsonl'));
    assert.equal(files.length, 1);
    const session = parseSession(await readFile(path.join(sessionDir, files[0]), 'utf8'));
    assert.equal(session.header.id, id);
    return { ...session, file: path.join(sessionDir, files[0]) };
  }

  const original = await launch('training', 'This is a training example.');
  const snapshot = await selectBranch(original, original.entries.at(-1).id);
  const checkpoint = path.join(root, 'checkpoint.jsonl');
  await writeFile(checkpoint, snapshot, { mode: 0o400 });
  const first = await launch('first', 'This is task one.', checkpoint);
  const second = await launch('second', 'This is task two.', checkpoint);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[1].messages.slice(0, -1), requests[2].messages.slice(0, -1));
  assert.deepEqual(requests[1].tools, requests[2].tools);
  assert.deepEqual(requests[1].messages.at(-1).content, [{ type: 'text', text: 'This is task one.' }]);
  assert.deepEqual(requests[2].messages.at(-1).content, [{ type: 'text', text: 'This is task two.' }]);
  assert.notEqual(first.header.id, second.header.id);
  const inherited = parseSession(snapshot).entries.map(entry => entry.id);
  for (const task of [first, second]) {
    assert.deepEqual(task.entries.slice(0, inherited.length).map(entry => entry.id), inherited);
  }
  assert.equal(await readFile(checkpoint, 'utf8'), snapshot);
  const resumed = await launch('training', 'Here is my feedback on your last answer.', undefined, original.header.id);
  assert.equal(resumed.file, original.file);
  assert.equal(requests.length, 5);
  assert.deepEqual(requests[3].messages.slice(0, -1), requests[1].messages.slice(0, -1));
  const cli = new URL('../bin/practicum.mjs', import.meta.url);
  const { stdout } = await exec(process.execPath, [cli.pathname, 'observe', '--session', resumed.file]);
  const observed = JSON.parse(stdout);
  assert.equal(observed.status, 'complete');
  assert.match(observed.events[0].content[0].text, /feedback/);
  assert.equal(observed.candidate_entry, resumed.entries.at(-1).id);
  assert.deepEqual(observed.events.map(event => event.role), ['user', 'assistant', 'tool_result', 'assistant']);
  assert.equal(observed.events[1].content[0].arguments.path, 'fixture.txt');
  assert.match(observed.events[2].content[0].text, /Visible article background/);

  const retry = await retryBranch(resumed, observed.turn, 'Start with a concrete database query.');
  assert.equal(retry.inheritedEntries, inherited.length);
  assert.equal(retry.snapshot, snapshot);
  const retrySeed = path.join(root, 'retry.jsonl');
  await writeFile(retrySeed, retry.snapshot);
  const retryRun = await launch('retry', retry.prompt, retrySeed);
  assert.notEqual(retryRun.header.id, resumed.header.id);
  assert.deepEqual(requests.at(-1).messages.slice(0, -1), requests[1].messages.slice(0, -1));
  assert.equal(requests.at(-1).messages.at(-1).content[0].text, retry.prompt);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /Here is my feedback|Visible article background/);

  await launch('training', 'Apply the same judgment to a second section.', undefined, original.header.id);
  assert.match(JSON.stringify(requests.at(-1).messages), /Here is my feedback/);
  assert.match(JSON.stringify(requests.at(-1).messages), /Visible article background/);

  const evaluated = await launch('evaluation', 'This is a held-out task.', checkpoint);
  const model = 'local-fixture/fixture', image = 'fixture-image', profile = 'fixture-profile';
  const candidate = { version: 1, entry: original.entries.at(-1).id,
    source_session: original.header.id, model, image, profile, sha256: digest(snapshot) };
  await writeFile(path.join(path.dirname(original.file), 'run.json'), JSON.stringify({
    session: original.header.id, workdir: original.header.cwd, model, image, profile,
  }));
  await writeFile(path.join(path.dirname(evaluated.file), 'run.json'), JSON.stringify({
    session: evaluated.header.id, workdir: evaluated.header.cwd, task: evaluated.header.cwd,
    inheritedEntries: inherited.length, evaluation: { candidate, source_file: original.file,
      artifact: { path: 'trial-output.txt', format: 'text', before_sha256: null } },
  }));
  const verdictCall = await exec(process.execPath, [cli.pathname, 'verdict', '--session', evaluated.file, '--result', 'pass']);
  const approved = JSON.parse(verdictCall.stdout);
  const freezeCall = await exec(process.execPath, [cli.pathname, 'freeze', '--verdict', approved.verdict,
    '--state', path.join(root, 'state'), '--name', 'fixture-v1']);
  const frozen = JSON.parse(freezeCall.stdout);
  const production = await launch('production', 'This is production work.', path.join(frozen.checkpoint, 'session.jsonl'));
  assert.equal(frozen.entry, candidate.entry);
  assert.deepEqual(requests.at(-1).messages.slice(0, -1), requests[1].messages.slice(0, -1));
  assert.notEqual(production.header.id, evaluated.header.id);
});
