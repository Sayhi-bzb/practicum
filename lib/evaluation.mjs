import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { digest } from './session.mjs';

export function artifactSpec(filename, format) {
  if (path.isAbsolute(filename) || filename.split(path.sep).some(part => !part || part === '.' || part === '..')) {
    throw new Error('Pass an artifact path relative to the task directory.');
  }
  format ??= path.extname(filename).toLowerCase() === '.json' ? 'json' : 'text';
  if (!['json', 'text'].includes(format)) throw new Error('Pass --format json or text.');
  return { path: filename, format };
}

export async function readArtifact(workspace, filename) {
  try {
    const file = await realpath(path.join(workspace, filename));
    const relative = path.relative(workspace, file);
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
      throw new Error('Artifact must resolve inside the task directory.');
    }
    if (!(await stat(file)).isFile()) throw new Error('Artifact must be a regular file.');
    return await readFile(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function checkArtifact(workspace, spec) {
  try {
    const bytes = await readArtifact(workspace, spec.path);
    if (!bytes) return { ok: false, error: 'Artifact is missing.' };
    const sha256 = digest(bytes);
    if (sha256 === spec.before_sha256) return { ok: false, sha256, error: 'Artifact is unchanged.' };
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (!text.trim()) return { ok: false, sha256, error: 'Artifact is empty.' };
    if (spec.format === 'json') {
      try {
        JSON.parse(text);
      } catch {
        return { ok: false, sha256, error: 'Artifact must contain valid JSON.' };
      }
    }
    return { ok: true, sha256 };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}
