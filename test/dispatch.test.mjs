import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { promisify } from 'node:util';
import { loadProject } from '../lib/profile.mjs';
import { digest } from '../lib/session.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../bin/practicum.mjs', import.meta.url));

test('role changes affect future tasks while existing runs keep their version and outcome', { timeout: 30000 }, async t => {
  const home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lab-dispatch-')));
  t.after(() => rm(home, { recursive: true, force: true }));
  const state = path.join(home, 'state');
  const project = fileURLToPath(new URL('../projects/file-inventory.json', import.meta.url));
  const config = await loadProject(project);
  const image = 'fixture-image';
  const bin = path.join(home, 'bin');
  await mkdir(bin);
  await writeFile(path.join(home, 'practicum.json'), '{}');
  await writeFile(path.join(bin, 'podman'), `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === 'image') { console.log('fixture-image'); process.exit(0); }
const value = key => args[args.indexOf(key) + 1];
const prompt = value('--');
if (prompt === 'fail') process.exit(7);
const volumes = args.flatMap((item, i) => item === '--volume' ? [args[i + 1].split(':')] : []);
const source = target => volumes.find(volume => volume[1] === target)[0];
const id = value('--session-id');
const directory = source('/work/task');
const entries = fs.readFileSync(source('/work/checkpoint.jsonl'), 'utf8').trim().split('\\n').map(JSON.parse);
const reply = entries.at(-1);
entries[0].id = id;
entries.push({type:'message',id:'job',parentId:reply.id,message:{role:'user',content:prompt}});
entries.push({type:'message',id:'done',parentId:'job',message:{role:'assistant',content:'Task done',stopReason:'stop'}});
fs.writeFileSync(path.join(source('/work/sessions'), 'pi.jsonl'), entries.map(JSON.stringify).join('\\n') + '\\n');
const complete = () => {
 fs.writeFileSync(path.join(directory, 'output.json'), JSON.stringify({ id, seed: reply.id }));
 if (!args.includes('--mode')) process.exit(9);
 console.log(JSON.stringify({type:'agent_start'}));
 if (prompt !== 'missing') {
   const stopReason = ({cancel:'aborted',truncate:'length',provider:'error'})[prompt] || 'stop';
   const message = {role:'assistant',provider:'deepseek',model:'fixture',responseModel:'served-model',
     stopReason,content:[{type:'text',text:'Task done'}]};
   console.log(JSON.stringify({type:'message_end',message}));
 }
 console.log(JSON.stringify({type:'agent_settled',aborted:prompt === 'cancel'}));
};
if (prompt === 'wait') {
 const gate = path.join(directory, 'release');
 const timer = setInterval(() => {
   if (fs.existsSync(gate)) { clearTimeout(timeout); clearInterval(timer); complete(); }
 }, 20);
 const timeout = setTimeout(() => process.exit(7), 12000);
 fs.writeFileSync(path.join(directory, 'started'), id);
} else complete();
`, { mode: 0o755 });

  async function freezeFixture(name, entry, approved = true) {
    const source = randomUUID();
    const folder = path.join(state, 'checkpoints', name);
    await mkdir(folder, { recursive: true });
    const snapshot = [
      { type: 'session', version: 3, id: source, cwd: config.workdir },
      { type: 'message', id: 'teach', parentId: null, message: { role: 'user', content: name } },
      { type: 'message', id: entry, parentId: 'teach', message: { role: 'assistant', stopReason: 'stop' } },
    ].map(JSON.stringify).join('\n') + '\n';
    const manifest = { version: 1, source_session: source, entry, image, profile: config.profile,
      model: config.model, sha256: digest(snapshot) };
    if (approved) {
      const receipt = JSON.stringify({ result: 'pass', checks: { completed: true, artifact: { ok: true } } });
      await writeFile(path.join(folder, 'verdict.json'), receipt);
      manifest.verdict_sha256 = digest(receipt);
    }
    await writeFile(path.join(folder, 'session.jsonl'), snapshot);
    await writeFile(path.join(folder, 'manifest.json'), JSON.stringify(manifest));
    return manifest;
  }
  const firstVersion = await freezeFixture('inventory-v1', 'first');
  const secondVersion = await freezeFixture('inventory-v2', 'second');
  await freezeFixture('draft', 'draft-entry', false);
  const run = (args) => exec(process.execPath, [cli, ...args, '--state', state], {
    cwd: home, env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH },
  });
  const json = async args => JSON.parse((await run(args)).stdout);
  const resume = (id) => run(['resume', '--session', id]);
  const activate = name => json(['activate', '--role', 'inventory', '--name', name, '--project', project]);
  const status = id => json(['status', '--session', id]);
  const task = async name => {
    const folder = path.join(home, name);
    await mkdir(folder);
    await writeFile(path.join(folder, 'input.txt'), name);
    return folder;
  };
  const [a, b, c, d] = await Promise.all(['a', 'b', 'c', 'd'].map(task));
  const dispatch = (folder, prompt) => run(['run', '--role', 'inventory', '--task', folder, '--prompt', prompt]);
  const output = async folder => JSON.parse(await readFile(path.join(folder, 'output.json'), 'utf8'));

  await assert.rejects(dispatch(a, 'task'), /No active version/);
  await assert.rejects(activate('draft'), /passing verdict/);
  assert.equal((await activate('inventory-v1')).checkpoint.sha256, firstVersion.sha256);
  const pending = dispatch(a, 'wait');
  pending.catch(() => {});
  const started = path.join(a, 'started');
  let firstId;
  for (let i = 0; i < 100 && !firstId; i += 1) {
    try {
      firstId = await readFile(started, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await setTimeout(20);
    }
  }
  assert.ok(firstId);
  assert.equal((await status(firstId)).status, 'running');
  await dispatch(b, 'task b');
  const second = await output(b);
  assert.notEqual(firstId, second.id);
  assert.equal((await status(second.id)).checkpoint.sha256, firstVersion.sha256);

  assert.equal((await activate('inventory-v2')).checkpoint.sha256, secondVersion.sha256);
  const receipt = await json(['run', '--json', '--role', 'inventory', '--task', c, '--prompt', 'task c']);
  assert.equal(receipt.status, 'completed');
  assert.equal(receipt.actual_model, 'deepseek/served-model');
  const third = await output(c);
  const thirdRecord = await status(third.id);
  assert.equal(third.seed, 'second');
  assert.equal(thirdRecord.checkpoint.name, 'inventory-v2');
  assert.equal(thirdRecord.checkpoint.sha256, secondVersion.sha256);
  assert.equal(thirdRecord.task, c);
  assert.equal(thirdRecord.status, 'completed');
  assert.equal(thirdRecord.actual_model, 'deepseek/served-model');
  assert.equal(thirdRecord.stop_reason, 'stop');
  await writeFile(path.join(a, 'release'), '');
  await pending;
  assert.equal((await output(a)).seed, 'first');
  assert.equal((await status(firstId)).status, 'completed');
  assert.equal((await status(firstId)).checkpoint.sha256, firstVersion.sha256);
  assert.ok((await status(firstId)).finished_at);
  assert.equal((await json(['status', '--role', 'inventory'])).checkpoint.name, 'inventory-v2');

  let failedRunId;
  await assert.rejects(dispatch(d, 'fail'), error => {
    failedRunId = /Pi session: (\S+)/.exec(error.stderr)?.[1];
    return Boolean(failedRunId);
  });
  let failedId;
  for (const [prompt, expected] of [['cancel', 'cancelled'], ['truncate', 'truncated'],
    ['provider', 'failed'], ['missing', 'failed']]) {
    await assert.rejects(dispatch(d, prompt), asyncError => {
      failedId = /Pi session: (\S+)/.exec(asyncError.stderr)?.[1];
      if (prompt === 'truncate') assert.match(asyncError.stdout, /Task done/);
      return Boolean(failedId);
    });
    const record = await status(failedId);
    assert.equal(record.status, expected);
    assert.ok(record.error);
  }
  const failed = await status(failedRunId);
  assert.equal(failed.status, 'failed');
  assert.match(failed.error, /Podman run failed \(7\)/);
  await activate('inventory-v1');
  await assert.rejects(resume(failedRunId), /saved a response/);
  await assert.rejects(resume(third.id), /new run from the recorded version/);
  await run(['run', '--name', failed.checkpoint.name, '--project', project, '--task', d, '--prompt', 'retry']);
  const retry = await output(d);
  assert.notEqual(retry.id, failedId);
  assert.equal((await status(retry.id)).checkpoint.sha256, failed.checkpoint.sha256);
  assert.equal((await status(failedId)).status, 'failed');
});
