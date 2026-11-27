import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { measureSession, observeTurn, parseSession, selectBranch } from '../lib/session.mjs';

const cli = fileURLToPath(new URL('../bin/practicum.mjs', import.meta.url));

test('CLI generates command help and rejects invalid options before dispatch', () => {
  const run = (args, entry = cli) => spawnSync(process.execPath, [entry, ...args], { encoding: 'utf8' });
  const legacy = fileURLToPath(new URL('../bin/lab.mjs', import.meta.url));
  const mainHelp = run([]);
  assert.equal(mainHelp.status, 0, mainHelp.stderr);
  assert.match(mainHelp.stdout, /Commands:/);
  assert.match(mainHelp.stdout, /freeze/);

  const freezeHelp = run(['freeze', '--help'], legacy);
  assert.equal(freezeHelp.status, 0, freezeHelp.stderr);
  assert.match(freezeHelp.stdout, /Usage: practicum freeze/);
  assert.match(freezeHelp.stdout, /--verdict <file>/);
  assert.doesNotMatch(freezeHelp.stdout, /Commands:/);

  for (const [args, diagnostic] of [
    [['observe'], /--session/],
    [['import', '--bundle', '   '], /nonempty/],
    [['features', '--state', 'other'], /unknown option/],
    [['run'], /Pass exactly one of --role and --name/],
    [['run', '--role', 'editor', '--name', 'v1'], /Pass exactly one of --role and --name/],
  ]) {
    const result = run(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, diagnostic);
  }
});

test('a frozen snapshot preserves the original header and exact approved branch bytes', async () => {
  const header = { type: 'session', version: 3, id: 'training' };
  const entry = (id, parentId, role, content) => ({
    type: 'message', id, parentId, message: { role, content, ...(role === 'assistant' ? { stopReason: 'stop' } : {}) },
  });
  const entries = [
    entry('start', null, 'user', 'Explain the example'),
    entry('initial', 'start', 'assistant', 'First attempt'),
    entry('rejected', 'initial', 'user', 'Abandoned branch'),
    entry('accepted', 'initial', 'user', 'Approved guidance'),
    entry('done', 'accepted', 'assistant', 'Ready for new articles'),
    entry('later', 'done', 'user', 'Do not freeze this task'),
  ];
  const snapshot = await selectBranch({ header, entries }, 'done');
  const expected = [header, ...[0, 1, 3, 4].map(index => entries[index])].map(JSON.stringify).join('\n') + '\n';
  assert.equal(snapshot, expected);
  await assert.rejects(selectBranch({ header, entries }, 'later'), /completed assistant/);
  await assert.rejects(selectBranch({ header, entries: [...entries, entries[0]] }, 'done'), /duplicate entry IDs/);
  const orphan = { ...entries[4], parentId: 'missing' };
  await assert.rejects(selectBranch({ header, entries: [orphan] }, 'done'), /missing a parent/);
});

test('observe follows the selected branch and includes visible tool interactions', async () => {
  const header = { type: 'session', version: 3, id: 'training' };
  const message = (id, parentId, role, content, properties = {}) =>
    ({ type: 'message', id, parentId, message: { role, content, ...properties } });
  const answer = (id, parentId) => message(id, parentId, 'assistant', [
    { type: 'thinking', thinking: 'internal' }, { type: 'text', text: 'Visible answer' },
  ], { stopReason: 'stop' });
  const entries = [
    message('teacher', null, 'user', 'Read the article'),
    message('tool', 'teacher', 'assistant', [
      { type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'source.md' } },
    ], { stopReason: 'toolUse' }),
    message('result', 'tool', 'toolResult', [{ type: 'text', text: 'Article body' }],
      { toolCallId: 'call', toolName: 'read', isError: false }),
    answer('final', 'result'),
    message('other', 'final', 'user', 'Abandoned branch'),
    answer('other-final', 'other'),
    message('retry', 'final', 'user', 'Add missing context'),
  ];
  const text = [header, ...entries].map(row => JSON.stringify(row)).join('\n');
  const source = parseSession(text + '\n{"type":', { live: true });
  const pending = await observeTurn(source);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.previous_turn, 'teacher');
  const turn = await observeTurn(source, 'teacher');
  assert.equal(turn.candidate_entry, 'final');
  assert.deepEqual(turn.events.map(event => event.entry), ['teacher', 'tool', 'result', 'final']);
  assert.deepEqual(turn.events[1].content[0], { type: 'tool_call', id: 'call', name: 'read', arguments: { path: 'source.md' } });
  assert.equal(turn.events[2].tool_call, 'call');
  assert.deepEqual(turn.events[3].content, [{ type: 'text', text: 'Visible answer' }]);
});

test('observe exposes short views and opens evidence within a pinned turn', async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'practicum-observe-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const log = path.join(folder, 'session.jsonl');
  const message = (id, parentId, role, content, properties = {}) =>
    ({ type: 'message', id, parentId, message: { role, content, ...properties } });
  const records = [
    { type: 'session', version: 3, id: 'training' },
    message('teacher', null, 'user', 'Revise c0034.\nExtra training details'),
    message('exec', 'teacher', 'assistant', [
      { type: 'toolCall', id: 'call', name: 'bash', arguments: {
        command: 'relay edit --unit c0034 --field interpretation\nHidden edit payload',
      } },
    ], { stopReason: 'toolUse' }),
    message('result', 'exec', 'toolResult', 'Opening\nRelevant evidence\nUnrelated article body',
      { toolCallId: 'call', toolName: 'bash', isError: false }),
    message('done', 'result', 'assistant', 'Updated c0034.\nAdditional final remarks', { stopReason: 'stop' }),
    message('next', 'done', 'user', 'Review another unit.'),
  ];
  await writeFile(log, records.map(record => JSON.stringify(record)).join('\n') + '\n');
  const run = (...args) => spawnSync(process.execPath, [cli, 'observe', '--session', log, ...args], { encoding: 'utf8' });
  const json = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  const overview = json('--turn', 'teacher', '--view', 'overview');
  assert.equal(overview.leaf, 'done');
  assert.equal(overview.instruction.preview, 'Revise c0034.');
  assert.equal(overview.reply.truncated, true);
  assert.deepEqual(overview.calls, [{ entry: 'exec:1', tool: 'bash', result_entry: 'result', is_error: false }]);
  assert.doesNotMatch(JSON.stringify(overview), /Hidden edit payload|Unrelated article body|Extra training details/);

  const pin = ['--turn', overview.leaf];
  const { calls } = json(...pin, '--view', 'calls');
  assert.deepEqual(calls[0].command, { preview: 'relay edit --unit c0034 --field interpretation', truncated: true });
  assert.doesNotMatch(JSON.stringify(calls), /Hidden edit payload|Unrelated article body/);
  assert.match(json(...pin, '--entry', calls[0].entry).text, /Hidden edit payload/);

  const evidence = json(...pin, '--entry', calls[0].result_entry, '--lines', '2:2');
  assert.equal(evidence.text, 'Relevant evidence');
  assert.equal(evidence.total_lines, 3);
  assert.equal(evidence.more, true);
  assert.equal(json(...pin, '--view', 'reply').reply.text, 'Updated c0034.\nAdditional final remarks');
  assert.equal(json('--view', 'reply').reply, null);
  assert.equal(json(...pin).events.length, 4);
  assert.match(run('--entry', 'result').stderr, /selected turn/);
  assert.match(run(...pin, '--entry', 'result', '--lines', '3:1').stderr, /positive inclusive line range/);
  assert.match(run(...pin, '--lines', '1:2').stderr, /Pass --entry/);
  assert.match(run(...pin, '--entry', 'result', '--view', 'overview').stderr, /cannot be used/);
});

test('metrics report only costs marked as provider-billed', () => {
  const header = { id: 'one' };
  const billed = [
    { id: 'a', message: { role: 'assistant', usage: {
      input: 31, output: 8, cacheRead: 12, cost: { total: 0.02, totalFromProvider: true },
    } } },
    { id: 'b', type: 'usage', usage: { cost: { total: 0, totalFromProvider: true } } },
  ];
  const complete = measureSession({ header, entries: billed });
  assert.equal(complete.reported_cost, 0.02);
  assert.deepEqual(complete.requests.map(request => request.reported_cost), [0.02, 0]);

  const report = measureSession({ header, entries: [...billed,
    { id: 'c', message: { role: 'assistant', usage: {
      input: 19, output: 4, cost: { total: 0.01, totalFromProvider: false },
    } } },
    { id: 'd', type: 'usage', usage: { cost: { total: 0.03 } } },
    { id: 'e', type: 'usage', usage: {} },
  ] });
  assert.deepEqual(report.tokens, { input: 50, output: 12, cache_read: 12, cache_write: 0 });
  assert.deepEqual(report.requests.map(request => request.reported_cost), [0.02, 0, null, null, null]);
  assert.equal(report.reported_cost, null);
});

test('launcher evaluates, freezes and transfers only the approved training branch', async t => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agent lab test ')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const state = path.join(home, 'state');
  const bin = path.join(home, 'bin');
  await mkdir(bin);
  await writeFile(path.join(bin, 'podman'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const a = process.argv.slice(2);
const store = process.env.LAB_TEST_STORE;
const installed = store ? (fs.existsSync(store) && fs.readFileSync(store, 'utf8')) : process.env.LAB_TEST_IMAGE;
if (a[0] === 'info') {
 console.log(JSON.stringify({host:{arch:'arm64',os:'linux'},version:{Version:'4.9.3'},store:{runRoot:'/tmp/podman'}}));
 process.exit(0);
}
if (a[0] === 'image') {
 if (a[1] === 'inspect' && !a.includes('--format') && installed) {
  console.log(JSON.stringify([{Id:installed,Os:'linux',Architecture:'arm64'}])); process.exit(0);
 }
 if (a[1] === 'exists') process.exit(installed ? 0 : 1);
 if (!installed) process.exit(125);
 console.log(installed); process.exit(0);
}
if (a[0] === 'save') {
 fs.writeFileSync(a[a.indexOf('--output') + 1], installed);
 process.exit(0);
}
if (a[0] === 'load') {
 fs.writeFileSync(store, fs.readFileSync(a[a.indexOf('--input') + 1]));
 process.exit(0);
}
const volumes = a.flatMap((option, i) => option === '--volume' ? [a[i + 1].split(':')] : []);
const volume = target => volumes.find(row => row[1] === target);
const value = key => a.includes(key) ? a[a.indexOf(key) + 1] : null;
if (a.includes('--entrypoint')) {
 const task = volume('/work/article')[0];
 if (fs.existsSync(path.join(task, 'smoke-denied'))) {
   console.error('cat: ../docs/product-handbook.md: Permission denied');
   process.exit(17);
 }
 console.log(JSON.stringify({entrypoint:value('--entrypoint'),cwd:value('--workdir'),volumes,
   keepId:a.includes('--userns=keep-id'),offline:a.includes('--network=none'),credentials:a.includes('--env')}));
 process.exit(0);
}
const id = value('--session-id');
const prompt = value('--');
if (prompt === 'trial crash') process.exit(1);
const source = volume('/work/checkpoint.jsonl');
const logfile = path.join(volume('/work/sessions')[0], 'pi.jsonl');
const resume = !source && fs.existsSync(logfile);
const session = source || resume ? fs.readFileSync(source ? source[0] : logfile, 'utf8').trim().split('\\n').map(JSON.parse) : [];
if (!session.length) {
 session.push({type:'session',version:3,id,cwd:value('--workdir')});
 session.push({type:'message',id:'teacher',parentId:null,message:{role:'user',content:value('--') || 'Initial task'}});
 session.push({type:'message',id:'turn',parentId:'teacher',message:{role:'assistant',stopReason:'stop',provider:'deepseek',model:'fixture',content:'Training complete',usage:{input:10,cacheRead:0}}});
} else if (resume) {
 session.push({type:'message',id:'feedback',parentId:'turn',message:{role:'user',content:value('--')}});
 session.push({type:'message',id:'revision',parentId:'feedback',message:{role:'assistant',stopReason:'stop',provider:'deepseek',model:'fixture',content:'Revised response'}});
} else {
 session[0].id = id;
 session.push({type:'message',id:'new-task',parentId:session.at(-1).id,message:{role:'user',content:prompt || 'A separate task'}});
 session.push({type:'message',id:'task',parentId:'new-task',message:{role:'assistant',stopReason:'stop',usage:{input:4,cacheRead:8}}});
}
fs.writeFileSync(path.join(volume('/work/sessions')[0], 'pi.jsonl'), session.map(entry => JSON.stringify(entry)).join('\\n') + '\\n');
fs.writeFileSync(path.join((volume('/work/article') ?? volume('/work/task'))[0], 'output'), id);
if (prompt?.startsWith('trial')) {
 fs.writeFileSync(path.join(volume('/work/task')[0], 'output.json'), prompt === 'trial good' ? '{"inventory":["item.txt"]}' : 'bad json');
}
const launch = JSON.stringify({id, cwd:value('--workdir'), volumes, model:value('--model'),
 tools:value('--tools'), system:value('--system-prompt'), skill:value('--skill'),
 isolation:['--no-context-files','--no-skills','--no-extensions','--no-approve'].every(flag => a.includes(flag)),
 credentials:a.flatMap((option,i)=>option==='--env'?[a[i+1]]:[]), fork:a.includes('--fork'), interactive:a.includes('--interactive')});
if (a.includes('--mode')) {
 console.log(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:launch}],stopReason:'stop'}}));
 console.log(JSON.stringify({type:'agent_settled'}));
} else console.log(launch);
`, { mode: 0o755 });
  const article = async name => {
    const dir = path.join(home, name);
    await mkdir(dir);
    await writeFile(path.join(dir, 'source.md'), name);
    await writeFile(path.join(dir, 'processed.json'), '{}');
    return dir;
  };
  const [training, first, second] = await Promise.all(['training', 'host A', 'host B'].map(article));
  const run = (args, image = 'sha256:fixture', store = '') => spawnSync(process.execPath, [cli, ...args], {
    cwd: home, encoding: 'utf8',
    env: { ...process.env, DEEPSEEK_API_KEY: 'fixture-secret', UNDECLARED_API_KEY: 'fixture', LAB_TEST_IMAGE: image, LAB_TEST_STORE: store, PATH: bin + path.delimiter + process.env.PATH },
  });
  const result = (args, store) => {
    const response = run(args, undefined, store);
    assert.equal(response.status, 0, response.stderr);
    return JSON.parse(response.stdout);
  };
  const start = (command, directory, mode, runState = state) => result([
    command, '--state', runState, '--shared', training, '--article', directory, ...mode,
  ]);
  const preflight = result(['doctor']);
  assert.equal(preflight.ok, true);
  assert.equal(preflight.image.platform, 'linux/arm64');
  assert.equal(preflight.smoke, undefined);
  const smokeArgs = ['doctor', '--task', first, '--shared', training];
  const smoke = run(smokeArgs);
  assert.equal(smoke.status, 0, smoke.stderr);
  assert.equal(JSON.parse(smoke.stdout).smoke.status, 'passed');
  const probe = JSON.parse(smoke.stderr);
  assert.equal(probe.entrypoint, '/bin/sh');
  assert.equal(probe.cwd, '/work/relay/reading-lab');
  assert.equal(probe.keepId, true);
  assert.equal(probe.offline, true);
  assert.equal(probe.credentials, false);
  assert.deepEqual(probe.volumes.find(row => row[1] === '/work/article'), [first, '/work/article', 'rw']);
  assert.deepEqual(probe.volumes.find(row => row[1] === '/work/relay/reading-lab/content'),
    [training, '/work/relay/reading-lab/content', 'ro']);
  await assert.rejects(realpath(probe.volumes.find(row => row[1] === '/work/sessions')[0]), { code: 'ENOENT' });
  await writeFile(path.join(first, 'smoke-denied'), '');
  const denied = run(smokeArgs);
  assert.equal(denied.status, 1);
  assert.equal(JSON.parse(denied.stdout).smoke.status, 'failed');
  assert.match(denied.stderr, /Permission denied/);
  assert.equal(result(['doctor']).ok, true);
  const destination = run(['doctor', '--target', '--platform', 'linux/arm64'], '');
  assert.equal(destination.status, 0, destination.stderr);
  assert.equal(JSON.parse(destination.stdout).architecture, 'native');
  const missingImage = run(['doctor'], '');
  assert.equal(missingImage.status, 1);
  assert.match(JSON.parse(missingImage.stdout).problems.join(' '), /Build or load/);
  const differentArch = run(['doctor', '--target', '--platform', 'linux/amd64'], '');
  assert.equal(differentArch.status, 1);
  assert.equal(JSON.parse(differentArch.stdout).architecture, 'unverified');

  const structured = run(['train', '--json', '--state', state, '--article', training, '--prompt=--help']);
  assert.equal(structured.status, 0, structured.stderr);
  const launched = JSON.parse(structured.stdout);
  assert.equal(launched.status, 'completed');
  assert.equal((await readFile(launched.run_record, 'utf8')).includes(launched.session), true);
  assert.equal(parseSession(await readFile(launched.session_file, 'utf8')).header.id, launched.session);
  assert.match(structured.stderr, /Pi session:/);
  assert.match(structured.stderr, /DEEPSEEK_API_KEY/);

  const base = start('train', training, ['--model', 'deepseek/fixture']);
  const record = path.join(state, 'sessions', base.id, 'pi.jsonl');
  const metadata = path.join(path.dirname(record), 'run.json');
  const previousMetadata = JSON.parse(await readFile(metadata, 'utf8'));
  assert.equal(previousMetadata.profile, 'f2b3f46603763573ae09e6c0b40ef58437f3e78cabd8a802328b8d768dd17460');
  delete previousMetadata.workdir;
  await writeFile(metadata, JSON.stringify(previousMetadata));
  const original = await readFile(record, 'utf8');
  const checkpoint = result(['freeze', '--state', state, '--session', record, '--at', 'turn', '--name', 'editor-v1']);
  assert.equal(await readFile(record, 'utf8'), original);
  assert.equal(checkpoint.entry, 'turn');
  const relocated = path.join(home, 'relocated state');
  await mkdir(relocated);
  await cp(path.join(state, 'checkpoints'), path.join(relocated, 'checkpoints'), { recursive: true });
  for (const [directory, runState] of [[first, state], [second, relocated]]) {
    const mode = directory === first ? [] : ['--prompt=--help'];
    const newTask = start('run', directory, ['--name', 'editor-v1', ...mode], runState);
    assert.equal(newTask.interactive, directory === first);
    assert.equal(newTask.cwd, '/work/relay/reading-lab');
    assert.equal(newTask.model, base.model);
    assert.equal(newTask.fork, true);
    assert.deepEqual(newTask.volumes.find(row => row[1] === '/work/article'), [directory, '/work/article', 'rw']);
    assert.equal(newTask.volumes.find(row => row[1].endsWith('/content'))[2], 'ro');
    assert.equal(await readFile(path.join(directory, 'output'), 'utf8'), newTask.id);
    if (directory === second) {
      const sessionFile = path.join(runState, 'sessions', newTask.id, 'pi.jsonl');
      const { entries } = parseSession(await readFile(sessionFile, 'utf8'));
      assert.equal(entries.find(entry => entry.id === 'new-task').message.content, '--help');
    }
    const metrics = result(['metrics', '--session', path.join(runState, 'sessions', newTask.id, 'pi.jsonl')]);
    assert.equal(metrics.requests.length, 1);
    assert.equal(metrics.tokens.input, 4);
    assert.equal(metrics.tokens.cache_read, 8);
  }
  assert.notEqual(await readFile(path.join(first, 'output'), 'utf8'), await readFile(path.join(second, 'output'), 'utf8'));
  const args = ['run', '--state', state, '--shared', training, '--article', first, '--name', 'editor-v1'];
  assert.match(run(args, 'sha256:changed').stderr, /same built image/);
  const legacyBundle = path.join(home, 'legacy bundle');
  result(['export', '--state', state, '--name', 'editor-v1', '--out', legacyBundle]);
  const legacyDestination = path.join(home, 'legacy destination');
  const legacyStore = path.join(home, 'legacy image store');
  result(['import', '--state', legacyDestination, '--bundle', legacyBundle], legacyStore);
  const legacyLaunch = result(['run', '--state', legacyDestination, '--name', 'editor-v1',
    '--task', first, '--shared', training], legacyStore);
  assert.equal(legacyLaunch.model, 'deepseek/fixture');
  assert.equal(legacyLaunch.cwd, '/work/relay/reading-lab');
  await writeFile(path.join(checkpoint.checkpoint, 'session.jsonl'), 'changed');
  assert.match(run(args).stderr, /does not match its manifest/);

  const config = path.join(home, 'practicum.json');
  const legacyConfig = path.join(home, 'agent-lab.json');
  const sample = new URL('../projects/file-inventory.json', import.meta.url);
  const inventory = JSON.parse(await readFile(sample, 'utf8'));
  inventory.model = 'deepseek/fixture';
  inventory.sharedDirectory = 'training';
  await writeFile(legacyConfig, '{}');
  await writeFile(config, JSON.stringify(inventory));
  for (const directory of [first, second]) await writeFile(path.join(directory, 'input.txt'), 'item.txt');
  for (const directory of [first, second]) {
    await writeFile(path.join(directory, 'AGENTS.md'), 'Not a declared project instruction.');
    const launch = result(['train', '--state', state, '--task', directory]);
    assert.equal(launch.cwd, '/work/task');
    assert.equal(launch.tools, 'read,write');
    assert.equal(launch.skill, null);
    assert.equal(launch.system, inventory.systemPrompt);
    assert.equal(launch.isolation, true);
    assert.deepEqual(launch.credentials, ['DEEPSEEK_API_KEY']);
    assert.deepEqual(launch.volumes.find(row => row[1] === '/work/task'), [directory, '/work/task', 'rw']);
    assert.deepEqual(launch.volumes.find(row => row[1] === '/work/shared'), [training, '/work/shared', 'ro']);
    assert.equal(await readFile(path.join(directory, 'output'), 'utf8'), launch.id);
    if (directory === first) {
      const sessionOptions = ['--state', state, '--session', launch.id];
      const seen = result(['observe', ...sessionOptions]);
      assert.equal(seen.candidate_entry, 'turn');
      const lock = path.join(state, 'sessions', launch.id + '.active');
      await mkdir(lock);
      assert.match(run(['resume', ...sessionOptions, '--prompt', 'Busy']).stderr, /active writer/);
      assert.equal(result(['observe', ...sessionOptions]).candidate_entry, 'turn');
      await rm(lock, { recursive: true });
      const continued = result(['resume', ...sessionOptions, '--prompt', 'Make the context explicit']);
      assert.equal(continued.id, launch.id);
      const revised = result(['observe', ...sessionOptions]);
      assert.equal(revised.previous_turn, 'teacher');
      assert.equal(revised.events[0].content[0].text, 'Make the context explicit');
      assert.equal(revised.candidate_entry, 'revision');
      const marked = result(['candidate', ...sessionOptions]);
      assert.equal(marked.entry, 'revision');
      assert.equal(marked.source_session, launch.id);
      assert.equal(JSON.parse(await readFile(marked.candidate, 'utf8')).sha256, marked.sha256);
      assert.match(run(['candidate', ...sessionOptions, '--at', 'feedback']).stderr, /completed assistant/);
      assert.match(run(['resume', ...sessionOptions, '--task', second]).stderr, /original task/);
      const originalFile = path.join(state, 'sessions', launch.id, 'pi.jsonl');
      const unchanged = await readFile(originalFile, 'utf8');
      const originalOutput = await readFile(path.join(first, 'output'), 'utf8');
      const retry = ['retry', ...sessionOptions, '--turn', revised.turn];
      const replayed = result([...retry, '--task', second, '--json']);
      assert.notEqual(replayed.session, launch.id);
      const replay = parseSession(await readFile(replayed.session_file, 'utf8'));
      assert.deepEqual(replay.entries.map(entry => entry.id), ['teacher', 'turn', 'new-task', 'task']);
      assert.equal(replay.entries[2].message.content, 'Make the context explicit');
      const retryRun = JSON.parse(await readFile(replayed.run_record, 'utf8'));
      assert.deepEqual(retryRun.retry, { source_session: launch.id, turn: 'feedback' });
      assert.equal(retryRun.task, second);
      assert.equal(await readFile(path.join(second, 'output'), 'utf8'), replayed.session);
      assert.equal(await readFile(path.join(first, 'output'), 'utf8'), originalOutput);
      assert.equal(retryRun.inheritedEntries, 2);
      const rephrased = result([...retry, '--task', second, '--prompt', 'Start with the database query', '--json']);
      assert.notEqual(rephrased.session, replayed.session);
      const retried = result(['observe', '--session', rephrased.session_file, '--view', 'overview']);
      assert.equal(retried.instruction.preview, 'Start with the database query');
      const fresh = result(['retry', ...sessionOptions, '--turn', 'teacher', '--task', second, '--json']);
      assert.equal(JSON.parse(await readFile(fresh.run_record, 'utf8')).inheritedEntries, 0);
      assert.match(run(['retry', ...sessionOptions, '--turn', 'revision']).stderr, /user turn ID/);
      assert.match(run([...retry, '--task', second], 'sha256:changed').stderr, /same built image/);
      assert.equal(await readFile(originalFile, 'utf8'), unchanged);
      assert.equal(await readFile(marked.candidate, 'utf8').then(JSON.parse).then(record => record.entry), 'revision');
      const evaluate = ['evaluate', ...sessionOptions, '--task', second, '--artifact', 'output.json'];
      assert.match(run(['evaluate', ...sessionOptions, '--task', first, '--artifact', 'output.json']).stderr, /new task directory/);
      assert.match(run(['evaluate', ...sessionOptions, '--task', second, '--artifact', '../output.json']).stderr, /relative to the task/);
      const goodCandidate = await readFile(marked.candidate, 'utf8');
      await writeFile(marked.candidate, JSON.stringify({ ...JSON.parse(goodCandidate), sha256: 'changed' }));
      assert.match(run(evaluate).stderr, /no longer matches/);
      await writeFile(marked.candidate, goodCandidate);

      const failed = result([...evaluate, '--prompt', 'trial bad']);
      const failedSession = ['--state', state, '--session', failed.id];
      assert.match(run(['verdict', ...failedSession, '--result', 'pass']).stderr, /valid JSON/);
      const rejected = result(['verdict', ...failedSession, '--result', 'fail', '--note', 'Fix the output format.']);
      assert.equal(rejected.checks.artifact.ok, false);
      assert.equal(rejected.result, 'fail');
      assert.equal(rejected.candidate.entry, 'revision');
      const passed = result([...evaluate, '--prompt', 'trial good']);
      const passedSession = ['--state', state, '--session', passed.id];
      assert.equal(result(['verdict', ...passedSession]).checks.artifact.ok, true);
      await assert.rejects(readFile(path.join(state, 'sessions', passed.id, 'verdict.json')), { code: 'ENOENT' });
      assert.notEqual(passed.id, launch.id);
      assert.equal(passed.fork, true);
      assert.equal(result(['observe', ...passedSession]).events[0].content[0].text, 'trial good');
      const approved = result(['verdict', ...passedSession, '--result', 'pass']);
      assert.equal(approved.candidate.source_session, launch.id);
      assert.equal(approved.candidate.sha256, marked.sha256);
      assert.equal(approved.checks.artifact.ok, true);
      assert.ok(approved.checks.artifact.before_sha256);
      assert.equal(JSON.parse(await readFile(approved.verdict, 'utf8')).result, 'pass');
      assert.equal(await readFile(originalFile, 'utf8'), unchanged);
      assert.equal(await readFile(marked.candidate, 'utf8'), goodCandidate);
      assert.match(run(['freeze', ...passedSession, '--at', 'task', '--name', 'forbidden']).stderr, /training session/);
      assert.match(run(['resume', ...passedSession, '--prompt', 'Coach this']).stderr, /fresh evaluation/);
      const crashed = run([...evaluate, '--prompt', 'trial crash']);
      const crashedId = /Pi session: (\S+)/.exec(crashed.stderr)[1];
      const crashVerdict = result(['verdict', '--state', state, '--session', crashedId, '--result', 'fail']);
      assert.equal(crashVerdict.checks.completed, false);
      const accepted = ['freeze', '--state', state, '--verdict', approved.verdict, '--name', 'inventory-v1'];
      assert.match(run(['freeze', '--state', state, '--verdict', rejected.verdict, '--name', 'rejected']).stderr, /passing verdict/);
      assert.match(run([...accepted, '--at', 'revision']).stderr, /Omit --at/);

      const later = [
        { type: 'message', id: 'later-task', parentId: 'revision', message: { role: 'user', content: 'Later training question' } },
        { type: 'message', id: 'later-reply', parentId: 'later-task', message: {
          role: 'assistant', content: 'Later training reply', provider: 'deepseek', model: 'fixture', stopReason: 'stop',
        } },
      ];
      await writeFile(originalFile, unchanged + later.map(entry => JSON.stringify(entry)).join('\n') + '\n');
      assert.equal(result(['candidate', ...sessionOptions]).entry, 'later-reply');
      const changed = path.join(home, 'changed-verdict.json');
      const receipt = JSON.parse(await readFile(approved.verdict, 'utf8'));
      await writeFile(changed, JSON.stringify({ ...receipt, candidate: { ...receipt.candidate, sha256: 'changed' } }));
      assert.match(run(['freeze', '--state', state, '--verdict', changed, '--name', 'changed']).stderr, /approved candidate/);
      const frozen = result(accepted);
      assert.equal(frozen.entry, 'revision');
      assert.equal(frozen.sha256, approved.candidate.sha256);
      assert.deepEqual(JSON.parse(await readFile(frozen.verdict, 'utf8')), receipt);
      assert.match(run(accepted).stderr, /already exists/);
      const migrated = path.join(home, 'state with separate sessions');
      const separate = result(['freeze', '--state', migrated, '--verdict', approved.verdict, '--name', 'portable']);
      assert.equal(separate.sha256, frozen.sha256);

      const dispatch = ['run', '--state', state, '--name', 'inventory-v1', '--task', second, '--prompt', 'Production task'];
      const dispatched = result(dispatch);
      const dispatchedLog = parseSession(await readFile(path.join(state, 'sessions', dispatched.id, 'pi.jsonl'), 'utf8'));
      assert.notEqual(dispatched.id, passed.id);
      assert.deepEqual(dispatchedLog.entries.map(entry => entry.id), ['teacher', 'turn', 'feedback', 'revision', 'new-task', 'task']);
      await writeFile(frozen.verdict, JSON.stringify({ ...receipt, result: 'fail' }));
      assert.match(run(dispatch).stderr, /verdict does not match/);
      await cp(approved.verdict, frozen.verdict);
      const bundle = path.join(home, 'exported version');
      const exported = result(['export', '--state', state, '--name', 'inventory-v1', '--out', bundle]);
      assert.equal(exported.bundle, bundle);
      assert.equal(exported.image, frozen.image);
      const projectText = await readFile(path.join(bundle, 'project.json'), 'utf8');
      assert.equal(JSON.parse(projectText).sharedDirectory, undefined);
      assert.doesNotMatch(projectText, /host A|fixture-secret/);
      assert.match(run(['export', '--state', state, '--name', 'inventory-v1', '--out', bundle]).stderr, /already exists/);

      const destination = path.join(home, 'destination');
      await mkdir(destination);
      const incoming = path.join(destination, 'incoming');
      await cp(bundle, incoming, { recursive: true });
      const archive = path.join(incoming, 'image.tar');
      const targetState = path.join(destination, 'fresh state');
      const targetStore = path.join(destination, 'image store');
      const importing = ['import', '--state', targetState, '--bundle', incoming];
      await writeFile(archive, 'corrupt');
      assert.match(run(importing, undefined, targetStore).stderr, /archive does not match/);
      await cp(path.join(bundle, 'image.tar'), archive);
      await writeFile(targetStore, 'another-image');
      assert.match(run(importing, undefined, targetStore).stderr, /tag is already in use/);
      assert.equal(await readFile(targetStore, 'utf8'), 'another-image');
      await rm(targetStore);
      await writeFile(path.join(incoming, 'project.json'), '{"model":"changed"}');
      assert.match(run(importing, undefined, targetStore).stderr, /project does not match/);
      await cp(path.join(bundle, 'project.json'), path.join(incoming, 'project.json'));

      const imported = result(importing, targetStore);
      assert.equal(imported.image, frozen.image);
      assert.equal(await readFile(targetStore, 'utf8'), frozen.image);
      assert.equal(await readFile(path.join(imported.checkpoint, 'verdict.json'), 'utf8'), await readFile(approved.verdict, 'utf8'));
      assert.match(run(importing, undefined, targetStore).stderr, /already exists/);

      const task = path.join(destination, 'new task');
      const library = path.join(destination, 'local library');
      await mkdir(task);
      await mkdir(library);
      await writeFile(path.join(task, 'input.txt'), 'another.txt');
      await writeFile(config, '{}');
      const importedRun = ['run', '--state', targetState, '--name', 'inventory-v1', '--task', task, '--prompt', 'Destination task'];
      assert.match(run(importedRun, undefined, targetStore).stderr, /Pass --shared/);
      const remote = result([...importedRun, '--shared', library], targetStore);
      const remoteLog = parseSession(await readFile(path.join(targetState, 'sessions', remote.id, 'pi.jsonl'), 'utf8'));
      assert.notEqual(remote.id, dispatched.id);
      assert.deepEqual(remoteLog.entries.slice(0, -2), dispatchedLog.entries.slice(0, -2));
      assert.equal(await readFile(path.join(task, 'output'), 'utf8'), remote.id);
      await writeFile(config, JSON.stringify(inventory));
    }
  }
  assert.notEqual(await readFile(path.join(first, 'output'), 'utf8'), await readFile(path.join(second, 'output'), 'utf8'));
  assert.match(run(['train', '--task', first, '--model', 'deepseek/other']).stderr, /model in the project/);
  await writeFile(legacyConfig, JSON.stringify(inventory));
  await rm(config);
  assert.equal(result(['train', '--state', state, '--task', first]).cwd, '/work/task');
  inventory.taskPath = '/work/sessions/tasks';
  await writeFile(config, JSON.stringify(inventory));
  assert.match(run(['train', '--task', first]).stderr, /mount paths must not overlap/);
});
