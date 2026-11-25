import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { digest, encode, parseSession } from './session.mjs';
import { loadProject } from './profile.mjs';

export async function fileDigest(filename) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

export async function readCheckpoint(folder) {
  const snapshotPath = path.join(folder, 'session.jsonl');
  const [manifestBytes, snapshot] = await Promise.all([
    readFile(path.join(folder, 'manifest.json')), readFile(snapshotPath, 'utf8'),
  ]);
  const manifest = JSON.parse(manifestBytes);
  if (manifest?.version !== 1) throw new Error('Unsupported checkpoint manifest.');
  if (manifest.sha256 !== digest(snapshot)) throw new Error('Checkpoint session does not match its manifest.');
  const { header, entries } = parseSession(snapshot);
  const selected = entries.at(-1);
  if (header.id !== manifest.source_session || selected?.id !== manifest.entry || selected?.message?.role !== 'assistant'
    || selected.message.stopReason !== 'stop') {
    throw new Error('Checkpoint does not end at its recorded assistant response.');
  }
  const receipt = manifest.verdict_sha256 === undefined ? null : await readFile(path.join(folder, 'verdict.json'));
  if (receipt && manifest.verdict_sha256 !== digest(receipt)) throw new Error('Checkpoint verdict does not match its manifest.');
  return { folder, manifest, manifestBytes, snapshot, snapshotPath, receipt, inheritedEntries: entries.length, workdir: header.cwd };
}

export async function readPackagedProject(checkpoint, { required = false } = {}) {
  const bundlePath = path.join(checkpoint.folder, 'bundle.json');
  const bytes = await readFile(bundlePath).catch(error => {
    if (required || error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!bytes) return null;
  const bundle = JSON.parse(bytes);
  if (bundle?.version !== 1 || typeof bundle.name !== 'string' || typeof bundle.legacy !== 'boolean'
    || typeof bundle.requires_shared !== 'boolean' || !/^[a-f0-9]{64}$/u.test(bundle.image_sha256)) {
    throw new Error('Unsupported migration bundle.');
  }
  if (bundle.manifest_sha256 !== digest(checkpoint.manifestBytes)) {
    throw new Error('Bundle checkpoint manifest does not match its checksum.');
  }
  const projectPath = path.join(checkpoint.folder, 'project.json');
  const project = await readFile(projectPath);
  if (bundle.project_sha256 !== digest(project)) throw new Error('Bundle project does not match its checksum.');
  const config = await loadProject(projectPath, { legacy: bundle.legacy, data: JSON.parse(project) });
  if (config.sharedDirectory !== undefined) throw new Error('Set host shared directories when launching the imported checkpoint.');
  verifyCheckpointProject(checkpoint, config);
  return { bundle, bytes, project, config };
}

export function verifyCheckpointProject(checkpoint, config) {
  if (checkpoint.manifest.profile !== config.profile || checkpoint.workdir !== config.workdir
    || (!config.legacy && checkpoint.manifest.model !== config.model)) {
    throw new Error('Checkpoint requires the same Pi launch profile used during training.');
  }
}

export async function writeCheckpointFiles(folder, checkpoint) {
  if (checkpoint.receipt) await writeFile(path.join(folder, 'verdict.json'), checkpoint.receipt, { mode: 0o600 });
  await writeFile(path.join(folder, 'session.jsonl'), checkpoint.snapshot, { mode: 0o600 });
  await writeFile(path.join(folder, 'manifest.json'), checkpoint.manifestBytes, { mode: 0o600 });
}

export function bundleRecord(name, checkpoint, config, project, imageHash, requiresShared) {
  return encode({ version: 1, name, legacy: config.legacy, requires_shared: requiresShared,
    manifest_sha256: digest(checkpoint.manifestBytes), project_sha256: digest(project), image_sha256: imageHash });
}
