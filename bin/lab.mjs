#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { digest, encode, measureSession, observeTurn, parseSession, readJson, selectBranch } from '../lib/session.mjs';
import { loadProject } from '../lib/profile.mjs';
import { artifactSpec, checkArtifact, readArtifact } from '../lib/evaluation.mjs';
import { bundleRecord, fileDigest, readCheckpoint, readPackagedProject, verifyCheckpointProject, writeCheckpointFiles } from '../lib/transfer.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const relayImage = 'localhost/agent-training-lab:pi-1.0.0';
const baseImage = 'localhost/agent-training-lab-base:pi-1.0.0';
const relayWorkdir = '/work/relay/reading-lab';
const launchOptions = ['article', 'task', 'shared', 'state', 'prompt', 'project'];
const commands = {
  build: ['relay'],
  train: [...launchOptions, 'model'],
  resume: [...launchOptions, 'session'],
  observe: ['session', 'turn', 'state'],
  candidate: ['session', 'at', 'state'],
  evaluate: [...launchOptions, 'session', 'artifact', 'format'],
  verdict: ['session', 'result', 'note', 'state'],
  freeze: ['session', 'at', 'verdict', 'name', 'state'],
  activate: ['role', 'name', 'project', 'state'],
  run: [...launchOptions, 'name', 'role'],
  status: ['session', 'role', 'state'],
  export: ['name', 'out', 'project', 'state'],
  import: ['bundle', 'state'],
  metrics: ['session'],
};

function podman(args, { capture = false, allowMissing = false } = {}) {
  const stdio = capture ? ['ignore', 'pipe', 'inherit'] : 'inherit';
  return new Promise((resolve, reject) => {
    const child = spawn('podman', args, { stdio });
    let stdout = '';
    child.stdout?.setEncoding('utf8').on('data', text => { stdout += text; });
    child.once('error', error => reject(error.code === 'ENOENT'
      ? new Error('Podman is required. Install it and start the Podman machine on macOS.') : error));
    child.once('close', (code, signal) => {
      if (code === 0) resolve(stdout.trim());
      else if (code === 1 && allowMissing) resolve(null);
      else reject(new Error(`Podman ${args[0]} failed (${signal ?? code}).`));
    });
  });
}

async function directory(value) {
  const location = await realpath(value);
  if (!(await stat(location)).isDirectory()) throw new Error(`Expected a directory: ${value}`);
  return location;
}

async function build(relay) {
  const stage = await mkdtemp(path.join(os.tmpdir(), 'agent-lab-image-'));
  try {
    if (relay) {
      const source = await directory(relay);
      const files = [
        'reading-lab/bin', 'reading-lab/scripts', 'reading-lab/docs',
        'reading-lab/package.json', 'reading-lab/package-lock.json',
        '.agents/skills/relay', 'docs/product-handbook.md', 'docs/processing-blueprint.md',
      ];
      await Promise.all(files.map(async file => {
        const destination = path.join(stage, 'relay', file);
        await mkdir(path.dirname(destination), { recursive: true });
        await cp(path.join(source, file), destination, { recursive: true });
      }));
    }
    await cp(path.join(root, 'Containerfile'), path.join(stage, 'Containerfile'));
    await podman(['build', '--target', relay ? 'relay' : 'pi', '--tag', relay ? relayImage : baseImage, stage]);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function validateName(name, label) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(name)) {
    throw new Error(`Use a ${label} name of lowercase letters, numbers, or hyphens.`);
  }
}

function checkpointPaths(state, name) {
  validateName(name, 'checkpoint');
  const folder = path.join(state, 'checkpoints', name);
  return { folder, snapshot: path.join(folder, 'session.jsonl'),
    manifest: path.join(folder, 'manifest.json'), receipt: path.join(folder, 'verdict.json') };
}

const sessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

async function readSession(reference, state, live = false) {
  let filename = reference;
  if (sessionId.test(reference)) {
    const folder = path.join(state, 'sessions', reference);
    const files = (await readdir(folder)).filter(file => file.endsWith('.jsonl'));
    if (files.length === 0) {
      throw Object.assign(new Error('Pi has not saved a response for this session.'), { code: 'NO_SESSION_LOG' });
    }
    if (files.length !== 1) throw new Error('Expected one saved Pi session in this run.');
    filename = path.join(folder, files[0]);
  }
  const file = await realpath(filename);
  return { file, source: parseSession(await readFile(file, 'utf8'), { live }) };
}

async function readManagedSession(reference, state) {
  const record = await readSession(reference, state);
  const metadata = await readJson(path.join(path.dirname(record.file), 'run.json'));
  if (record.source.header.cwd !== (metadata.workdir ?? relayWorkdir) || record.source.header.id !== metadata.session) {
    throw new Error('Select the original Pi session from a run created by this lab.');
  }
  return { ...record, metadata };
}

function checkpointManifest(source, metadata, at, branch) {
  const selected = parseSession(branch).entries.at(-1).message;
  const selectedModel = selected.provider + '/' + selected.model;
  if (metadata.model !== selectedModel && !metadata.model.startsWith(selectedModel + ':')) {
    throw new Error('The selected response must use the same model configured at training launch.');
  }
  return { version: 1, entry: at, source_session: source.header.id, model: metadata.model,
    image: metadata.image, profile: metadata.profile, sha256: digest(branch) };
}

function matchesManifest(expected, actual) {
  return actual && Object.keys(expected).every(key => actual[key] === expected[key]);
}

async function writeRecord(target, record) {
  const temporary = target + '.' + randomUUID();
  try {
    await writeFile(temporary, encode(record), { mode: 0o600, flag: 'wx' });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function markCandidate({ session, at, state }) {
  const { file, source, metadata } = await readManagedSession(session, state);
  if (metadata.evaluation) throw new Error('Mark candidates in the training session.');
  at ??= observeTurn(source).candidate_entry;
  const branch = selectBranch(source, at);
  const manifest = checkpointManifest(source, metadata, at, branch);
  const target = path.join(path.dirname(file), 'candidate.json');
  await writeRecord(target, manifest);
  process.stdout.write(encode({ candidate: target, ...manifest }));
}

async function evaluate({ session, state, artifact, format, ...options }) {
  const { file, source, metadata } = await readManagedSession(session, state);
  if (metadata.evaluation) throw new Error('Evaluate a marked training session.');
  const candidate = await readJson(path.join(path.dirname(file), 'candidate.json'));
  const snapshot = selectBranch(source, candidate.entry);
  const manifest = checkpointManifest(source, metadata, candidate.entry, snapshot);
  if (!matchesManifest(manifest, candidate)) {
    throw new Error('The training branch no longer matches the marked candidate.');
  }
  const spec = artifactSpec(artifact, format);
  await mkdir(state, { recursive: true, mode: 0o700 });
  const temporary = await mkdtemp(path.join(state, 'evaluation-'));
  try {
    const seed = path.join(temporary, 'session.jsonl');
    await writeFile(seed, snapshot, { mode: 0o600 });
    await launch({ ...options, state, trial: { manifest, metadata, seed, spec, sourceFile: file } });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function verdict({ session, result, note, state }) {
  if (result !== undefined && !['pass', 'fail'].includes(result)) throw new Error('Pass --result pass or fail.');
  const folder = sessionId.test(session) ? path.join(state, 'sessions', session) : path.dirname(await realpath(session));
  const metadata = await readJson(path.join(folder, 'run.json'));
  if (!metadata.evaluation) throw new Error('Select a session created by evaluate.');
  await withSessionLock(folder, async () => {
    const observed = await readManagedSession(session, state).catch(error => {
      if (error.code !== 'NO_SESSION_LOG') throw error;
      return null;
    });
    const { candidate, artifact, source_file } = metadata.evaluation;
    const turn = observed && observeTurn(observed.source);
    const newEntries = observed?.source.entries.slice(metadata.inheritedEntries);
    const completed = Boolean(turn?.candidate_entry && newEntries?.some(entry => entry.id === turn.candidate_entry));
    const output = await checkArtifact(metadata.task, artifact);
    if (result === 'pass' && (!completed || !output.ok)) {
      throw new Error(!completed ? 'The trial has no completed new response.' : output.error);
    }
    const report = { version: 1, session: metadata.session, candidate, source_file, task: metadata.task,
      checks: { completed, artifact: { ...artifact, ...output } } };
    if (result === undefined) {
      process.stdout.write(encode(report));
      return;
    }
    const record = { ...report, result, note, checked_at: new Date().toISOString() };
    const target = path.join(folder, 'verdict.json');
    await writeRecord(target, record);
    process.stdout.write(encode({ verdict: target, ...record }));
  });
}

async function freeze({ session, at, verdict: verdictPath, name, state }) {
  const target = checkpointPaths(state, name);
  let receipt, approved;
  if (verdictPath !== undefined) {
    if (at !== undefined) throw new Error('The verdict selects the entry. Omit --at.');
    receipt = await readFile(verdictPath);
    approved = JSON.parse(receipt);
    if (approved?.version !== 1 || approved.result !== 'pass' || approved.checks?.completed !== true
      || approved.checks.artifact?.ok !== true || typeof approved.session !== 'string' || !sessionId.test(approved.session)
      || typeof approved.candidate?.source_session !== 'string' || !sessionId.test(approved.candidate.source_session)
      || typeof approved.candidate.entry !== 'string') {
      throw new Error('Select a passing verdict with successful trial and artifact checks.');
    }
    at = approved.candidate.entry;
  } else if (!session?.trim() || !at?.trim()) {
    throw new Error('Pass --verdict, or both --session and --at.');
  }
  const { source, metadata } = await readManagedSession(session ?? approved.candidate.source_session, state).catch(error => {
    if (session !== undefined || error.code !== 'ENOENT' || typeof approved?.source_file !== 'string') throw error;
    return readManagedSession(approved.source_file, state);
  });
  if (metadata.evaluation) throw new Error('Freeze the candidate in the training session.');
  const branch = selectBranch(source, at);
  const manifest = checkpointManifest(source, metadata, at, branch);
  if (approved && !matchesManifest(manifest, approved.candidate)) {
    throw new Error('The training branch no longer matches the approved candidate.');
  }
  if (receipt) manifest.verdict_sha256 = digest(receipt);

  await writeDirectory(target.folder, async () => {
    await writeFile(target.snapshot, branch, { mode: 0o600 });
    if (receipt) await writeFile(target.receipt, receipt, { mode: 0o600 });
    await writeRecord(target.manifest, manifest);
  });
  process.stdout.write(encode({ checkpoint: target.folder, verdict: receipt ? target.receipt : undefined, ...manifest }));
}

async function inspectImage(image) {
  return podman(['image', 'inspect', '--format', '{{.Id}}', image], { capture: true });
}

async function writeDirectory(folder, write) {
  await mkdir(path.dirname(folder), { recursive: true, mode: 0o700 });
  await mkdir(folder, { mode: 0o700 }).catch(error => {
    if (error.code === 'EEXIST') throw new Error(`Destination already exists: ${folder}`);
    throw error;
  });
  try {
    await write();
  } catch (error) {
    await rm(folder, { recursive: true, force: true });
    throw error;
  }
}

async function exportCheckpoint({ name, out, project, state }) {
  const checkpoint = await readCheckpoint(checkpointPaths(state, name).folder);
  const packaged = await readPackagedProject(checkpoint);
  const config = packaged && project === undefined ? packaged.config
    : await loadProject(project, { legacy: packaged?.bundle.legacy });
  verifyCheckpointProject(checkpoint, config);
  if (await inspectImage(config.image) !== checkpoint.manifest.image) {
    throw new Error('Export requires the original checkpoint image.');
  }
  const folder = path.resolve(out);
  const archive = path.join(folder, 'image.tar');
  const portable = encode(config.portable);
  await writeDirectory(folder, async () => {
    await podman(['save', '--quiet', '--output', archive, config.image]);
    await writeCheckpointFiles(folder, checkpoint);
    await writeFile(path.join(folder, 'project.json'), portable, { mode: 0o600 });
    const requiresShared = packaged?.bundle.requires_shared || config.sharedDirectory !== undefined;
    const bundle = bundleRecord(name, checkpoint, config, portable, await fileDigest(archive), requiresShared);
    await writeFile(path.join(folder, 'bundle.json'), bundle, { mode: 0o600 });
  });
  process.stdout.write(encode({ bundle: folder, name, image: checkpoint.manifest.image }));
}

async function importCheckpoint({ bundle, state }) {
  const checkpoint = await readCheckpoint(await directory(bundle));
  const packaged = await readPackagedProject(checkpoint, { required: true });
  const target = checkpointPaths(state, packaged.bundle.name);
  const archive = path.join(checkpoint.folder, 'image.tar');
  if (packaged.bundle.image_sha256 !== await fileDigest(archive)) {
    throw new Error('Bundle image archive does not match its checksum.');
  }
  const { image } = packaged.config;
  await writeDirectory(target.folder, async () => {
    const existing = await podman(['image', 'exists', image], { capture: true, allowMissing: true });
    if (existing === null) {
      await podman(['load', '--quiet', '--input', archive], { capture: true });
    }
    if (await inspectImage(image) !== checkpoint.manifest.image) {
      throw new Error('The imported image ID does not match the checkpoint. Check whether its tag is already in use.');
    }
    await writeFile(path.join(target.folder, 'project.json'), packaged.project, { mode: 0o600 });
    await writeFile(path.join(target.folder, 'bundle.json'), packaged.bytes, { mode: 0o600 });
    await writeCheckpointFiles(target.folder, checkpoint);
  });
  process.stdout.write(encode({ checkpoint: target.folder, name: packaged.bundle.name, image: checkpoint.manifest.image }));
}

function rolePath(state, role) {
  validateName(role, 'role');
  return path.join(state, 'roles', role + '.json');
}

async function readRole(state, role) {
  const active = await readJson(rolePath(state, role)).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`No active version for role "${role}".`);
  });
  if (active?.version !== 1 || active.role !== role || typeof active.checkpoint?.name !== 'string') {
    throw new Error('Invalid role activation record.');
  }
  return active;
}

function checkpointReference(name, manifest) {
  const { source_session, entry, sha256, image, profile, model, verdict_sha256 } = manifest;
  return { name, source_session, entry, sha256, image, profile, model, ...(verdict_sha256 ? { verdict_sha256 } : {}) };
}

async function activate({ state, role, name, project }) {
  const target = rolePath(state, role);
  const checkpoint = await readCheckpoint(checkpointPaths(state, name).folder);
  const verdict = checkpoint.receipt && JSON.parse(checkpoint.receipt);
  if (verdict?.result !== 'pass' || verdict.checks?.artifact?.ok !== true || verdict.checks.completed !== true) {
    throw new Error('Activation requires a version frozen from a passing verdict.');
  }
  const packaged = await readPackagedProject(checkpoint);
  const usePackaged = packaged && project === undefined;
  const config = usePackaged ? packaged.config : await loadProject(project, { legacy: packaged?.bundle.legacy });
  verifyCheckpointProject(checkpoint, config);
  if (await inspectImage(config.image) !== checkpoint.manifest.image) {
    throw new Error('Activation requires the original checkpoint image.');
  }
  const record = { version: 1, role, checkpoint: checkpointReference(name, checkpoint.manifest),
    project: usePackaged || (config.legacy && project === undefined) ? null : config.filename, activated_at: new Date().toISOString() };
  await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await writeRecord(target, record);
  process.stdout.write(encode(record));
}

function requireOne(options) {
  const present = Object.values(options).filter(value => value !== undefined);
  if (present.length !== 1 || !present[0].trim()) {
    throw new Error(`Pass exactly one of ${Object.keys(options).map(key => '--' + key).join(' and ')}.`);
  }
}

async function showStatus({ state, session, role }) {
  requireOne({ session, role });
  if (role) {
    process.stdout.write(encode(await readRole(state, role)));
    return;
  }
  const folder = sessionId.test(session) ? path.join(state, 'sessions', session) : path.dirname(await realpath(session));
  const record = await readJson(path.join(folder, 'run.json'));
  if (!record.checkpoint) throw new Error('Select a production run.');
  process.stdout.write(encode(record));
}

function mount(source, target, mode) {
  if (source.includes(':')) throw new Error(`Podman volume paths cannot contain a colon: ${source}`);
  return ['--volume', `${source}:${target}:${mode}`];
}

async function withSessionLock(sessions, work) {
  const lock = sessions + '.active';
  await mkdir(lock, { mode: 0o700 }).catch(error => {
    if (error.code === 'EEXIST') throw new Error('This session already has an active writer.');
    throw error;
  });
  try {
    await work();
  } finally {
    await rmdir(lock);
  }
}

async function launch({ article, task, shared, model, state, prompt, name, role, project, session: reference, trial }) {
  if (article && task) throw new Error('Pass only one of --task and --article.');
  const previous = reference && await readManagedSession(reference, state);
  const saved = previous?.metadata;
  if (saved?.checkpoint) throw new Error('Start a new run from the recorded version to retry production work.');
  if (saved?.evaluation) throw new Error('Start a fresh evaluation to retry a trial.');
  const origin = saved ?? trial?.metadata;
  const location = task ?? article ?? saved?.task;
  if (!location) throw new Error('Pass --task or --article.');
  const active = role && await readRole(state, role);
  name ??= active?.checkpoint.name;
  project ??= active?.project ?? origin?.project ?? undefined;
  const checkpoint = name && await readCheckpoint(checkpointPaths(state, name).folder);
  const selected = checkpoint && checkpointReference(name, checkpoint.manifest);
  if (active && !matchesManifest(active.checkpoint, selected)) {
    throw new Error('The role no longer matches its active checkpoint. Activate the verified version again.');
  }
  const packaged = checkpoint && await readPackagedProject(checkpoint);
  const config = packaged && project === undefined ? packaged.config : await loadProject(project, {
    useBundled: Boolean((active || origin) && project === undefined), legacy: packaged?.bundle.legacy,
  });
  if (model && !config.legacy && model !== config.model) {
    throw new Error('Set the model in the project configuration.');
  }
  model = saved?.model ?? model ?? config.model;
  shared ??= origin && Object.hasOwn(origin, 'shared') ? origin.shared : config.shared;
  if (!shared && packaged?.bundle.requires_shared) throw new Error('Pass --shared for this imported checkpoint.');
  if (shared && !config.sharedPath) throw new Error('Set sharedPath in the project before mounting shared files.');
  const [workspace, library] = await Promise.all([directory(location), shared && directory(shared)]);
  if (saved && ((saved.task && saved.task !== workspace) || (Object.hasOwn(saved, 'shared') && saved.shared !== (library || null)))) {
    throw new Error('Resume requires the original task and shared directories.');
  }
  if (trial && workspace === origin.task) throw new Error('Evaluate using a new task directory.');
  await Promise.all(config.requiredFiles.map(file => stat(path.join(workspace, file))));
  const imageId = await inspectImage(config.image);
  const { profile: profileHash, workdir } = config;
  let seed, inheritedEntries = 0;
  let evaluation;
  if (checkpoint || trial) {
    const manifest = checkpoint ? checkpoint.manifest : trial.manifest;
    if (manifest.image !== imageId || manifest.profile !== profileHash) {
      throw new Error('Checkpoint requires the same built image and Pi launch profile used during training.');
    }
    if (checkpoint) verifyCheckpointProject(checkpoint, config);
    seed = checkpoint ? checkpoint.snapshotPath : trial.seed;
    inheritedEntries = checkpoint ? checkpoint.inheritedEntries : parseSession(await readFile(seed, 'utf8')).entries.length;
    model = manifest.model;
    if (trial) {
      const earlier = await readArtifact(workspace, trial.spec.path);
      evaluation = { candidate: manifest, source_file: trial.sourceFile,
        artifact: { ...trial.spec, before_sha256: earlier ? digest(earlier) : null } };
    }
  }

  if (saved && (saved.image !== imageId || saved.profile !== profileHash)) {
    throw new Error('Resume requires the same built image and Pi launch profile used to start the session.');
  }
  const session = saved?.session ?? randomUUID();
  const sessions = previous ? path.dirname(previous.file) : path.join(state, 'sessions', session);
  const args = ['run', '--rm', '--userns=keep-id', '--workdir', workdir,
    ...mount(workspace, config.taskPath, 'rw'),
    ...mount(sessions, '/work/sessions', 'rw')];
  if (prompt === undefined) {
    args.push('--interactive');
    if (process.stdin.isTTY && process.stdout.isTTY) args.push('--tty');
  }
  if (library) args.push(...mount(library, config.sharedPath, 'ro'));
  for (const key of config.credentials) {
    if (process.env[key]) args.push('--env', key);
  }
  if (seed) args.push(...mount(seed, '/work/checkpoint.jsonl', 'ro'));
  args.push(imageId, ...config.flags, '--model', model, '--session-dir', '/work/sessions', '--session-id', session);
  if (seed) args.push('--fork', '/work/checkpoint.jsonl');
  if (prompt !== undefined) args.push('--print', '--', prompt);
  const recordPath = path.join(sessions, 'run.json');
  const run = { session, model, image: imageId, profile: profileHash, workdir,
    project: config.legacy ? null : config.filename, task: workspace, shared: library || null, inheritedEntries, evaluation };
  if (selected) Object.assign(run, { checkpoint: selected, role, status: 'running', started_at: new Date().toISOString() });
  if (!previous) {
    await mkdir(sessions, { recursive: true, mode: 0o700 });
    await writeRecord(recordPath, run);
  }
  process.stderr.write(`Pi session: ${session}\nRecords: ${sessions}\n`);
  await withSessionLock(sessions, async () => {
    let failure;
    try {
      await podman(args);
    } catch (error) {
      failure = error;
    }
    if (selected) {
      await writeRecord(recordPath, { ...run, status: failure ? 'failed' : 'completed',
        finished_at: new Date().toISOString(), error: failure?.message });
    }
    if (failure) throw failure;
  });
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ['--help', 'help'].includes(command) || args.includes('--help')) {
    console.log(`Agent Training Lab
  build [--relay <Relay checkout>]
  train --task <directory> [--project <file>] [--shared <directory>] [--prompt <text>]
  resume --session <ID or JSONL> [--task <directory>] [--project <file>] [--prompt <text>]
  observe --session <ID or JSONL> [--turn <entry ID>]
  candidate --session <ID or JSONL> [--at <assistant entry ID>]
  evaluate --session <training ID or JSONL> --task <directory> --artifact <relative file> [--format <json|text>] [--prompt <text>]
  verdict --session <trial ID or JSONL> [--result <pass|fail>] [--note <text>]
  freeze --verdict <verdict.json> --name <checkpoint> [--session <training ID or JSONL>]
  freeze --session <training ID or JSONL> --at <assistant entry ID> --name <checkpoint>
  activate --role <role> --name <checkpoint> [--project <file>]
  run (--role <role> | --name <checkpoint>) --task <directory> [--project <file>] [--shared <directory>] [--prompt <text>]
  status (--role <role> | --session <production ID or JSONL>)
  export --name <checkpoint> --out <bundle directory> [--project <file>]
  import --bundle <bundle directory>
  metrics --session <Pi JSONL>
Project defaults to ./agent-lab.json or the bundled Relay project. --article aliases --task.
Storage defaults to .lab/ in this checkout and can be set with --state.`);
    return;
  }
  const keys = Object.hasOwn(commands, command) ? commands[command] : null;
  if (!keys) throw new Error(`Unknown command: ${command}`);
  const { values } = parseArgs({ args, options: Object.fromEntries(keys.map(key => [key, { type: 'string' }])) });
  const required = { resume: ['session'], observe: ['session'], candidate: ['session'],
    evaluate: ['session', 'artifact'], verdict: ['session'],
    freeze: ['name'], activate: ['role', 'name'], export: ['name', 'out'], import: ['bundle'], metrics: ['session'] };
  for (const key of required[command] ?? []) {
    if (!values[key]?.trim()) throw new Error(`Pass --${key}.`);
  }
  if (command === 'run') requireOne({ role: values.role, name: values.name });
  if (keys.includes('state')) values.state = path.resolve(values.state ?? path.join(root, '.lab'));
  if (command === 'build') await build(values.relay);
  else if (command === 'freeze') await freeze(values);
  else if (command === 'activate') await activate(values);
  else if (command === 'status') await showStatus(values);
  else if (command === 'export') await exportCheckpoint(values);
  else if (command === 'import') await importCheckpoint(values);
  else if (command === 'candidate') await markCandidate(values);
  else if (command === 'evaluate') await evaluate(values);
  else if (command === 'verdict') await verdict(values);
  else if (command === 'observe') {
    const { source } = await readSession(values.session, values.state, true);
    process.stdout.write(encode(observeTurn(source, values.turn)));
  }
  else if (command === 'metrics') {
    const file = await realpath(values.session);
    const session = parseSession(await readFile(file, 'utf8'));
    const run = await readJson(path.join(path.dirname(file), 'run.json')).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (run?.session === session.header.id) session.entries = session.entries.slice(run.inheritedEntries ?? 0);
    process.stdout.write(encode(measureSession(session)));
  }
  else await launch(values);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
