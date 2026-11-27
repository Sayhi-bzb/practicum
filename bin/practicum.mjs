#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Command, InvalidArgumentError, Option } from 'commander';
import { digest, encode, measureSession, observeTurn, observeView, parseSession, readJson, retryBranch, selectBranch } from '../lib/session.mjs';
import { loadProject } from '../lib/profile.mjs';
import { artifactSpec, checkArtifact, readArtifact } from '../lib/evaluation.mjs';
import { bundleRecord, fileDigest, readCheckpoint, readPackagedProject, verifyCheckpointProject, writeCheckpointFiles } from '../lib/transfer.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const defaultPiVersion = '1.0.0';
const relayWorkdir = '/work/relay/reading-lab';

function podman(args, { capture = false, allowMissing = false, outputToStderr = false, onLine } = {}) {
  const stdio = capture || onLine ? ['ignore', 'pipe', 'inherit']
    : outputToStderr ? ['inherit', 2, 'inherit'] : 'inherit';
  return new Promise((resolve, reject) => {
    const child = spawn('podman', args, { stdio });
    let stdout = '';
    if (onLine) createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', onLine);
    else child.stdout?.setEncoding('utf8').on('data', text => { stdout += text; });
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

async function build(relay, piVersion) {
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
    const image = 'localhost/agent-training-lab' + (relay ? '' : '-base') + ':pi-' + piVersion;
    await podman(['build', '--target', relay ? 'relay' : 'pi', '--tag', image,
      '--build-arg', 'PI_VERSION=' + piVersion, stage]);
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

async function findSessionFile(folder) {
  const files = (await readdir(folder)).filter(file => file.endsWith('.jsonl'));
  if (files.length > 1) throw new Error('Expected one saved Pi session in this run.');
  return files.length ? realpath(path.join(folder, files[0])) : null;
}

async function readSession(reference, state, live = false) {
  let file;
  if (sessionId.test(reference)) {
    file = await findSessionFile(path.join(state, 'sessions', reference));
    if (!file) {
      throw Object.assign(new Error('Pi has not saved a response for this session.'), { code: 'NO_SESSION_LOG' });
    }
  } else {
    file = await realpath(reference);
  }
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
  at ??= (await observeTurn(source)).candidate_entry;
  const branch = await selectBranch(source, at);
  const manifest = checkpointManifest(source, metadata, at, branch);
  const target = path.join(path.dirname(file), 'candidate.json');
  await writeRecord(target, manifest);
  process.stdout.write(encode({ candidate: target, ...manifest }));
}

async function retryTraining({ session, turn, task, prompt, state, json }) {
  const { file } = await readManagedSession(session, state);
  await withSessionLock(path.dirname(file), async () => {
    const { source, metadata } = await readManagedSession(file, state);
    if (metadata.evaluation || metadata.checkpoint) throw new Error('Retry a turn from a training session.');
    const branch = await retryBranch(source, turn, prompt);
    const parent = { metadata, turn, inheritedEntries: branch.inheritedEntries };
    if (!branch.snapshot) {
      await launch({ task, state, json, prompt: branch.prompt, retry: parent });
      return;
    }
    await mkdir(state, { recursive: true, mode: 0o700 });
    const temporary = await mkdtemp(path.join(state, 'retry-'));
    try {
      const seed = path.join(temporary, 'session.jsonl');
      await writeFile(seed, branch.snapshot, { mode: 0o600 });
      await launch({ task, state, json, prompt: branch.prompt, retry: { ...parent, seed } });
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
}

async function evaluate({ session, state, artifact, format, ...options }) {
  const { file, source, metadata } = await readManagedSession(session, state);
  if (metadata.evaluation) throw new Error('Evaluate a marked training session.');
  const candidate = await readJson(path.join(path.dirname(file), 'candidate.json'));
  const snapshot = await selectBranch(source, candidate.entry);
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
    const turn = observed && await observeTurn(observed.source);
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
  const branch = await selectBranch(source, at);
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

async function doctor({ project, target, platform, task, shared }) {
  if (shared !== undefined && task === undefined) throw new Error('Pass --task when using --shared with doctor.');
  const config = await loadProject(project);
  const missingCredentials = config.credentials.filter(name => !process.env[name]?.trim());
  const problems = [];
  if (Number(process.versions.node.split('.')[0]) < 24) problems.push('Use Node.js 24 or newer.');
  if (missingCredentials.length) problems.push('Set the missing credentials before running Pi.');

  let runtime;
  let image;
  let hostPlatform;
  let architecture;
  try {
    const { host, store, version } = JSON.parse(await podman(['info', '--format', 'json'], { capture: true }));
    hostPlatform = [host.os, host.arch].join('/');
    runtime = { platform: hostPlatform, version: version?.Version, runroot: store?.runRoot };
    const exists = await podman(['image', 'exists', config.image], { capture: true, allowMissing: true });
    if (exists !== null) {
      const [details] = JSON.parse(await podman(['image', 'inspect', config.image], { capture: true }));
      image = { id: details.Id, platform: [details.Os, details.Architecture].join('/') };
    } else if (!target) {
      problems.push('Build or load the project image before training.');
    }
    if (platform && image && image.platform !== platform) {
      problems.push('The existing image tag uses a different platform. Resolve it before importing.');
    }
    const requested = platform ?? image?.platform;
    if (!requested && target) problems.push('Pass --platform from the source check before transferring the bundle.');
    if (requested) {
      architecture = requested === hostPlatform ? 'native' : 'unverified';
      const interpreter = { 'linux/arm64': 'qemu-aarch64', 'linux/amd64': 'qemu-x86_64' }[requested];
      if (architecture === 'unverified' && interpreter && process.platform === 'linux'
        && !host.serviceIsRemote && host.hostname === os.hostname() && host.os === 'linux') {
        const registration = await readFile(path.join('/proc/sys/fs/binfmt_misc', interpreter), 'utf8').catch(() => '');
        if (/^enabled$/m.test(registration) && /^flags: .*F/m.test(registration)) architecture = 'emulation_registered';
      }
      if (architecture === 'unverified') {
        problems.push('Image architecture differs from the Podman host. Verify compatible emulation on the target.');
      }
    }
  } catch (error) {
    problems.push(error.message);
  }

  let smoke;
  if (task !== undefined) {
    smoke = { status: 'skipped' };
    if (image?.id && architecture !== 'unverified' && (!platform || image.platform === platform)) {
      try {
        await doctorSmoke(config, image.id, task, shared ?? config.shared);
        smoke = { status: 'passed' };
      } catch (error) {
        smoke = { status: 'failed', error: error.message };
        problems.push(`Container smoke check failed: ${error.message}`);
      }
    }
  }

  process.stdout.write(encode({
    ok: problems.length === 0, node: process.versions.node, runtime, image: { reference: config.image, ...image },
    target_platform: platform ?? image?.platform, architecture, missing_credentials: missingCredentials, smoke, problems,
  }));
  if (problems.length) process.exitCode = 1;
}

async function doctorSmoke(config, image, task, shared) {
  if (!config.smoke) throw new Error('The project configuration does not define smoke.');
  if (shared && !config.sharedPath) throw new Error('Set sharedPath in the project before mounting shared files.');
  const [workspace, library] = await Promise.all([directory(task), shared && directory(shared)]);
  const sessions = await mkdtemp(path.join(os.tmpdir(), 'practicum-smoke-'));
  try {
    const [command, ...args] = config.smoke;
    await podman(['run', '--rm', '--pull=never', '--network=none',
      ...taskContainerArgs(config, workspace, library, sessions),
      '--entrypoint', command, image, ...args], { outputToStderr: true });
  } finally {
    await rm(sessions, { recursive: true, force: true });
  }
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

function taskContainerArgs(config, workspace, library, sessions) {
  return ['--userns=keep-id', '--workdir', config.workdir,
    ...mount(workspace, config.taskPath, 'rw'),
    ...mount(sessions, '/work/sessions', 'rw'),
    ...(library ? mount(library, config.sharedPath, 'ro') : [])];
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

function productionEvents() {
  let lastAssistant, settled, malformed = false;
  return {
    read(line) {
      if (!line.trim()) return;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        malformed = true;
        return;
      }
      if (event?.type === 'agent_start') {
        lastAssistant = undefined;
        settled = undefined;
      }
      if (event?.type === 'message_end' && event.message?.role === 'assistant') lastAssistant = event.message;
      if (event?.type === 'agent_settled') settled = event;
    },
    finish(failure, output) {
      const model = lastAssistant?.responseModel ?? lastAssistant?.model;
      const stopReason = lastAssistant?.stopReason;
      const details = {
        actual_model: model && lastAssistant.provider ? lastAssistant.provider + '/' + model : model,
        stop_reason: stopReason,
      };
      if (settled?.aborted || stopReason === 'aborted') {
        return { ...details, status: 'cancelled', error: lastAssistant?.errorMessage || 'Pi cancelled the task.' };
      }
      if (failure || malformed || !settled) {
        return { ...details, status: 'failed', error: failure?.message
          || (malformed ? 'Invalid Pi JSON event stream.' : 'Pi did not settle the task.') };
      }
      if (stopReason === 'stop' || stopReason === 'length') {
        for (const block of lastAssistant.content ?? []) {
          if (block.type === 'text') output.write(block.text + '\n');
        }
      }
      if (stopReason === 'stop') return { ...details, status: 'completed' };
      if (stopReason === 'length') {
        return { ...details, status: 'truncated', error: 'Pi reached the model output token limit.' };
      }
      return { ...details, status: 'failed', error: lastAssistant?.errorMessage || 'Pi did not finish a response.' };
    },
  };
}

async function launch({ article, task, shared, model, state, prompt, name, role, project, session: reference, trial, retry, json }) {
  if (article && task) throw new Error('Pass only one of --task and --article.');
  const previous = reference && await readManagedSession(reference, state);
  const saved = previous?.metadata;
  if (saved?.checkpoint) throw new Error('Start a new run from the recorded version to retry production work.');
  if (saved?.evaluation) throw new Error('Start a fresh evaluation to retry a trial.');
  const origin = saved ?? trial?.metadata ?? retry?.metadata;
  const location = task ?? article ?? saved?.task ?? retry?.metadata.task;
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
  model = saved?.model ?? retry?.metadata.model ?? model ?? config.model;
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
  let seed = retry?.seed, inheritedEntries = retry?.inheritedEntries ?? 0;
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

  if ((saved || retry) && (origin.image !== imageId || origin.profile !== profileHash)) {
    throw new Error('Resume and retry require the same built image and Pi launch profile used to start the session.');
  }
  const session = saved?.session ?? randomUUID();
  const sessions = previous ? path.dirname(previous.file) : path.join(state, 'sessions', session);
  const args = ['run', '--rm', ...taskContainerArgs(config, workspace, library, sessions)];
  if (prompt === undefined) {
    args.push('--interactive');
    if (process.stdin.isTTY && (json ? process.stderr.isTTY : process.stdout.isTTY)) args.push('--tty');
  }
  for (const key of config.credentials) {
    if (process.env[key]) args.push('--env', key);
  }
  if (seed) args.push(...mount(seed, '/work/checkpoint.jsonl', 'ro'));
  args.push(imageId, ...config.flags, '--model', model, '--session-dir', '/work/sessions', '--session-id', session);
  if (seed) args.push('--fork', '/work/checkpoint.jsonl');
  const events = selected && prompt !== undefined ? productionEvents() : null;
  if (events) args.push('--mode', 'json', '--', prompt);
  else if (prompt !== undefined) args.push('--print', '--', prompt);
  const recordPath = path.join(sessions, 'run.json');
  const run = { session, model, image: imageId, profile: profileHash, workdir,
    project: config.legacy ? null : config.filename, task: workspace, shared: library || null, inheritedEntries, evaluation };
  if (retry) run.retry = { source_session: origin.session, turn: retry.turn };
  if (selected) Object.assign(run, { checkpoint: selected, role, status: 'running', started_at: new Date().toISOString() });
  if (!previous) {
    await mkdir(sessions, { recursive: true, mode: 0o700 });
    await writeRecord(recordPath, run);
  }
  process.stderr.write(`Pi session: ${session}\nRecords: ${sessions}\n`);
  await withSessionLock(sessions, async () => {
    let failure;
    try {
      await podman(args, { outputToStderr: json, onLine: events?.read });
    } catch (error) {
      failure = error;
    }
    const outcome = events ? events.finish(failure, json ? process.stderr : process.stdout)
      : { status: failure ? 'failed' : 'completed', error: failure?.message };
    if (selected) {
      await writeRecord(recordPath, { ...run, ...outcome, finished_at: new Date().toISOString() });
    }
    if (outcome.status !== 'completed') throw new Error(outcome.error);
    if (json) {
      process.stdout.write(encode({
        session, records: sessions, run_record: recordPath, session_file: await findSessionFile(sessions),
        task: workspace, checkpoint: selected, role, ...outcome,
      }));
    }
  });
}

function featureLines(node, prefix = '') {
  const children = Object.values(node.features ?? {});
  return children.flatMap((child, index) => {
    const last = index === children.length - 1;
    return [prefix + (last ? '└─ ' : '├─ ') + child.name,
      ...featureLines(child, prefix + (last ? '   ' : '│  '))];
  });
}

async function printFeatures() {
  const map = await readJson(path.join(root, 'feature-map.json'));
  process.stdout.write([map.name, ...featureLines(map)].join('\n') + '\n');
}

async function printWorkflow() {
  const { stages } = await readJson(path.join(root, 'workflow.json'));
  process.stdout.write(stages.map(stage => stage.name).join(' → ') + '\n');
}

function observationLines(value) {
  const match = /^([1-9]\d*):([1-9]\d*)$/u.exec(value);
  const start = Number(match?.[1]);
  const end = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(end) || !Number.isSafeInteger(start) || start > end) {
    throw new InvalidArgumentError('Expected a positive inclusive line range, such as 20:35.');
  }
  return { start, end };
}

async function observe({ session, state, turn, view, entry, lines }) {
  if (lines && !entry) throw new Error('Pass --entry when using --lines.');
  const { source } = await readSession(session, state, true);
  process.stdout.write(encode(observeView(await observeTurn(source, turn), { view, entry, lines })));
}

async function metrics({ session }) {
  const file = await realpath(session);
  const source = parseSession(await readFile(file, 'utf8'));
  const run = await readJson(path.join(path.dirname(file), 'run.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (run?.session === source.header.id) source.entries = source.entries.slice(run.inheritedEntries ?? 0);
  process.stdout.write(encode(measureSession(source)));
}

function nonblank(value) {
  if (!value.trim()) throw new InvalidArgumentError('Expected a nonempty value.');
  return value;
}

async function main() {
  const program = new Command('practicum')
    .description('Train Pi sessions, freeze checkpoints, and run tasks from them.');
  const command = (name, description) => program.command(name).description(description);
  const stateful = (name, description) => command(name, description)
    .option('--state <directory>', 'State directory', value => path.resolve(value), path.join(root, '.lab'));
  const task = (name, description) => stateful(name, description)
    .option('--task <directory>', 'Task directory')
    .option('--article <directory>', 'Alias for --task')
    .option('--shared <directory>', 'Shared read-only directory')
    .option('--project <file>', 'Project configuration')
    .option('--prompt <text>', 'Run non-interactively with this prompt')
    .option('--json', 'Print the run record reference as JSON and send Pi output to stderr');

  command('features', 'Show the feature map').action(printFeatures);
  command('workflow', 'Show the training workflow').action(printWorkflow);
  command('doctor', 'Check the current host before training or importing a checkpoint')
    .option('--project <file>', 'Project configuration')
    .option('--target', 'Allow an absent image on the import destination')
    .addOption(new Option('--task <directory>', 'Run the project smoke check with this task').argParser(nonblank).conflicts('target'))
    .option('--shared <directory>', 'Override the shared read-only directory for the smoke check', nonblank)
    .option('--platform <os/arch>', 'Image platform from the source check', value => {
      if (!/^linux\/[a-z0-9]+$/u.test(value)) throw new InvalidArgumentError('Expected linux/<architecture>.');
      return value;
    })
    .action(doctor);
  command('build', 'Build a Pi or Relay image')
    .option('--relay <directory>', 'Relay checkout')
    .option('--pi-version <version>', 'Pi version to build', value => {
      if (!/^\d+\.\d+\.\d+$/u.test(value)) throw new InvalidArgumentError('Expected an exact Pi release version.');
      return value;
    }, defaultPiVersion)
    .action(({ relay, piVersion }) => build(relay, piVersion));
  task('train', 'Start a training session')
    .option('--model <model>', 'Model override for the legacy Relay profile')
    .action(launch);
  task('resume', 'Continue a training session')
    .requiredOption('--session <id-or-path>', 'Training session ID or JSONL path', nonblank)
    .action(launch);
  stateful('retry', 'Start a new training session from before a user turn')
    .requiredOption('--session <id-or-path>', 'Training session ID or JSONL path', nonblank)
    .requiredOption('--turn <entry>', 'User turn ID from observe', nonblank)
    .option('--task <directory>', 'Prepared task directory for the retry', nonblank)
    .option('--prompt <text>', 'Replacement instruction for the selected turn', nonblank)
    .option('--json', 'Print the new run record reference as JSON')
    .action(retryTraining);
  stateful('observe', 'Show the visible events of a turn')
    .requiredOption('--session <id-or-path>', 'Session ID or JSONL path', nonblank)
    .option('--turn <entry>', 'Entry ID of the turn to show')
    .addOption(new Option('--view <view>', 'Select a coaching view').choices(['overview', 'calls', 'reply']).conflicts('entry'))
    .option('--entry <id>', 'Open a message, tool call or result in the selected turn', nonblank)
    .option('--lines <start:end>', 'Inclusive line range for the selected entry', observationLines)
    .action(observe);
  stateful('candidate', 'Mark a completed response as a candidate')
    .requiredOption('--session <id-or-path>', 'Training session ID or JSONL path', nonblank)
    .option('--at <entry>', 'Assistant entry ID')
    .action(markCandidate);
  task('evaluate', 'Run a candidate in a separate task directory')
    .requiredOption('--session <id-or-path>', 'Training session ID or JSONL path', nonblank)
    .requiredOption('--artifact <file>', 'Expected artifact relative to the task directory', nonblank)
    .option('--format <format>', 'Artifact format (json or text)')
    .action(evaluate);
  stateful('verdict', 'Check a trial and optionally record a verdict')
    .requiredOption('--session <id-or-path>', 'Trial session ID or JSONL path', nonblank)
    .option('--result <result>', 'Verdict result (pass or fail)')
    .option('--note <text>', 'Verdict note')
    .action(verdict);
  stateful('freeze', 'Freeze a branch using --verdict, or both --session and --at')
    .requiredOption('--name <checkpoint>', 'Checkpoint name', nonblank)
    .option('--verdict <file>', 'Passing verdict JSON')
    .option('--session <id-or-path>', 'Training session ID or JSONL path')
    .option('--at <entry>', 'Assistant entry ID')
    .action(freeze);
  stateful('activate', 'Set the active checkpoint for a role')
    .requiredOption('--role <role>', 'Role name', nonblank)
    .requiredOption('--name <checkpoint>', 'Checkpoint name', nonblank)
    .option('--project <file>', 'Project configuration')
    .action(activate);
  task('run', 'Start a new task using either --role or --name')
    .option('--role <role>', 'Role with an active checkpoint')
    .option('--name <checkpoint>', 'Checkpoint name')
    .action(options => {
      requireOne({ role: options.role, name: options.name });
      return launch(options);
    });
  stateful('status', 'Show the status of a role or production session')
    .option('--role <role>', 'Role name')
    .option('--session <id-or-path>', 'Production session ID or JSONL path')
    .action(showStatus);
  stateful('export', 'Export a checkpoint and its image')
    .requiredOption('--name <checkpoint>', 'Checkpoint name', nonblank)
    .requiredOption('--out <directory>', 'Bundle output directory', nonblank)
    .option('--project <file>', 'Project configuration')
    .action(exportCheckpoint);
  stateful('import', 'Import a checkpoint bundle')
    .requiredOption('--bundle <directory>', 'Bundle directory', nonblank)
    .action(importCheckpoint);
  command('metrics', 'Show provider usage for a saved session')
    .requiredOption('--session <file>', 'Pi session JSONL path', nonblank)
    .action(metrics);

  if (process.argv.length === 2) program.outputHelp();
  else await program.parseAsync();
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
